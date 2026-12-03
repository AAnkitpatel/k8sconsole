import { useEffect, useState } from 'react';
import { formatBytes } from '../../shared/format';
import { HISTORY_RANGES, type HistoryChart, type HistoryRange, type IntegrationStatus } from '../../shared/integrations';
import { call, errorMessage } from '../lib/api';
import { LineChart, SERIES } from './charts';

const PALETTE = [...SERIES, 'var(--warn)', 'var(--text-dim)'];
const fmt = (unit: HistoryChart['unit']) => (v: number) => (unit === 'bytes' ? formatBytes(v) : unit === 'cores' ? (v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : `${Math.round(v * 1000)}m`) : v.toFixed(v >= 10 ? 0 : 1));

/** Long-range history from the cluster's own Prometheus, when it has one. Renders nothing otherwise. */
export function PromHistory({ namespace }: { namespace: string }) {
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [range, setRange] = useState<HistoryRange>('6h');
  const [data, setData] = useState<{ service: string; charts: HistoryChart[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    call('metrics:integrations')
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    if (!status?.prometheus) return;
    let live = true;
    const load = () => {
      setLoading(true);
      call('metrics:history', namespace || undefined, range)
        .then((d) => {
          if (!live) return;
          setData(d);
          setError(null);
        })
        .catch((e) => live && setError(errorMessage(e)))
        .finally(() => live && setLoading(false));
    };
    load();
    const t = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [status, namespace, range]);

  if (!status?.prometheus) return null;
  return (
    <section className="panel mon-section" data-testid="prom-history">
      <div className="view-header prom-head">
        <h3>History from Prometheus</h3>
        <span className="muted">
          {status.prometheus.service}
          {status.prometheus.detected ? ' (detected)' : ''} · via the API server · {namespace ? `namespace ${namespace}` : 'whole cluster'}
          {loading ? ' · loading…' : ''}
        </span>
        <div className="spacer" />
        <div className="segmented" role="radiogroup" aria-label="History range">
          {(Object.keys(HISTORY_RANGES) as HistoryRange[]).map((r) => (
            <button key={r} role="radio" aria-checked={range === r} className={range === r ? 'active' : ''} onClick={() => setRange(r)} data-testid={`prom-range-${r}`}>
              {r}
            </button>
          ))}
        </div>
      </div>
      {error && <div className="inline-warn">{error}</div>}
      <div className="mon-charts">
        {data?.charts.map((c) =>
          c.error ? (
            <div key={c.id} className="muted prom-chart-error">
              {c.title}: {c.error}
            </div>
          ) : c.t.length === 0 ? (
            <div key={c.id} className="muted prom-chart-error">
              {c.title}: no data
            </div>
          ) : (
            <LineChart key={c.id} title={c.title} t={c.t} series={c.series.map((s, i) => ({ name: s.label, values: s.values, color: PALETTE[i % PALETTE.length] }))} format={fmt(c.unit)} />
          ),
        )}
      </div>
    </section>
  );
}
