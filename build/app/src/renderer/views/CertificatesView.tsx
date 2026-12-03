import { useState } from 'react';
import { certStatus, type CertInfo, type CertManagerCert } from '../../shared/certs';
import { call } from '../lib/api';
import type { NavigateTarget } from '../components/DetailsPanel';
import { DataTable, LoadState, useLoad, type Col } from '../ecs/common';
import { StatusBadge } from '../ecs/state';

const STATUS_BADGE = { expired: 'error', critical: 'error', warning: 'warn', ok: 'ok' } as const;
const left = (d: number) => (d < 0 ? `expired ${-d}d ago` : d === 0 ? 'today' : `${d}d`);

/** TLS certificates found in Secrets, with expiry, the Ingresses that use them and cert-manager status. */
export function CertificatesView({ namespace, onNavigate }: { namespace: string; onNavigate: (t: NavigateTarget) => void }) {
  const data = useLoad(() => call('certs:list', namespace || undefined), [namespace], 60000);
  const [filter, setFilter] = useState('');
  const [hideCA, setHideCA] = useState(true);
  const certs = (data.data?.certificates ?? []).filter((c) => !hideCA || !c.isCA);
  const all = data.data?.certificates ?? [];
  const count = (s: ReturnType<typeof certStatus>) => all.filter((c) => !c.isCA && certStatus(c.daysLeft) === s).length;

  const cols: Col<CertInfo>[] = [
    { key: 'status', title: 'Expires in', render: (c) => <StatusBadge status={STATUS_BADGE[certStatus(c.daysLeft)]} label={left(c.daysLeft)} />, sort: (c) => c.daysLeft },
    { key: 'subject', title: 'Subject', render: (c) => <span className="cell-name">{c.subject || c.sans[0] || '(no CN)'}</span>, sort: (c) => c.subject },
    { key: 'sans', title: 'Names', render: (c) => <span className="truncate cert-sans" title={c.sans.join(', ')}>{c.sans.slice(0, 3).join(', ')}{c.sans.length > 3 ? ` +${c.sans.length - 3}` : ''}</span> },
    { key: 'secret', title: 'Secret', render: (c) => <span className="mono">{c.namespace}/{c.secret}{c.index ? ` [${c.index}]` : ''}</span>, sort: (c) => `${c.namespace}/${c.secret}` },
    { key: 'issuer', title: 'Issuer', render: (c) => (c.selfSigned ? <span className="muted">self-signed</span> : c.issuer), sort: (c) => c.issuer },
    { key: 'used', title: 'Used by', render: (c) => c.usedBy.join(', ') || <span className="muted">—</span> },
    { key: 'managed', title: 'Managed by', render: (c) => (c.managedBy ? <span className="tag">cert-manager · {c.managedBy}</span> : c.isCA ? <span className="tag">CA</span> : '') },
    { key: 'notAfter', title: 'Not after', render: (c) => new Date(c.notAfter).toLocaleDateString(), sort: (c) => c.notAfter },
  ];
  const cmCols: Col<CertManagerCert>[] = [
    { key: 'ready', title: 'Ready', render: (c) => <StatusBadge status={c.ready ? 'ok' : 'error'} label={c.ready ? 'Ready' : 'Not ready'} />, sort: (c) => (c.ready ? 1 : 0) },
    { key: 'name', title: 'Certificate', render: (c) => <span className="cell-name">{c.name}</span>, sort: (c) => c.name },
    { key: 'ns', title: 'Namespace', render: (c) => c.namespace, sort: (c) => c.namespace },
    { key: 'secret', title: 'Secret', render: (c) => <span className="mono">{c.secretName}</span> },
    { key: 'issuer', title: 'Issuer', render: (c) => c.issuer ?? '' },
    { key: 'dns', title: 'DNS names', render: (c) => <span className="truncate">{c.dnsNames.join(', ')}</span> },
    { key: 'renew', title: 'Renews', render: (c) => (c.renewalTime ? new Date(c.renewalTime).toLocaleDateString() : ''), sort: (c) => c.renewalTime ?? '' },
    { key: 'msg', title: 'Message', render: (c) => <span className="truncate" title={c.message}>{c.message ?? ''}</span> },
  ];

  return (
    <div className="resource-view platform-view" data-testid="certs-view">
      <div className="list-pane">
        <div className="view-header">
          <h1>Certificates</h1>
          <span className="count">{certs.length}</span>
          <span className="muted">TLS certificates in Secrets{namespace ? ` · namespace ${namespace}` : ' · all namespaces'} · only metadata is read into the window</span>
          <div className="spacer" />
          <label className="check">
            <input type="checkbox" checked={hideCA} onChange={(e) => setHideCA(e.target.checked)} /> Hide CA certificates
          </label>
          <input className="search" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter certificates" />
          <button className="btn btn-sm" onClick={() => void data.reload()}>
            Refresh
          </button>
        </div>
        {data.data && (
          <div className="cards platform-cards">
            <div className={`card ${count('expired') ? 'card-error' : ''}`}>
              <div className="card-title">Expired</div>
              <div className="card-value" data-testid="certs-expired">
                {count('expired')}
              </div>
            </div>
            <div className={`card ${count('critical') ? 'card-error' : ''}`}>
              <div className="card-title">Within 7 days</div>
              <div className="card-value">{count('critical')}</div>
            </div>
            <div className={`card ${count('warning') ? 'card-warn' : ''}`}>
              <div className="card-title">Within 30 days</div>
              <div className="card-value">{count('warning')}</div>
            </div>
            <div className="card card-ok">
              <div className="card-title">Valid</div>
              <div className="card-value">{count('ok')}</div>
            </div>
          </div>
        )}
        <LoadState loading={data.loading && !data.data} error={data.error} what="certificates" />
        {data.data?.notes.map((n) => (
          <div key={n} className="inline-warn">
            {n}
          </div>
        ))}
        {data.data && (
          <DataTable
            rows={certs}
            cols={cols}
            rowKey={(c) => `${c.namespace}/${c.secret}/${c.key}/${c.index}`}
            onSelect={(c) => onNavigate({ kind: 'Secret', apiVersion: 'v1', namespace: c.namespace, name: c.secret })}
            filter={filter}
            match={(c, f) => [c.subject, c.secret, c.namespace, c.issuer, ...c.sans, ...c.usedBy].some((x) => x.toLowerCase().includes(f))}
            empty={all.length ? 'Nothing matches.' : 'No TLS certificates found in Secrets.'}
            initialSort={{ key: 'status', dir: 1 }}
            testId="cert-row"
          />
        )}
        {data.data && data.data.certManager.length > 0 && (
          <div className="mon-pad">
            <h3 className="sub-h">cert-manager Certificates</h3>
            <DataTable
              rows={data.data.certManager}
              cols={cmCols}
              rowKey={(c) => `${c.namespace}/${c.name}`}
              onSelect={(c) => onNavigate({ kind: 'Certificate', namespace: c.namespace, name: c.name })}
              filter={filter}
              match={(c, f) => [c.name, c.namespace, c.secretName, ...c.dnsNames].some((x) => x.toLowerCase().includes(f))}
              empty="Nothing matches."
              initialSort={{ key: 'ready', dir: 1 }}
              testId="cm-row"
            />
          </div>
        )}
      </div>
    </div>
  );
}
