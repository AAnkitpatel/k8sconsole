// Optional in-cluster integrations: Prometheus (metrics history) and OpenCost (cost allocation).
// Both are reached through the Kubernetes API server's service proxy, so no extra network access or credentials are needed.

export interface ServiceTarget {
  namespace: string;
  name: string;
  port: string;
  scheme: 'http' | 'https';
}

/** "monitoring/prometheus-server:80", "monitoring/https:prom:9090" → target; anything else → null. */
export function parseServiceTarget(s: unknown): ServiceTarget | null {
  if (typeof s !== 'string') return null;
  const m = /^([a-z0-9]([-a-z0-9]*[a-z0-9])?)\/(?:(https?):)?([a-z0-9]([-a-z0-9]*[a-z0-9])?):([a-z0-9-]{1,15})$/.exec(s.trim());
  if (!m || m[1].length > 63 || m[4].length > 63) return null;
  return { namespace: m[1], name: m[4], port: m[6], scheme: (m[3] as 'http' | 'https') ?? 'http' };
}

export const formatServiceTarget = (t: ServiceTarget) => `${t.namespace}/${t.scheme === 'https' ? 'https:' : ''}${t.name}:${t.port}`;

/** API server path that proxies to the Service. */
export const serviceProxyPath = (t: ServiceTarget, path: string) => `/api/v1/namespaces/${t.namespace}/services/${t.scheme === 'https' ? 'https:' : ''}${t.name}:${t.port}/proxy${path.startsWith('/') ? path : `/${path}`}`;

type Svc = { metadata: { name: string; namespace?: string; labels?: Record<string, string> }; spec?: { ports?: Array<{ name?: string; port: number }> } };

const PROM_NAMES = ['prometheus-operated', 'prometheus-server', 'kube-prometheus-stack-prometheus', 'prometheus-k8s', 'prometheus-kube-prometheus-prometheus', 'prometheus'];

/** Picks the most likely Prometheus Service: well-known names first, then the app label; the web port is 9090 (or 80 for the Helm chart's server). */
export function detectPrometheus(services: Svc[]): ServiceTarget | null {
  const isProm = (s: Svc) => PROM_NAMES.includes(s.metadata.name) || s.metadata.labels?.['app.kubernetes.io/name'] === 'prometheus' || s.metadata.labels?.app === 'prometheus';
  const cands = services.filter((s) => isProm(s) && !/alertmanager|pushgateway|node-exporter|operator|adapter|blackbox/.test(s.metadata.name));
  const rank = (s: Svc) => {
    const i = PROM_NAMES.indexOf(s.metadata.name);
    return i < 0 ? 100 : i;
  };
  for (const s of cands.sort((a, b) => rank(a) - rank(b))) {
    const ports = s.spec?.ports ?? [];
    const p = ports.find((x) => x.port === 9090) ?? ports.find((x) => x.name === 'web' || x.name === 'http-web' || x.name === 'http') ?? ports.find((x) => x.port === 80) ?? ports[0];
    if (p && s.metadata.namespace) return { namespace: s.metadata.namespace, name: s.metadata.name, port: String(p.port), scheme: 'http' };
  }
  return null;
}

/** OpenCost's API listens on 9003 (the UI on 9090). */
export function detectOpenCost(services: Svc[]): ServiceTarget | null {
  const cands = services.filter((s) => s.metadata.name === 'opencost' || s.metadata.labels?.['app.kubernetes.io/name'] === 'opencost');
  for (const s of cands) {
    const p = (s.spec?.ports ?? []).find((x) => x.port === 9003) ?? (s.spec?.ports ?? []).find((x) => x.name === 'http');
    if (p && s.metadata.namespace) return { namespace: s.metadata.namespace, name: s.metadata.name, port: String(p.port), scheme: 'http' };
  }
  return null;
}

export interface PromSeries {
  labels: Record<string, string>;
  /** [unix seconds, value] pairs. */
  points: Array<[number, number]>;
}

/** Prometheus HTTP API query/query_range response → series. */
export function parsePromResponse(j: any): PromSeries[] {
  if (j?.status !== 'success') throw new Error(j?.error ? `Prometheus: ${String(j.error).slice(0, 300)}` : 'Prometheus returned an unexpected response');
  const d = j.data;
  const num = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  if (d?.resultType === 'matrix') return (d.result ?? []).map((r: any) => ({ labels: r.metric ?? {}, points: (r.values ?? []).map((p: any) => [Number(p[0]), num(p[1])]) }));
  if (d?.resultType === 'vector') return (d.result ?? []).map((r: any) => ({ labels: r.metric ?? {}, points: r.value ? [[Number(r.value[0]), num(r.value[1])]] : [] }));
  if (d?.resultType === 'scalar') return [{ labels: {}, points: [[Number(d.result[0]), num(d.result[1])]] }];
  return [];
}

/** Aligns several series onto one time axis (for the line chart); missing points become NaN. */
export function alignSeries(series: PromSeries[]): { t: number[]; values: number[][] } {
  const ts = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) => a - b);
  const idx = new Map(ts.map((t, i) => [t, i]));
  const values = series.map((s) => {
    const v = new Array(ts.length).fill(NaN);
    for (const [t, x] of s.points) v[idx.get(t)!] = x;
    return v;
  });
  return { t: ts.map((t) => t * 1000), values };
}

export const HISTORY_RANGES = { '1h': 3600, '6h': 6 * 3600, '24h': 86400, '7d': 7 * 86400 } as const;
export type HistoryRange = keyof typeof HISTORY_RANGES;
/** About 120 points per chart. */
export const stepFor = (seconds: number) => Math.max(15, Math.round(seconds / 120));

/** Fixed, read-only queries for the Monitor history charts. `ns` is a validated namespace name or empty. */
export function historyQueries(ns: string): Array<{ id: string; title: string; unit: 'cores' | 'bytes' | 'count'; query: string; by?: string }> {
  const sel = `container!="",container!="POD",pod!=""${ns ? `,namespace="${ns}"` : ''}`;
  return [
    { id: 'cpu', title: 'CPU used', unit: 'cores', query: `sum(rate(container_cpu_usage_seconds_total{${sel}}[5m]))` },
    { id: 'mem', title: 'Memory working set', unit: 'bytes', query: `sum(container_memory_working_set_bytes{${sel}})` },
    ns
      ? { id: 'cpu-by', title: 'CPU by pod (top 5)', unit: 'cores', query: `topk(5, sum by (pod) (rate(container_cpu_usage_seconds_total{${sel}}[5m])))`, by: 'pod' }
      : { id: 'cpu-by', title: 'CPU by namespace (top 5)', unit: 'cores', query: `topk(5, sum by (namespace) (rate(container_cpu_usage_seconds_total{${sel}}[5m])))`, by: 'namespace' },
    { id: 'restarts', title: 'Container restarts', unit: 'count', query: `sum(increase(kube_pod_container_status_restarts_total{${ns ? `namespace="${ns}"` : ''}}[15m]))` },
  ];
}

export interface OpenCostLine {
  name: string;
  cpuCost: number;
  ramCost: number;
  pvCost: number;
  networkCost: number;
  gpuCost: number;
  totalCost: number;
  cpuEfficiency?: number;
  ramEfficiency?: number;
  totalEfficiency?: number;
}

/** OpenCost /allocation/compute (accumulated) response → lines, most expensive first. */
export function parseOpenCost(j: any): OpenCostLine[] {
  if (j?.code !== undefined && j.code !== 200) throw new Error(`OpenCost: ${String(j?.message ?? j.code).slice(0, 300)}`);
  const sets: any[] = Array.isArray(j?.data) ? j.data : [];
  const acc = new Map<string, OpenCostLine>();
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  for (const set of sets) {
    for (const [key, a] of Object.entries<any>(set ?? {})) {
      if (!a || typeof a !== 'object') continue;
      const name = String(a.name ?? key);
      const l = acc.get(name) ?? { name, cpuCost: 0, ramCost: 0, pvCost: 0, networkCost: 0, gpuCost: 0, totalCost: 0 };
      l.cpuCost += n(a.cpuCost);
      l.ramCost += n(a.ramCost);
      l.pvCost += n(a.pvCost);
      l.networkCost += n(a.networkCost);
      l.gpuCost += n(a.gpuCost);
      l.totalCost += n(a.totalCost);
      if (a.cpuEfficiency !== undefined) l.cpuEfficiency = n(a.cpuEfficiency);
      if (a.ramEfficiency !== undefined) l.ramEfficiency = n(a.ramEfficiency);
      if (a.totalEfficiency !== undefined) l.totalEfficiency = n(a.totalEfficiency);
      acc.set(name, l);
    }
  }
  return [...acc.values()].sort((a, b) => b.totalCost - a.totalCost);
}

export const OPENCOST_WINDOWS = ['24h', '7d', '30d'] as const;
export type OpenCostWindow = (typeof OPENCOST_WINDOWS)[number];

export interface IntegrationStatus {
  enabled: boolean;
  prometheus?: { service: string; detected: boolean };
  openCost?: { service: string; detected: boolean };
  notes: string[];
}

export interface HistoryChart {
  id: string;
  title: string;
  unit: 'cores' | 'bytes' | 'count';
  t: number[];
  series: Array<{ label: string; values: number[] }>;
  error?: string;
}
