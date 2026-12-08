import { useEffect, useMemo, useState } from 'react';
import type { AddonHealth, AddonId, AddonItem, AddonReport } from '../../shared/addons';
import { call } from '../lib/api';
import type { NavigateTarget } from '../components/DetailsPanel';
import { DataTable, LoadState, useLoad, type Col } from '../ecs/common';
import { StatusBadge } from '../ecs/state';

const BADGE: Record<AddonHealth, string> = { ok: 'ok', progress: 'pending', warn: 'warn', error: 'error', unknown: 'unknown' };
const RANK: Record<AddonHealth, number> = { error: 0, warn: 1, progress: 2, unknown: 3, ok: 4 };
const itemKey = (i: AddonItem) => `${i.kind}/${i.namespace ?? ''}/${i.name}`;

/** cert-manager, Argo Rollouts, Gateway API and KEDA status from their custom resources, with broken references called out. */
export function AddonsView({ namespace, onNavigate }: { namespace: string; onNavigate: (t: NavigateTarget) => void }) {
  const data = useLoad(() => call('addons:list', namespace || undefined), [namespace], 30000);
  const addons = data.data?.addons ?? [];
  const installed = addons.filter((a) => a.installed);
  const [tab, setTab] = useState<AddonId | null>(null);
  const [kind, setKind] = useState<string>('');
  const [filter, setFilter] = useState('');
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (!tab && installed.length) setTab(installed[0].id);
  }, [tab, installed]);
  const current: AddonReport | undefined = addons.find((a) => a.id === tab) ?? installed[0];
  useEffect(() => {
    setKind('');
    setSelected(null);
  }, [tab]);

  const rows = useMemo(() => (current?.items ?? []).filter((i) => (!kind || i.kind === kind) && (!onlyProblems || i.health === 'error' || i.health === 'warn')), [current, kind, onlyProblems]);
  const kindSpec = current?.kinds.find((k) => k.kind === kind);
  const extraCols = kindSpec?.columns ?? [];
  const cols: Col<AddonItem>[] = [
    { key: 'health', title: 'Status', render: (i) => <StatusBadge status={BADGE[i.health]} label={i.status} />, sort: (i) => RANK[i.health] },
    ...(kind ? [] : [{ key: 'kind', title: 'Kind', render: (i: AddonItem) => i.kind, sort: (i: AddonItem) => i.kind }]),
    { key: 'name', title: 'Name', render: (i) => <span className="cell-name">{i.name}</span>, sort: (i) => i.name },
    { key: 'ns', title: 'Namespace', render: (i) => i.namespace ?? <span className="muted">cluster</span>, sort: (i) => i.namespace ?? '' },
    ...extraCols.map((c) => ({ key: `c-${c.key}`, title: c.title, render: (i: AddonItem) => <span className="truncate" title={i.columns[c.key]}>{i.columns[c.key] ?? ''}</span>, sort: (i: AddonItem) => i.columns[c.key] ?? '' })),
    { key: 'problems', title: 'Problems', render: (i) => (i.problems.length ? <span className="truncate addon-problem" title={i.problems.join('\n')}>{i.problems[0]}{i.problems.length > 1 ? ` (+${i.problems.length - 1})` : ''}</span> : ''), sort: (i) => -i.problems.length },
  ];
  const sel = rows.find((i) => itemKey(i) === selected) ?? null;
  const open = (r: { kind: string; apiVersion?: string; namespace?: string; name: string }) => onNavigate({ kind: r.kind, apiVersion: r.apiVersion, namespace: r.namespace, name: r.name });

  return (
    <div className="resource-view platform-view" data-testid="addons-view">
      <div className="list-pane">
        <div className="view-header">
          <h1>Add-ons</h1>
          <span className="muted">cert-manager, Argo Rollouts, Gateway API and KEDA{namespace ? ` · namespace ${namespace}` : ' · all namespaces'} · read-only</span>
          <div className="spacer" />
          <label className="check">
            <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} data-testid="addons-only-problems" /> Only problems
          </label>
          <input className="search" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter add-on objects" />
          <button className="btn btn-sm" onClick={() => void data.reload()}>
            Refresh
          </button>
        </div>
        <LoadState loading={data.loading && !data.data} error={data.error} what="add-ons" />
        {(data.data?.notes ?? []).map((n) => (
          <div key={n} className="inline-warn">
            {n}
          </div>
        ))}
        {data.data && !installed.length && (
          <div className="empty" data-testid="addons-none">
            <p>None of the supported add-ons is installed in this cluster.</p>
            <ul className="addon-list">
              {addons.map((a) => (
                <li key={a.id}>
                  <b>{a.title}</b> <span className="muted">— {a.description}</span>
                </li>
              ))}
            </ul>
            <p className="muted">They are detected from their custom resource definitions; nothing needs to be configured.</p>
          </div>
        )}
        {installed.length > 0 && current && (
          <>
            <div className="segmented addon-tabs" role="tablist">
              {addons.map((a) => (
                <button
                  key={a.id}
                  role="tab"
                  aria-selected={current.id === a.id}
                  className={current.id === a.id ? 'active' : ''}
                  disabled={!a.installed}
                  title={a.installed ? a.description : `${a.title} is not installed`}
                  onClick={() => setTab(a.id)}
                  data-testid={`addon-tab-${a.id}`}
                >
                  {a.title}
                  {a.installed && a.counts.error + a.counts.warn > 0 && <span className="addon-tab-count">{a.counts.error + a.counts.warn}</span>}
                </button>
              ))}
            </div>
            <div className="cards platform-cards">
              <div className={`card ${current.counts.error ? 'card-error' : ''}`}>
                <div className="card-title">Failing</div>
                <div className="card-value" data-testid="addon-errors">
                  {current.counts.error}
                </div>
              </div>
              <div className="card">
                <div className="card-title">Warnings</div>
                <div className="card-value">{current.counts.warn}</div>
              </div>
              <div className="card">
                <div className="card-title">In progress</div>
                <div className="card-value">{current.counts.progress}</div>
              </div>
              <div className="card">
                <div className="card-title">Healthy</div>
                <div className="card-value">{current.counts.ok}</div>
              </div>
            </div>
            <div className="muted addon-meta" data-testid="addon-meta">
              {current.description} · {current.version ? `version ${current.version}` : 'controller version not detected'} · <span className="mono">{current.apis.join(', ')}</span>
            </div>
            <div className="chips addon-kinds">
              <button className={`chip chip-btn ${!kind ? 'active' : ''}`} onClick={() => setKind('')} data-testid="addon-kind-all">
                All ({current.items.length})
              </button>
              {current.kinds.map((k) => (
                <button key={k.kind} className={`chip chip-btn ${kind === k.kind ? 'active' : ''}`} onClick={() => setKind(k.kind)} data-testid={`addon-kind-${k.kind}`}>
                  {k.title} ({k.count})
                </button>
              ))}
            </div>
            <DataTable
              rows={rows}
              cols={cols}
              rowKey={itemKey}
              selected={selected}
              onSelect={(i) => setSelected(itemKey(i))}
              filter={filter}
              match={(i, f) => `${i.kind} ${i.namespace ?? ''} ${i.name} ${i.status} ${Object.values(i.columns).join(' ')} ${i.problems.join(' ')}`.toLowerCase().includes(f)}
              empty={onlyProblems ? 'No problems found.' : `No ${kindSpec?.title.toLowerCase() ?? 'objects'} found${namespace ? ` in ${namespace}` : ''}.`}
              testId="addon-row"
              initialSort={{ key: 'health', dir: 1 }}
            />
          </>
        )}
      </div>
      {sel && (
        <aside className="details addon-details" aria-label="Add-on object details" data-testid="addon-details">
          <header className="details-header">
            <div className="details-title">
              <span className="kind-tag">{sel.kind}</span>
              <h2>{sel.name}</h2>
              <div className="muted">{sel.namespace ?? 'cluster-scoped'}</div>
            </div>
            <button className="btn btn-sm" onClick={() => open(sel)} data-testid="addon-open">
              Open
            </button>
            <button className="icon-btn" aria-label="Close details" onClick={() => setSelected(null)}>
              ×
            </button>
          </header>
          <div className="details-body">
            <p>
              <StatusBadge status={BADGE[sel.health]} label={sel.status} />
            </p>
            {sel.problems.length > 0 && (
              <div className="inline-error addon-problems">
                {sel.problems.map((p) => (
                  <div key={p}>• {p}</div>
                ))}
              </div>
            )}
            {sel.details.length > 0 && (
              <table className="mini-table addon-kv">
                <tbody>
                  {sel.details.map(([k, v]) => (
                    <tr key={k}>
                      <th>{k}</th>
                      <td className="pre-wrap">{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {sel.related.length > 0 && (
              <>
                <h3 className="sub-h">Related</h3>
                <ul className="addon-related">
                  {sel.related.map((r) => (
                    <li key={`${r.kind}/${r.namespace ?? ''}/${r.name}`}>
                      <button className="link" onClick={() => open(r)}>
                        {r.kind} {r.namespace ? `${r.namespace}/` : ''}
                        {r.name}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
