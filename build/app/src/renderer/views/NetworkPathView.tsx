import { useEffect, useState } from 'react';
import type { ResourceRef } from '../../shared/types';
import type { DirectionResult } from '../../shared/netpath';
import type { InvokeApi } from '../../shared/api';
import { call, errorMessage } from '../lib/api';

const POD: ResourceRef = { apiVersion: 'v1', kind: 'Pod', plural: 'pods', namespaced: true };
const SVC: ResourceRef = { apiVersion: 'v1', kind: 'Service', plural: 'services', namespaced: true };
type Report = Awaited<ReturnType<typeof check>>;
const check = (req: Parameters<InvokeApi['netpath:check']>[0]) => call('netpath:check', req);

function useNames(ref: ResourceRef, namespace: string) {
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    if (!namespace) return setNames([]);
    let live = true;
    call('resource:list', { resource: ref, namespace })
      .then((l) => live && setNames(l.map((o) => o.metadata.name).sort()))
      .catch(() => live && setNames([]));
    return () => {
      live = false;
    };
  }, [ref, namespace]);
  return names;
}

function Direction({ title, d }: { title: string; d: DirectionResult }) {
  return (
    <div className="netpath-dir">
      <div>
        <b>{title}</b> <span className={`badge ${d.allowed ? 'badge-ok' : 'badge-error'}`}>{d.allowed ? 'allowed' : 'denied'}</span>
      </div>
      {!d.isolated ? (
        <div className="muted">No NetworkPolicy selects this pod in this direction, so all traffic is allowed.</div>
      ) : (
        <>
          <div className="muted">Selected by: {d.policies.join(', ')}</div>
          {d.matches.length ? (
            <ul className="plain-list">
              {d.matches.map((m) => (
                <li key={`${m.policy}/${m.rule}`}>
                  <span className="mono">{m.policy}</span> rule {m.rule + 1}: {m.why}
                </li>
              ))}
            </ul>
          ) : (
            <div>No rule in these policies matches, so the traffic is denied.</div>
          )}
        </>
      )}
    </div>
  );
}

/** Network path check: may a pod reach another pod or a Service, according to the NetworkPolicies? */
export function NetworkPathView({ namespace, namespaces }: { namespace: string; namespaces: string[] }) {
  const first = namespace || namespaces[0] || 'default';
  const [srcNs, setSrcNs] = useState(first);
  const [srcPod, setSrcPod] = useState('');
  const [dstKind, setDstKind] = useState<'Service' | 'Pod'>('Service');
  const [dstNs, setDstNs] = useState(first);
  const [dstName, setDstName] = useState('');
  const [port, setPort] = useState('');
  const [protocol, setProtocol] = useState<'TCP' | 'UDP' | 'SCTP'>('TCP');
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const srcPods = useNames(POD, srcNs);
  const dstNames = useNames(dstKind === 'Pod' ? POD : SVC, dstNs);

  useEffect(() => setSrcPod((p) => (srcPods.includes(p) ? p : '')), [srcPods]);
  useEffect(() => setDstName((p) => (dstNames.includes(p) ? p : '')), [dstNames]);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setReport(await check({ srcNamespace: srcNs, srcPod, dstKind, dstNamespace: dstNs, dstName, port: port ? Number(port) : undefined, protocol }));
    } catch (err) {
      setReport(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const nsOptions = [...new Set([first, ...namespaces])];
  const portOk = !port || (/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535);

  return (
    <div className="resource-view platform-view" data-testid="netpath-view">
      <div className="list-pane">
        <div className="view-header">
          <h1>Network Path</h1>
          <span className="muted">checks NetworkPolicies between a pod and a pod or Service</span>
        </div>
        <div className="netpath-form mon-pad">
          <fieldset>
            <legend>From pod</legend>
            <select value={srcNs} onChange={(e) => setSrcNs(e.target.value)} aria-label="Source namespace" data-testid="netpath-src-ns">
              {nsOptions.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <select value={srcPod} onChange={(e) => setSrcPod(e.target.value)} aria-label="Source pod" data-testid="netpath-src-pod">
              <option value="">Choose pod…</option>
              {srcPods.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </fieldset>
          <span className="netpath-arrow">→</span>
          <fieldset>
            <legend>To</legend>
            <select value={dstKind} onChange={(e) => setDstKind(e.target.value as 'Service' | 'Pod')} aria-label="Destination kind" data-testid="netpath-dst-kind">
              <option>Service</option>
              <option>Pod</option>
            </select>
            <select value={dstNs} onChange={(e) => setDstNs(e.target.value)} aria-label="Destination namespace" data-testid="netpath-dst-ns">
              {nsOptions.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <select value={dstName} onChange={(e) => setDstName(e.target.value)} aria-label="Destination" data-testid="netpath-dst-name">
              <option value="">Choose {dstKind === 'Pod' ? 'pod' : 'Service'}…</option>
              {dstNames.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </fieldset>
          <fieldset>
            <legend>Port</legend>
            <input className={`netpath-port ${portOk ? '' : 'invalid'}`} placeholder="any" value={port} onChange={(e) => setPort(e.target.value.trim())} aria-label="Port" data-testid="netpath-port" />
            <select value={protocol} onChange={(e) => setProtocol(e.target.value as 'TCP')} aria-label="Protocol">
              <option>TCP</option>
              <option>UDP</option>
              <option>SCTP</option>
            </select>
          </fieldset>
          <button className="btn btn-primary" disabled={!srcPod || !dstName || !portOk || busy} onClick={() => void run()} data-testid="netpath-check">
            {busy ? 'Checking…' : 'Check'}
          </button>
        </div>
        {error && <div className="inline-error">{error}</div>}
        {report && (
          <div className="mon-pad" data-testid="netpath-result">
            <div className={`netpath-verdict ${report.allowed ? 'ok' : 'blocked'}`} data-testid="netpath-verdict">
              {report.results.length === 0 ? 'No backend pods to check.' : report.allowed ? `✓ Allowed: ${report.source} can reach ${report.destination}` : `⛔ Blocked: ${report.source} cannot reach ${report.destination}${report.results.some((r) => r.allowed) ? ' on every backend' : ''}`}
            </div>
            {report.notes.map((n) => (
              <div key={n} className="muted">
                {n}
              </div>
            ))}
            {report.results.map((r) => (
              <div key={r.backend} className="netpath-backend">
                <h3 className="sub-h">
                  {report.service ? `Backend pod ${r.backend}` : r.backend}
                  {r.port ? <span className="muted"> · {r.protocol}/{r.port}</span> : null}
                </h3>
                <p>{r.summary}</p>
                <div className="netpath-dirs">
                  <Direction title="Egress from the source" d={r.egress} />
                  <Direction title="Ingress to the destination" d={r.ingress} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
