import { useMemo, useState } from 'react';
import type { ChangeRecord } from '../../shared/changes';
import type { FieldChange } from '../../shared/diff';
import type { AppSettings } from '../../shared/types';
import { call } from '../lib/api';
import type { NavigateTarget } from '../components/DetailsPanel';
import { LoadState, useLoad } from '../ecs/common';

const show = (v: unknown): string => (v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v));

export function FieldChanges({ changes }: { changes: FieldChange[] }) {
  if (!changes.length) return null;
  return (
    <table className="kv-table field-changes" data-testid="field-changes">
      <thead>
        <tr>
          <th>Field</th>
          <th>Before</th>
          <th>After</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((c) => (
          <tr key={c.path}>
            <td className="mono">{c.path}</td>
            <td className="mono diff-del-cell">{show(c.before)}</td>
            <td className="mono diff-add-cell">{show(c.after)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ChangeList({ records, onNavigate, compact }: { records: ChangeRecord[]; onNavigate?: (t: NavigateTarget) => void; compact?: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="changes">
      {records.map((r) => (
        <div key={r.id} className={`change change-${r.type.toLowerCase()}`} data-testid="change-row">
          <div className="change-head">
            <button className="change-main" onClick={() => setOpen((o) => (o === r.id ? null : r.id))} aria-expanded={open === r.id} disabled={!r.changes.length}>
              <span className="change-time muted" title={new Date(r.at).toLocaleString()}>
                {new Date(r.at).toLocaleTimeString()}
              </span>
              <span className={`badge ${r.type === 'DELETED' ? 'badge-error' : r.type === 'ADDED' ? 'badge-ok' : 'badge-pending'}`}>{r.type === 'ADDED' ? 'created' : r.type === 'DELETED' ? 'deleted' : 'changed'}</span>
              {!compact && (
                <span className="change-target">
                  <span className="kind-tag">{r.kind}</span> {r.namespace ? `${r.namespace}/` : ''}
                  <b>{r.name}</b>
                </span>
              )}
              <span className="change-summary">{r.summary.join(' · ')}</span>
              {r.actor && <span className="muted change-actor">by {r.actor}</span>}
            </button>
            {onNavigate && r.type !== 'DELETED' && (
              <button className="btn btn-sm" onClick={() => onNavigate({ kind: r.kind, apiVersion: r.apiVersion, namespace: r.namespace, name: r.name })}>
                Open
              </button>
            )}
          </div>
          {open === r.id && <FieldChanges changes={r.changes} />}
        </div>
      ))}
    </div>
  );
}

/** Change history: what changed on tracked objects since the app connected. */
export function ChangesView({ namespace, settings, onNavigate, onSettings }: { namespace: string; settings: AppSettings; onNavigate: (t: NavigateTarget) => void; onSettings: (s: AppSettings) => void }) {
  const [kind, setKind] = useState('');
  const [search, setSearch] = useState('');
  const [minutes, setMinutes] = useState(0);
  const status = useLoad(() => call('changes:status'), [], 5000);
  const data = useLoad(() => call('changes:list', { namespace: namespace || undefined, kind: kind || undefined, search: search.trim() || undefined, since: minutes ? Date.now() - minutes * 60_000 : undefined, limit: 1000 }), [namespace, kind, search, minutes], 5000);
  const st = status.data;
  const records = data.data ?? [];
  const kinds = useMemo(() => [...new Set((st?.kinds ?? []).map((k) => k.kind))].sort(), [st]);
  const failing = (st?.kinds ?? []).filter((k) => k.state === 'error');

  return (
    <div className="resource-view platform-view" data-testid="changes-view">
      <div className="list-pane">
        <div className="view-header">
          <h1>Change History</h1>
          <span className="count">{records.length}</span>
          <span className="muted">
            {st?.enabled ? `recording since ${st.startedAt ? new Date(st.startedAt).toLocaleTimeString() : '…'} · ${st.scope === 'namespace' ? `namespace ${st.namespace}` : 'whole cluster'} · kept in memory until you disconnect` : 'recording is off'}
          </span>
          <div className="spacer" />
          <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
            <option value="">All kinds</option>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} aria-label="Time window">
            <option value={0}>Any time</option>
            <option value={15}>Last 15 minutes</option>
            <option value={60}>Last hour</option>
            <option value={360}>Last 6 hours</option>
          </select>
          <input className="search" placeholder="Search name, field manager, change…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search changes" />
        </div>
        {st && !st.enabled && (
          <div className="empty">
            <p>Change history is turned off.</p>
            <button className="btn btn-primary" onClick={() => void call('settings:update', { changeTracking: true }).then(onSettings)} disabled={settings.changeTracking}>
              Turn on
            </button>
          </div>
        )}
        {failing.length > 0 && <div className="inline-warn">Not recorded: {failing.map((k) => `${k.kind} (${k.error ?? 'error'})`).join(' · ')}</div>}
        <LoadState loading={data.loading && !data.data} error={data.error} what="changes" />
        {st?.enabled && data.data && records.length === 0 && (
          <div className="empty" data-testid="changes-empty">
            <p>No changes recorded yet.</p>
            <p className="muted">Edits to workloads, Services, Ingresses, ConfigMaps, Secrets (values are hashed), autoscalers, policies, RBAC and node cordons appear here as field-level diffs, with the tool that made them.</p>
          </div>
        )}
        <div className="mon-pad">
          <ChangeList records={records} onNavigate={onNavigate} />
        </div>
      </div>
    </div>
  );
}
