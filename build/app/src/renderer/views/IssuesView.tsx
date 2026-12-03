import { useMemo, useState } from 'react';
import { issuePrompt, type Issue } from '../../shared/issues';
import { call } from '../lib/api';
import type { NavigateTarget } from '../components/DetailsPanel';
import { LoadState, useLoad } from '../ecs/common';
import { ago } from '../ecs/state';

/** The Issues queue: what is broken right now, one row per root object, worst first. */
export function IssuesView({ namespace, onNavigate, onAsk }: { namespace: string; onNavigate: (t: NavigateTarget) => void; onAsk: (text: string) => void }) {
  const data = useLoad(() => call('issues:list', namespace || undefined), [namespace], 20000);
  const [severity, setSeverity] = useState<'all' | 'critical' | 'warning'>('all');
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<string | null>(null);

  const issues = useMemo(() => data.data?.issues ?? [], [data.data]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return issues.filter((i) => (severity === 'all' || i.severity === severity) && (!q || [i.title, i.reason, i.message, i.target.kind, i.target.name, i.target.namespace ?? ''].some((x) => x.toLowerCase().includes(q))));
  }, [issues, severity, filter]);
  const critical = issues.filter((i) => i.severity === 'critical').length;
  const target = (i: Issue) => `${i.target.kind} ${i.target.namespace ? `${i.target.namespace}/` : ''}${i.target.name}`;

  return (
    <div className="resource-view platform-view" data-testid="issues-view">
      <div className="list-pane">
        <div className="view-header">
          <h1>Issues</h1>
          <span className="count" data-testid="issues-count">
            {issues.length}
          </span>
          <span className="muted">
            {namespace ? `namespace ${namespace}` : 'all namespaces'}
            {data.data ? ` · checked ${ago(data.data.checkedAt) || 'just now'} ago · refreshes every 20s` : ''}
          </span>
          <div className="spacer" />
          <div className="segmented" role="radiogroup" aria-label="Severity">
            {(['all', 'critical', 'warning'] as const).map((s) => (
              <button key={s} role="radio" aria-checked={severity === s} className={severity === s ? 'active' : ''} onClick={() => setSeverity(s)}>
                {s === 'all' ? 'All' : s === 'critical' ? `Critical (${critical})` : `Warning (${issues.length - critical})`}
              </button>
            ))}
          </div>
          <input className="search" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter issues" />
          <button className="btn btn-sm" onClick={() => void data.reload()}>
            Refresh
          </button>
        </div>
        <LoadState loading={data.loading && !data.data} error={data.error} what="issues" />
        {data.data?.notes.length ? <div className="inline-warn">Partial check: {data.data.notes.join(' · ')}</div> : null}
        {data.data && issues.length === 0 && (
          <div className="empty issues-clear" data-testid="issues-empty">
            <p>✓ No issues found.</p>
            <p className="muted">Pods, workloads, Services, Ingresses, volumes, nodes, autoscalers, GitOps objects and certificates all look healthy.</p>
          </div>
        )}
        <div className="issues mon-pad">
          {shown.map((i) => (
            <div key={i.id} className={`issue sev-${i.severity === 'critical' ? 'critical' : 'medium'}`} data-testid="issue-row">
              <div className="issue-head">
                <button className="issue-main" onClick={() => setOpen((o) => (o === i.id ? null : i.id))} aria-expanded={open === i.id}>
                  <span className={`sev-chip sev-${i.severity === 'critical' ? 'critical' : 'medium'}`}>{i.severity === 'critical' ? '⛔ critical' : '◆ warning'}</span>
                  <span className="issue-title">{i.title}</span>
                  <span className="tag mono">{i.reason}</span>
                  <span className="muted issue-target">{target(i)}</span>
                  {i.pods && i.pods.length > 0 && <span className="muted">· {i.pods.length} pod{i.pods.length === 1 ? '' : 's'}</span>}
                  {i.since && <span className="muted">· {ago(Date.parse(i.since))} ago</span>}
                </button>
                <button className="btn btn-sm" onClick={() => onNavigate({ kind: i.target.kind, apiVersion: i.target.apiVersion, namespace: i.target.namespace, name: i.target.name })} data-testid="issue-open">
                  Open
                </button>
                <button className="btn btn-sm btn-primary" onClick={() => onAsk(issuePrompt(i))} data-testid="issue-ask" title="Ask the AI Assistant to investigate this issue">
                  ✦ Ask Assistant
                </button>
              </div>
              {open === i.id && (
                <div className="issue-body">
                  <p className="pre-wrap">{i.message}</p>
                  <p>
                    <b>Next step:</b> {i.hint}
                  </p>
                  {i.pods && i.pods.length > 0 && (
                    <div className="issue-pods">
                      <span className="muted">Pods:</span>
                      {i.pods.slice(0, 20).map((p) => (
                        <button key={p} className="link" onClick={() => onNavigate({ kind: 'Pod', apiVersion: 'v1', namespace: i.target.namespace, name: p })}>
                          {p}
                        </button>
                      ))}
                      {i.pods.length > 20 && <span className="muted">and {i.pods.length - 20} more</span>}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          {data.data && issues.length > 0 && shown.length === 0 && <div className="empty">Nothing matches.</div>}
        </div>
      </div>
    </div>
  );
}
