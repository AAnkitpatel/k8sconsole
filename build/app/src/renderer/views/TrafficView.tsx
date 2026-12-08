import { useMemo, useState } from 'react';
import { edgeHealth, endpointId, formatRate, layerNodes, TRAFFIC_WINDOWS, type TrafficEdge, type TrafficWindow } from '../../shared/traffic';
import { call } from '../lib/api';
import { DataTable, LoadState, useLoad, type Col } from '../ecs/common';
import { StatusBadge } from '../ecs/state';

const GRAPH_EDGES = 60;
const COL_W = 230;
const ROW_H = 52;
const NODE_W = 170;
const NODE_H = 34;

const pctText = (v?: number) => (v === undefined ? '–' : v === 0 ? '0%' : v < 0.001 ? '<0.1%' : `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`);
const msText = (v?: number) => (v === undefined || !Number.isFinite(v) ? '–' : v < 10 ? `${v.toFixed(1)} ms` : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(2)} s`);

function TrafficGraph({ edges, selected, onSelect }: { edges: TrafficEdge[]; selected: string | null; onSelect: (id: string) => void }) {
  const layout = useMemo(() => {
    const shown = edges.slice(0, GRAPH_EDGES);
    const layer = layerNodes(shown);
    const cols = new Map<number, string[]>();
    for (const [n, l] of [...layer].sort((a, b) => a[0].localeCompare(b[0]))) cols.set(l, [...(cols.get(l) ?? []), n]);
    const pos = new Map<string, { x: number; y: number }>();
    let rows = 0;
    for (const [l, ns] of cols) {
      ns.forEach((n, i) => pos.set(n, { x: 16 + l * COL_W, y: 16 + i * ROW_H }));
      rows = Math.max(rows, ns.length);
    }
    const width = 32 + Math.max(0, ...[...cols.keys()]) * COL_W + NODE_W;
    return { shown, pos, width, height: 32 + Math.max(1, rows) * ROW_H };
  }, [edges]);
  const maxRate = Math.max(1, ...layout.shown.map((e) => e.rps));
  return (
    <div className="traffic-graph-wrap">
      <svg className="traffic-graph" width={layout.width} height={layout.height} role="img" aria-label="Traffic between workloads" data-testid="traffic-graph">
        <defs>
          {(['ok', 'warn', 'error'] as const).map((h) => (
            <marker key={h} id={`traffic-arrow-${h}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className={`traffic-arrow-${h}`} />
            </marker>
          ))}
        </defs>
        {layout.shown.map((e) => {
          const a = layout.pos.get(endpointId(e.source));
          const b = layout.pos.get(endpointId(e.destination));
          if (!a || !b) return null;
          const h = edgeHealth(e);
          const x1 = a.x + NODE_W;
          const y1 = a.y + NODE_H / 2;
          const x2 = b.x;
          const y2 = b.y + NODE_H / 2;
          const forward = x2 > x1;
          const d =
            a === b
              ? `M${x1},${y1 - 6} c40,-30 40,30 0,12`
              : forward
                ? `M${x1},${y1} C${x1 + 60},${y1} ${x2 - 60},${y2} ${x2},${y2}`
                : `M${x1},${y1} C${x1 + 80},${y1 + 70} ${x2 - 80},${y2 + 70} ${x2},${y2}`;
          const w = 1.2 + 5 * Math.sqrt(e.rps / maxRate);
          return (
            <path
              key={e.id}
              d={d}
              className={`traffic-edge traffic-edge-${h} ${selected === e.id ? 'selected' : ''} ${e.rps === 0 ? 'dropped-only' : ''}`}
              strokeWidth={w}
              markerEnd={`url(#traffic-arrow-${h})`}
              onClick={() => onSelect(e.id)}
            >
              <title>
                {endpointId(e.source)} → {endpointId(e.destination)}: {formatRate(e.rps)} {e.unit}
                {e.errorRate !== undefined ? `, ${pctText(e.errorRate)} errors` : ''}
                {e.p95Ms !== undefined ? `, p95 ${msText(e.p95Ms)}` : ''}
                {e.dropped ? `, ${formatRate(e.dropped)} dropped/s` : ''}
              </title>
            </path>
          );
        })}
        {[...layout.pos].map(([id, p]) => {
          const [ns, name] = id.includes('/') ? [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)] : ['', id];
          return (
            <g key={id} transform={`translate(${p.x},${p.y})`} className={`traffic-node ${name === 'unknown' || name.startsWith('reserved:') || !ns ? 'external' : ''}`}>
              <rect width={NODE_W} height={NODE_H} rx={6} />
              <text x={10} y={14} className="traffic-node-name">
                {name.length > 22 ? `${name.slice(0, 21)}…` : name}
              </text>
              <text x={10} y={27} className="traffic-node-ns">
                {ns || 'outside the mesh'}
              </text>
              <title>{id}</title>
            </g>
          );
        })}
      </svg>
      {edges.length > GRAPH_EDGES && <div className="muted traffic-more">The graph shows the {GRAPH_EDGES} busiest connections; the table lists all {edges.length}.</div>}
    </div>
  );
}

/** Live traffic between workloads, from Istio or Cilium Hubble metrics in the cluster's Prometheus. */
export function TrafficView({ namespace }: { namespace: string }) {
  const [win, setWin] = useState<TrafficWindow>('5m');
  const [live, setLive] = useState(true);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const status = useLoad(() => call('metrics:integrations'), [], 0);
  const prom = status.data?.enabled && status.data.prometheus;
  const data = useLoad(() => (prom ? call('traffic:edges', namespace || undefined, win) : Promise.resolve(null)), [namespace, win, !!prom], live ? 10000 : 0);
  const r = data.data;
  const edges = useMemo(() => r?.edges ?? [], [r]);

  const cols: Col<TrafficEdge>[] = [
    { key: 'health', title: '', render: (e) => <StatusBadge status={edgeHealth(e)} label={edgeHealth(e) === 'ok' ? 'ok' : edgeHealth(e) === 'warn' ? 'degraded' : 'failing'} />, sort: (e) => ({ error: 0, warn: 1, ok: 2 })[edgeHealth(e)] },
    { key: 'src', title: 'Source', render: (e) => <span className="mono">{endpointId(e.source)}</span>, sort: (e) => endpointId(e.source) },
    { key: 'dst', title: 'Destination', render: (e) => <span className="mono">{endpointId(e.destination)}</span>, sort: (e) => endpointId(e.destination) },
    { key: 'rate', title: 'Rate', render: (e) => `${formatRate(e.rps)} ${e.unit}`, sort: (e) => -e.rps },
    { key: 'err', title: '5xx', render: (e) => pctText(e.errorRate), sort: (e) => -(e.errorRate ?? -1) },
    { key: 'p95', title: 'p95 latency', render: (e) => msText(e.p95Ms), sort: (e) => -(e.p95Ms ?? -1) },
    { key: 'drop', title: 'Dropped', render: (e) => (e.dropped ? `${formatRate(e.dropped)}/s` : '–'), sort: (e) => -(e.dropped ?? 0) },
    { key: 'mesh', title: 'Source of data', render: (e) => (e.mesh === 'istio' ? 'Istio' : 'Hubble'), sort: (e) => e.mesh },
  ];
  const totals = useMemo(() => {
    const req = edges.filter((e) => e.unit === 'req/s');
    const rps = req.reduce((n, e) => n + e.rps, 0);
    const errs = req.reduce((n, e) => n + e.rps * (e.errorRate ?? 0), 0);
    return { rps, errRate: rps > 0 ? errs / rps : 0, failing: edges.filter((e) => edgeHealth(e) === 'error').length, dropped: edges.reduce((n, e) => n + (e.dropped ?? 0), 0) };
  }, [edges]);

  return (
    <div className="resource-view platform-view" data-testid="traffic-view">
      <div className="list-pane">
        <div className="view-header">
          <h1>Traffic</h1>
          <span className="muted">{namespace ? `namespace ${namespace}` : 'all namespaces'} · from service-mesh metrics in Prometheus</span>
          <div className="spacer" />
          <div className="segmented" role="group" aria-label="Rate window">
            {TRAFFIC_WINDOWS.map((w) => (
              <button key={w} className={win === w ? 'active' : ''} onClick={() => setWin(w)} data-testid={`traffic-window-${w}`}>
                {w}
              </button>
            ))}
          </div>
          <label className="check">
            <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} data-testid="traffic-live" /> Live (10 s)
          </label>
          <input className="search" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter connections" />
          <button className="btn btn-sm" onClick={() => void data.reload()}>
            Refresh
          </button>
        </div>
        <LoadState loading={status.loading} error={status.error} what="integrations" />
        {status.data && !status.data.enabled && <div className="empty">Prometheus integration is turned off in Settings → Prometheus and OpenCost.</div>}
        {status.data?.enabled && !status.data.prometheus && (
          <div className="empty" data-testid="traffic-no-prometheus">
            <p>No Prometheus was found in this cluster.</p>
            <p className="muted">Traffic comes from Istio or Cilium Hubble metrics scraped by Prometheus. If Prometheus has an unusual name, set its Service in Settings → Prometheus and OpenCost.</p>
          </div>
        )}
        {prom && <LoadState loading={data.loading && !r} error={data.error} what="traffic" />}
        {r && (
          <>
            {!r.meshes.istio && !r.meshes.hubble && (
              <div className="empty" data-testid="traffic-no-mesh">
                <p>Prometheus ({r.service}) has no Istio or Hubble metrics.</p>
                <p className="muted">Install Istio (istio_requests_total), or enable Hubble metrics in Cilium (for example flow and http with labelsContext=source_namespace,source_workload,destination_namespace,destination_workload) and scrape them with Prometheus.</p>
              </div>
            )}
            {(r.meshes.istio || r.meshes.hubble) && (
              <>
                <div className="cards platform-cards">
                  <div className="card">
                    <div className="card-title">Requests</div>
                    <div className="card-value">{formatRate(totals.rps)}/s</div>
                    <div className="card-sub">rate over {r.window}</div>
                  </div>
                  <div className={`card ${totals.errRate >= 0.05 ? 'card-error' : ''}`}>
                    <div className="card-title">5xx</div>
                    <div className="card-value">{pctText(totals.errRate)}</div>
                  </div>
                  <div className={`card ${totals.failing ? 'card-error' : ''}`}>
                    <div className="card-title">Failing connections</div>
                    <div className="card-value" data-testid="traffic-failing">
                      {totals.failing}
                    </div>
                  </div>
                  <div className="card">
                    <div className="card-title">Data</div>
                    <div className="card-sub" data-testid="traffic-source">
                      {[r.meshes.istio && 'Istio', r.meshes.hubble && 'Hubble'].filter(Boolean).join(' + ')} · {r.service}
                    </div>
                    {totals.dropped > 0 && <div className="card-sub">{formatRate(totals.dropped)} dropped flows/s</div>}
                  </div>
                </div>
                {r.notes.map((n) => (
                  <div key={n} className="inline-warn">
                    {n}
                  </div>
                ))}
                {edges.length === 0 ? (
                  <div className="empty">No traffic in the last {r.window}{namespace ? ` touching ${namespace}` : ''}.</div>
                ) : (
                  <>
                    <TrafficGraph edges={edges} selected={selected} onSelect={setSelected} />
                    <DataTable
                      rows={edges}
                      cols={cols}
                      rowKey={(e) => e.id}
                      selected={selected}
                      onSelect={(e) => setSelected(e.id)}
                      filter={filter}
                      match={(e, f) => `${endpointId(e.source)} ${endpointId(e.destination)} ${e.mesh}`.toLowerCase().includes(f)}
                      empty="No connections match the filter."
                      testId="traffic-edge-row"
                      initialSort={{ key: 'rate', dir: 1 }}
                    />
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
