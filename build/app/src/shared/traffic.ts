// Live service-to-service traffic from service-mesh metrics in Prometheus: Istio (istio_requests_total) and Cilium Hubble
// (hubble_flows_processed_total, hubble_http_requests_total). Pure query builders and result shaping.
import type { PromSeries } from './integrations';

export type TrafficWindow = '1m' | '5m' | '15m' | '1h';
export const TRAFFIC_WINDOWS: TrafficWindow[] = ['1m', '5m', '15m', '1h'];
export type TrafficMesh = 'istio' | 'hubble';

export interface TrafficEndpoint {
  namespace: string;
  name: string;
}

export interface TrafficEdge {
  id: string;
  mesh: TrafficMesh;
  source: TrafficEndpoint;
  destination: TrafficEndpoint;
  /** Requests per second (HTTP/gRPC), or flows per second for Hubble L3/L4. */
  rps: number;
  unit: 'req/s' | 'flows/s';
  /** Share of 5xx responses (0-1), when known. */
  errorRate?: number;
  /** 95th percentile latency in milliseconds, when known. */
  p95Ms?: number;
  /** Dropped flows per second (Hubble). */
  dropped?: number;
}

const NS_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/** Selector that keeps series where either side is in `ns` (with `or`, so one query covers both directions). */
function either(metric: string, base: string, ns: string | undefined, src: string, dst: string, agg: (sel: string) => string): string {
  const b = base ? `${base},` : '';
  if (!ns || !NS_RE.test(ns)) return agg(`${metric}{${base}}`);
  return `${agg(`${metric}{${b}${src}="${ns}"}`)} or ${agg(`${metric}{${b}${dst}="${ns}"}`)}`;
}

const ISTIO_BY = 'source_workload, source_workload_namespace, destination_workload, destination_workload_namespace';

export function istioQueries(ns: string | undefined, w: TrafficWindow) {
  const sel = (m: string, extra = '') => either(m, `reporter="destination"${extra}`, ns, 'source_workload_namespace', 'destination_workload_namespace', (s) => `sum by (${ISTIO_BY}) (rate(${s}[${w}]))`);
  return {
    total: sel('istio_requests_total'),
    errors: sel('istio_requests_total', ',response_code=~"5.."'),
    p95: either('istio_request_duration_milliseconds_bucket', 'reporter="destination"', ns, 'source_workload_namespace', 'destination_workload_namespace', (s) => `histogram_quantile(0.95, sum by (le, ${ISTIO_BY}) (rate(${s}[${w}])))`),
  };
}

// Hubble labels depend on its metrics options: labelsContext gives source_namespace/source_workload, the older
// sourceContext/destinationContext options give `source` and `destination`.
const HUBBLE_BY = 'source, destination, source_namespace, source_workload, source_app, destination_namespace, destination_workload, destination_app';

export function hubbleQueries(ns: string | undefined, w: TrafficWindow) {
  const agg = (extraBy = '') => (s: string) => `sum by (${HUBBLE_BY}${extraBy}) (rate(${s}[${w}]))`;
  const flows = either('hubble_flows_processed_total', '', ns, 'source_namespace', 'destination_namespace', agg(', verdict'));
  return {
    // Without namespace labels the namespace filter cannot be pushed into the query; it is applied to the results.
    flows: ns ? `${flows} or sum by (${HUBBLE_BY}, verdict) (rate(hubble_flows_processed_total{source_namespace=""}[${w}]))` : flows,
    http: either('hubble_http_requests_total', '', ns, 'source_namespace', 'destination_namespace', agg(', status')),
    p95: either('hubble_http_request_duration_seconds_bucket', '', ns, 'source_namespace', 'destination_namespace', (s) => `histogram_quantile(0.95, sum by (le, ${HUBBLE_BY}) (rate(${s}[${w}])))`),
  };
}

export const MESH_PRESENCE_QUERY = 'group by (__name__) ({__name__=~"istio_requests_total|hubble_flows_processed_total|hubble_http_requests_total"})';

const lastValue = (s: PromSeries): number => {
  const v = s.points.length ? s.points[s.points.length - 1][1] : NaN;
  return Number.isFinite(v) ? v : NaN;
};

const unknown = (v?: string) => (v && v !== 'unknown' ? v : '');

function istioEnds(l: Record<string, string>): [TrafficEndpoint, TrafficEndpoint] {
  return [
    { namespace: unknown(l.source_workload_namespace), name: unknown(l.source_workload) || 'unknown' },
    { namespace: unknown(l.destination_workload_namespace), name: unknown(l.destination_workload) || 'unknown' },
  ];
}

/** `ns/name`, `name` or a reserved identity such as `reserved:world`. */
function parseHubbleSide(v: string | undefined): TrafficEndpoint {
  if (!v) return { namespace: '', name: 'unknown' };
  const i = v.indexOf('/');
  return i > 0 ? { namespace: v.slice(0, i), name: v.slice(i + 1) || 'unknown' } : { namespace: '', name: v };
}

function hubbleEnds(l: Record<string, string>): [TrafficEndpoint, TrafficEndpoint] {
  const src = l.source_workload || l.source_app ? { namespace: l.source_namespace ?? '', name: l.source_workload || l.source_app } : l.source ? parseHubbleSide(l.source) : { namespace: l.source_namespace ?? '', name: 'unknown' };
  const dst = l.destination_workload || l.destination_app ? { namespace: l.destination_namespace ?? '', name: l.destination_workload || l.destination_app } : l.destination ? parseHubbleSide(l.destination) : { namespace: l.destination_namespace ?? '', name: 'unknown' };
  return [src, dst];
}

const key = (m: TrafficMesh, s: TrafficEndpoint, d: TrafficEndpoint) => `${m}|${s.namespace}/${s.name}|${d.namespace}/${d.name}`;

export interface TrafficInput {
  istio?: { total: PromSeries[]; errors: PromSeries[]; p95: PromSeries[] };
  hubble?: { flows: PromSeries[]; http: PromSeries[]; p95: PromSeries[] };
  namespace?: string;
  limit?: number;
}

/** Merges the query results into one edge per source → destination pair and mesh, busiest first. */
export function buildTrafficEdges(input: TrafficInput): TrafficEdge[] {
  const edges = new Map<string, TrafficEdge>();
  const get = (mesh: TrafficMesh, [s, d]: [TrafficEndpoint, TrafficEndpoint], unit: TrafficEdge['unit']): TrafficEdge => {
    const k = key(mesh, s, d);
    let e = edges.get(k);
    if (!e) edges.set(k, (e = { id: k, mesh, source: s, destination: d, rps: 0, unit }));
    return e;
  };
  if (input.istio) {
    const errs = new Map<string, number>();
    for (const s of input.istio.errors) {
      const v = lastValue(s);
      if (Number.isFinite(v)) {
        const [a, b] = istioEnds(s.labels);
        errs.set(key('istio', a, b), (errs.get(key('istio', a, b)) ?? 0) + v);
      }
    }
    for (const s of input.istio.total) {
      const v = lastValue(s);
      if (!Number.isFinite(v)) continue;
      const e = get('istio', istioEnds(s.labels), 'req/s');
      e.rps += v;
    }
    for (const e of edges.values()) if (e.mesh === 'istio') e.errorRate = e.rps > 0 ? Math.min(1, (errs.get(e.id) ?? 0) / e.rps) : 0;
    for (const s of input.istio.p95) {
      const v = lastValue(s);
      const e = edges.get(key('istio', ...istioEnds(s.labels)));
      if (e && Number.isFinite(v)) e.p95Ms = v;
    }
  }
  if (input.hubble) {
    const http = new Map<string, { ends: [TrafficEndpoint, TrafficEndpoint]; total: number; errors: number }>();
    for (const s of input.hubble.http) {
      const v = lastValue(s);
      if (!Number.isFinite(v)) continue;
      const ends = hubbleEnds(s.labels);
      const k = key('hubble', ...ends);
      const h = http.get(k) ?? { ends, total: 0, errors: 0 };
      h.total += v;
      if (/^5\d\d$/.test(s.labels.status ?? '')) h.errors += v;
      http.set(k, h);
    }
    for (const s of input.hubble.flows) {
      const v = lastValue(s);
      if (!Number.isFinite(v)) continue;
      const e = get('hubble', hubbleEnds(s.labels), 'flows/s');
      if ((s.labels.verdict ?? '').toUpperCase() === 'DROPPED') e.dropped = (e.dropped ?? 0) + v;
      else e.rps += v;
    }
    for (const [k, h] of http) {
      const e = edges.get(k) ?? get('hubble', h.ends, 'req/s');
      e.rps = h.total;
      e.unit = 'req/s';
      e.errorRate = h.total > 0 ? Math.min(1, h.errors / h.total) : 0;
    }
    for (const s of input.hubble.p95) {
      const v = lastValue(s);
      const e = edges.get(key('hubble', ...hubbleEnds(s.labels)));
      if (e && Number.isFinite(v)) e.p95Ms = v * 1000;
    }
  }
  const ns = input.namespace;
  return [...edges.values()]
    .filter((e) => e.rps > 0 || (e.dropped ?? 0) > 0)
    .filter((e) => !ns || e.source.namespace === ns || e.destination.namespace === ns)
    .sort((a, b) => b.rps + (b.dropped ?? 0) - (a.rps + (a.dropped ?? 0)) || a.id.localeCompare(b.id))
    .slice(0, input.limit ?? 300);
}

export const endpointId = (e: TrafficEndpoint) => (e.namespace ? `${e.namespace}/${e.name}` : e.name);

export type EdgeHealth = 'ok' | 'warn' | 'error';
export function edgeHealth(e: TrafficEdge): EdgeHealth {
  if ((e.errorRate ?? 0) >= 0.05 || ((e.dropped ?? 0) > 0 && e.rps === 0)) return 'error';
  if ((e.errorRate ?? 0) >= 0.01 || (e.dropped ?? 0) > 0) return 'warn';
  return 'ok';
}

/** Column per node for a left-to-right layout: callers left of what they call (cycles are cut). */
export function layerNodes(edges: TrafficEdge[]): Map<string, number> {
  const out = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const e of edges) {
    const s = endpointId(e.source);
    const d = endpointId(e.destination);
    nodes.add(s);
    nodes.add(d);
    if (s !== d) out.set(s, [...(out.get(s) ?? []), d]);
  }
  const indeg = new Map([...nodes].map((n) => [n, 0]));
  for (const ds of out.values()) for (const d of ds) indeg.set(d, (indeg.get(d) ?? 0) + 1);
  const layer = new Map<string, number>();
  // Kahn's algorithm; nodes left over after it are in cycles and are placed after their deepest known caller.
  const queue = [...nodes].filter((n) => !indeg.get(n)).sort();
  for (const n of queue) layer.set(n, 0);
  while (queue.length) {
    const n = queue.shift()!;
    for (const d of out.get(n) ?? []) {
      layer.set(d, Math.max(layer.get(d) ?? 0, (layer.get(n) ?? 0) + 1));
      indeg.set(d, indeg.get(d)! - 1);
      if (indeg.get(d) === 0) queue.push(d);
    }
  }
  for (const n of [...nodes].sort()) if (!layer.has(n)) layer.set(n, 0);
  return layer;
}

export function formatRate(v: number): string {
  if (!Number.isFinite(v)) return '–';
  if (v === 0) return '0';
  if (v < 0.01) return '<0.01';
  return v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toString();
}
