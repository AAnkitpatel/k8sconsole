import { useEffect, useMemo, useState } from 'react';
import { upgradeTargets, type UpgradeFinding, type UpgradeSeverity } from '../../shared/upgrade';
import { call, errorMessage } from '../lib/api';
import type { NavigateTarget } from '../components/DetailsPanel';

type Report = Awaited<ReturnType<typeof callUpgrade>>;
const callUpgrade = (target: string, ns?: string) => call('upgrade:impact', target, ns);

const SEV: Record<UpgradeSeverity, { cls: string; label: string }> = {
  blocker: { cls: 'sev-critical', label: '⛔ blocker' },
  warning: { cls: 'sev-medium', label: '◆ warning' },
  info: { cls: 'sev-low', label: 'ℹ info' },
};
const CATEGORY: Record<UpgradeFinding['category'], string> = { 'removed-api': 'Removed APIs', helm: 'Helm releases', 'api-calls': 'API clients', kubelet: 'Nodes', crd: 'Custom resources', path: 'Upgrade path' };

/** Upgrade impact: what breaks when the cluster moves to a newer Kubernetes minor version. */
export function UpgradeView({ serverVersion, onNavigate }: { serverVersion?: string; onNavigate: (t: NavigateTarget) => void }) {
  const targets = useMemo(() => upgradeTargets(serverVersion, 4), [serverVersion]);
  const [target, setTarget] = useState(targets[0] ?? '');
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => setTarget((t) => (targets.includes(t) ? t : targets[0] ?? '')), [targets]);

  const run = async (t = target) => {
    if (!t) return;
    setBusy(true);
    setError(null);
    try {
      setReport(await callUpgrade(t));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (target) void run(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const groups = useMemo(() => {
    const m = new Map<string, UpgradeFinding[]>();
    for (const f of report?.findings ?? []) (m.get(f.category) ?? m.set(f.category, []).get(f.category)!).push(f);
    return [...m];
  }, [report]);

  return (
    <div className="resource-view platform-view" data-testid="upgrade-view">
      <div className="list-pane">
        <div className="view-header">
          <h1>Upgrade Impact</h1>
          <span className="muted">from Kubernetes {serverVersion ?? 'unknown'}</span>
          <div className="spacer" />
          <label className="muted" htmlFor="upgrade-target">
            Target version
          </label>
          <select id="upgrade-target" value={target} onChange={(e) => setTarget(e.target.value)} data-testid="upgrade-target">
            {targets.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <button className="btn btn-sm" onClick={() => void run()} disabled={busy || !target}>
            {busy ? 'Checking…' : 'Check again'}
          </button>
        </div>
        {!targets.length && <div className="inline-warn">The cluster version is not known, so no upgrade targets can be offered.</div>}
        {error && <div className="inline-error">{error}</div>}
        {busy && !report && <div className="empty">Checking manifests, Helm releases, nodes and custom resources…</div>}
        {report && (
          <>
            <div className="cards platform-cards">
              <div className={`card ${report.counts.blocker ? 'card-error' : ''}`}>
                <div className="card-title">Blockers</div>
                <div className="card-value" data-testid="upgrade-blockers">
                  {report.counts.blocker}
                </div>
                <div className="card-sub">fix before upgrading</div>
              </div>
              <div className="card">
                <div className="card-title">Warnings</div>
                <div className="card-value">{report.counts.warning}</div>
              </div>
              <div className="card">
                <div className="card-title">Path</div>
                <div className="card-value upgrade-path">{[report.from, ...report.steps].join(' → ')}</div>
                <div className="card-sub">one minor version per step</div>
              </div>
              <div className="card">
                <div className="card-title">Checked</div>
                <div className="card-sub">
                  {report.helmReleases} Helm release{report.helmReleases === 1 ? '' : 's'} · {report.nodes} node{report.nodes === 1 ? '' : 's'} · {report.crds} CRD{report.crds === 1 ? '' : 's'}
                </div>
              </div>
            </div>
            {report.notes.map((n) => (
              <div key={n} className="inline-warn">
                {n}
              </div>
            ))}
            {report.findings.filter((f) => f.category !== 'path').length === 0 && (
              <div className="empty issues-clear" data-testid="upgrade-clear">
                <p>✓ Nothing found that blocks the upgrade to {report.to}.</p>
                <p className="muted">Still read the Kubernetes {report.to} release notes and your provider’s upgrade notes, and upgrade a non-production cluster first.</p>
              </div>
            )}
            <div className="issues mon-pad">
              {groups.map(([cat, list]) => (
                <section key={cat}>
                  <h3 className="sub-h">
                    {CATEGORY[cat as UpgradeFinding['category']]} ({list.length})
                  </h3>
                  {list.map((f) => (
                    <div key={f.id} className={`issue ${SEV[f.severity].cls}`} data-testid="upgrade-finding">
                      <div className="issue-head">
                        <button className="issue-main" onClick={() => setOpen((o) => (o === f.id ? null : f.id))} aria-expanded={open === f.id}>
                          <span className={`sev-chip ${SEV[f.severity].cls}`}>{SEV[f.severity].label}</span>
                          <span className="issue-title">{f.title}</span>
                        </button>
                        {f.target && f.target.kind !== 'HelmRelease' && (
                          <button className="btn btn-sm" onClick={() => onNavigate({ kind: f.target!.kind, apiVersion: f.target!.apiVersion, namespace: f.target!.namespace, name: f.target!.name })}>
                            Open
                          </button>
                        )}
                      </div>
                      {open === f.id && (
                        <div className="issue-body">
                          <p className="pre-wrap">{f.detail}</p>
                          {f.fix && (
                            <p>
                              <b>Fix:</b> {f.fix}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </section>
              ))}
            </div>
            {report.removedOnTheWay.length > 0 && (
              <details className="mon-pad">
                <summary className="muted">API versions removed between {report.from} and {report.to} ({report.removedOnTheWay.length})</summary>
                <table className="mini-table">
                  <thead>
                    <tr>
                      <th>API version</th>
                      <th>Kinds</th>
                      <th>Removed in</th>
                      <th>Use instead</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.removedOnTheWay.map((r) => (
                      <tr key={`${r.group}/${r.version}/${r.kinds?.join(',')}`}>
                        <td className="mono">
                          {r.group ? `${r.group}/` : ''}
                          {r.version}
                        </td>
                        <td>{r.kinds?.join(', ') ?? 'all'}</td>
                        <td>{r.removedIn}</td>
                        <td>{r.replacement}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}
          </>
        )}
      </div>
    </div>
  );
}
