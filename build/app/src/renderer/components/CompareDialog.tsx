import { useEffect, useMemo, useState } from 'react';
import { stringify } from 'yaml';
import type { KubeObject, ResourceRef } from '../../shared/types';
import { cleanForCompare, collapseRows, diffLines, diffObjects, sideBySide } from '../../shared/diff';
import { call, errorMessage } from '../lib/api';
import { Modal } from './Dialogs';

const toYaml = (o: KubeObject, specOnly: boolean) => stringify(cleanForCompare(o, { specOnly, keepIdentity: false }), { lineWidth: 0, sortMapEntries: false });

/** Side-by-side comparison of two objects of the same kind (for example the same Deployment in staging and production). */
export function CompareDialog({ object, refInfo, onClose }: { object: KubeObject; refInfo: ResourceRef; onClose: () => void }) {
  const [namespace, setNamespace] = useState(object.metadata.namespace ?? '');
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [names, setNames] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [other, setOther] = useState<KubeObject | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [specOnly, setSpecOnly] = useState(true);
  const [changesOnly, setChangesOnly] = useState(true);

  useEffect(() => {
    if (!refInfo.namespaced) return;
    void call('cluster:status')
      .then((s) => setNamespaces(s.namespaces))
      .catch(() => undefined);
  }, [refInfo.namespaced]);

  useEffect(() => {
    setNames([]);
    setName('');
    setOther(null);
    call('resource:list', { resource: refInfo, namespace: refInfo.namespaced ? namespace || undefined : undefined })
      .then((list) => {
        // The object itself is not offered (same name in the same namespace, or same name when cluster-scoped).
        const sameScope = !refInfo.namespaced || namespace === (object.metadata.namespace ?? '');
        const n = list.map((o) => o.metadata.name).filter((x) => !(sameScope && x === object.metadata.name));
        setNames([...new Set(n)].sort());
        setError(null);
      })
      .catch((e) => setError(errorMessage(e)));
  }, [namespace, refInfo, object.metadata.name, object.metadata.namespace]);

  useEffect(() => {
    if (!name) return setOther(null);
    call('resource:get', refInfo, refInfo.namespaced ? namespace : undefined, name)
      .then((o) => {
        setOther(o);
        setError(null);
      })
      .catch((e) => setError(errorMessage(e)));
  }, [name, namespace, refInfo]);

  const result = useMemo(() => {
    if (!other) return null;
    const rows = sideBySide(diffLines(toYaml(object, specOnly), toYaml(other, specOnly)));
    const fields = diffObjects(cleanForCompare(object, { specOnly }), cleanForCompare(other, { specOnly }), '', [], 200);
    return { rows: changesOnly ? collapseRows(rows, 3) : rows, fields: fields.length, total: rows.length };
  }, [object, other, specOnly, changesOnly]);

  const label = (o: KubeObject) => `${o.metadata.namespace ? `${o.metadata.namespace}/` : ''}${o.metadata.name}`;

  return (
    <Modal title={`Compare ${object.kind} ${object.metadata.name}`} wide onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <div className="toolbar compare-pick">
        <span className="muted">with</span>
        {refInfo.namespaced && (
          <select value={namespace} onChange={(e) => setNamespace(e.target.value)} aria-label="Namespace to compare with" data-testid="compare-namespace">
            {[...new Set([object.metadata.namespace ?? '', ...namespaces])].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        )}
        <select value={name} onChange={(e) => setName(e.target.value)} aria-label="Object to compare with" data-testid="compare-name">
          <option value="">Choose {object.kind}…</option>
          {names.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <div className="spacer" />
        <label className="check">
          <input type="checkbox" checked={specOnly} onChange={(e) => setSpecOnly(e.target.checked)} /> Configuration only (no status)
        </label>
        <label className="check">
          <input type="checkbox" checked={changesOnly} onChange={(e) => setChangesOnly(e.target.checked)} /> Differences only
        </label>
      </div>
      {error && <div className="inline-error">{error}</div>}
      {!other && !error && <p className="muted">Pick an object. Server-assigned fields (uid, resourceVersion, managed fields, timestamps) are ignored.</p>}
      {other && result && (
        <>
          <div className="muted compare-summary" data-testid="compare-summary">
            {result.fields === 0 ? 'No differences.' : `${result.fields}${result.fields >= 200 ? '+' : ''} field${result.fields === 1 ? '' : 's'} differ.`}
          </div>
          <div className="diff-grid" data-testid="compare-diff">
            <div className="diff-col-head">{label(object)}</div>
            <div className="diff-col-head">{label(other)}</div>
            {result.rows.map((r, i) =>
              r === null ? (
                <div key={i} className="diff-gap">
                  ⋯
                </div>
              ) : (
                <div key={i} className="diff-row">
                  <div className={`diff-cell ${r.left?.op === 'del' ? 'diff-del' : ''}`}>
                    <span className="diff-ln">{r.left?.a ?? ''}</span>
                    {r.left?.text ?? ''}
                  </div>
                  <div className={`diff-cell ${r.right?.op === 'add' ? 'diff-add' : ''}`}>
                    <span className="diff-ln">{r.right?.b ?? ''}</span>
                    {r.right?.text ?? ''}
                  </div>
                </div>
              ),
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
