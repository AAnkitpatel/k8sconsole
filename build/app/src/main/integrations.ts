// Prometheus and OpenCost found in the cluster, queried with GET requests through the API server's service proxy.
import type { ApiResourceInfo, AppSettings } from '../shared/types';
import { isValidName } from '../shared/resources';
import {
  alignSeries,
  detectOpenCost,
  detectPrometheus,
  formatServiceTarget,
  HISTORY_RANGES,
  historyQueries,
  OPENCOST_WINDOWS,
  parseOpenCost,
  parsePromResponse,
  parseServiceTarget,
  serviceProxyPath,
  stepFor,
  type HistoryChart,
  type HistoryRange,
  type IntegrationStatus,
  type OpenCostLine,
  type OpenCostWindow,
  type PromSeries,
  type ServiceTarget,
} from '../shared/integrations';
import { buildTrafficEdges, hubbleQueries, istioQueries, MESH_PRESENCE_QUERY, TRAFFIC_WINDOWS, type TrafficEdge, type TrafficWindow } from '../shared/traffic';
import { refFor, safeList } from './kube/inventory';
import { describeApiError } from './kube/resources';
import type { KubeRest } from './kube/rest';

const DETECT_TTL = 5 * 60_000;

export class Integrations {
  private cache: { at: number; prometheus: ServiceTarget | null; openCost: ServiceTarget | null; notes: string[] } | null = null;

  constructor(
    private readonly rest: KubeRest,
    private readonly discovery: ApiResourceInfo[],
    private readonly settings: () => AppSettings,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  private async targets() {
    const st = this.settings();
    if (this.cache && Date.now() - this.cache.at < DETECT_TTL) return this.cache;
    const notes: string[] = [];
    const manualProm = parseServiceTarget(st.prometheusService);
    const manualCost = parseServiceTarget(st.openCostService);
    let services: any[] = [];
    if (!manualProm || !manualCost) services = await safeList(this.rest, refFor(this.discovery, '', 'Service'), undefined, notes);
    this.cache = { at: Date.now(), prometheus: manualProm ?? detectPrometheus(services), openCost: manualCost ?? detectOpenCost(services), notes };
    return this.cache;
  }

  async status(): Promise<IntegrationStatus> {
    const st = this.settings();
    if (!st.metricsIntegrations) return { enabled: false, notes: [] };
    const t = await this.targets();
    return {
      enabled: true,
      prometheus: t.prometheus ? { service: formatServiceTarget(t.prometheus), detected: !st.prometheusService } : undefined,
      openCost: t.openCost ? { service: formatServiceTarget(t.openCost), detected: !st.openCostService } : undefined,
      notes: t.notes,
    };
  }

  private async get(target: ServiceTarget, path: string, query: Record<string, string | number | undefined>) {
    try {
      return await this.rest.request('GET', serviceProxyPath(target, path), { query, timeoutMs: 30000 });
    } catch (err) {
      const msg = describeApiError(err);
      throw new Error(/forbidden/i.test(msg) ? `${msg} (reading ${formatServiceTarget(target)} needs get on services/proxy)` : msg);
    }
  }

  private async prometheus(): Promise<ServiceTarget> {
    if (!this.settings().metricsIntegrations) throw new Error('Prometheus and OpenCost integration is turned off in Settings');
    const t = (await this.targets()).prometheus;
    if (!t) throw new Error('No Prometheus was found in this cluster. Set its Service in Settings if it has an unusual name.');
    return t;
  }

  /** A read-only PromQL query: instant, or a range over the last `rangeSeconds`. */
  async query(promql: string, rangeSeconds?: number): Promise<PromSeries[]> {
    const q = String(promql ?? '').trim();
    if (!q || q.length > 2000) throw new Error('The query must be 1-2000 characters');
    const t = await this.prometheus();
    if (rangeSeconds) {
      const r = Math.min(Math.max(60, Math.round(rangeSeconds)), 30 * 86400);
      const end = Math.floor(Date.now() / 1000);
      return parsePromResponse(await this.get(t, '/api/v1/query_range', { query: q, start: end - r, end, step: stepFor(r) }));
    }
    return parsePromResponse(await this.get(t, '/api/v1/query', { query: q }));
  }

  /** The fixed Monitor history charts. */
  async history(namespace: string | undefined, range: HistoryRange): Promise<{ service: string; range: HistoryRange; charts: HistoryChart[] }> {
    const ns = namespace && isValidName(namespace) ? namespace : '';
    const seconds = HISTORY_RANGES[range] ?? HISTORY_RANGES['1h'];
    const t = await this.prometheus();
    const charts = await Promise.all(
      historyQueries(ns).map(async (q): Promise<HistoryChart> => {
        try {
          const series = await this.query(q.query, seconds);
          const a = alignSeries(series);
          return { id: q.id, title: q.title, unit: q.unit, t: a.t, series: series.map((s, i) => ({ label: q.by ? s.labels[q.by] ?? '(none)' : q.title, values: a.values[i] })) };
        } catch (err) {
          return { id: q.id, title: q.title, unit: q.unit, t: [], series: [], error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    return { service: formatServiceTarget(t), range, charts };
  }

  async openCost(window: OpenCostWindow, aggregate: 'namespace' | 'controller' | 'node'): Promise<{ service: string; window: OpenCostWindow; aggregate: string; lines: OpenCostLine[] }> {
    if (!this.settings().metricsIntegrations) throw new Error('Prometheus and OpenCost integration is turned off in Settings');
    const t = (await this.targets()).openCost;
    if (!t) throw new Error('No OpenCost was found in this cluster. Set its Service in Settings if it has an unusual name.');
    const w = OPENCOST_WINDOWS.includes(window) ? window : '7d';
    const agg = ['namespace', 'controller', 'node'].includes(aggregate) ? aggregate : 'namespace';
    const j = await this.get(t, '/allocation/compute', { window: w, aggregate: agg, accumulate: 'true' });
    return { service: formatServiceTarget(t), window: w, aggregate: agg, lines: parseOpenCost(j) };
  }

  /** Service-to-service traffic from Istio and Hubble metrics over the last `window`. */
  async traffic(namespace: string | undefined, window: TrafficWindow): Promise<{ service: string; window: TrafficWindow; meshes: { istio: boolean; hubble: boolean }; edges: TrafficEdge[]; notes: string[] }> {
    const ns = namespace && isValidName(namespace) ? namespace : undefined;
    const w = TRAFFIC_WINDOWS.includes(window) ? window : '5m';
    const t = await this.prometheus();
    const present = await this.query(MESH_PRESENCE_QUERY);
    const names = new Set(present.map((s) => s.labels.__name__));
    const meshes = { istio: names.has('istio_requests_total'), hubble: names.has('hubble_flows_processed_total') || names.has('hubble_http_requests_total') };
    const notes: string[] = [];
    // One failing query (for example a missing histogram) should not hide the others.
    const q = async (promql: string, what: string) => {
      try {
        return await this.query(promql);
      } catch (err) {
        notes.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    };
    let istio;
    if (meshes.istio) {
      const iq = istioQueries(ns, w);
      const [total, errors, p95] = await Promise.all([q(iq.total, 'Istio requests'), q(iq.errors, 'Istio errors'), q(iq.p95, 'Istio latency')]);
      istio = { total, errors, p95 };
    }
    let hubble;
    if (meshes.hubble) {
      const hq = hubbleQueries(ns, w);
      const [flows, http, p95] = await Promise.all([q(hq.flows, 'Hubble flows'), names.has('hubble_http_requests_total') ? q(hq.http, 'Hubble HTTP') : [], names.has('hubble_http_requests_total') ? q(hq.p95, 'Hubble latency') : []]);
      hubble = { flows, http, p95 };
    }
    return { service: formatServiceTarget(t), window: w, meshes, edges: buildTrafficEdges({ istio, hubble, namespace: ns }), notes };
  }
}
