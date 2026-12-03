// Diffing for Compare (YAML text) and Change history (object fields).
import type { KubeObject } from './types';

export type LineOp = 'same' | 'add' | 'del';
export interface DiffLine {
  op: LineOp;
  text: string;
  /** 1-based line numbers in the left (a) and right (b) text. */
  a?: number;
  b?: number;
}

/** Line diff (Myers, O((N+M)·D)). Very large, very different inputs fall back to a plain replace. */
export function diffLines(a: string, b: string, maxEdits = 4000): DiffLine[] {
  const x = a === '' ? [] : a.split('\n');
  const y = b === '' ? [] : b.split('\n');
  // Common prefix and suffix are cheap and make the core search much smaller.
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  const xs = x.slice(pre, x.length - suf);
  const ys = y.slice(pre, y.length - suf);
  const out: DiffLine[] = [];
  for (let i = 0; i < pre; i++) out.push({ op: 'same', text: x[i], a: i + 1, b: i + 1 });
  out.push(...myers(xs, ys, pre, maxEdits));
  for (let i = 0; i < suf; i++) {
    const ai = x.length - suf + i;
    const bi = y.length - suf + i;
    out.push({ op: 'same', text: x[ai], a: ai + 1, b: bi + 1 });
  }
  return out;
}

function myers(x: string[], y: string[], offset: number, maxEdits: number): DiffLine[] {
  const n = x.length;
  const m = y.length;
  if (!n && !m) return [];
  const replace = (): DiffLine[] => [...x.map((t, i) => ({ op: 'del' as const, text: t, a: offset + i + 1 })), ...y.map((t, i) => ({ op: 'add' as const, text: t, b: offset + i + 1 }))];
  if (!n || !m) return replace();
  const max = Math.min(n + m, maxEdits);
  const size = 2 * max + 1;
  const v = new Int32Array(size).fill(-1);
  const trace: Int32Array[] = [];
  v[max + 1] = 0;
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let px: number;
      if (k === -d || (k !== d && v[max + k - 1] < v[max + k + 1])) px = v[max + k + 1];
      else px = v[max + k - 1] + 1;
      let py = px - k;
      while (px < n && py < m && x[px] === y[py]) {
        px++;
        py++;
      }
      v[max + k] = px;
      if (px >= n && py >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return replace();
  // Walk the trace backwards to recover the edit script.
  const ops: DiffLine[] = [];
  let px = n;
  let py = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const tv = trace[d];
    const k = px - py;
    const prevK = k === -d || (k !== d && tv[max + k - 1] < tv[max + k + 1]) ? k + 1 : k - 1;
    const prevX = Math.max(0, tv[max + prevK]);
    const prevY = prevX - prevK;
    while (px > prevX && py > prevY) {
      px--;
      py--;
      ops.push({ op: 'same', text: x[px], a: offset + px + 1, b: offset + py + 1 });
    }
    if (d > 0) {
      if (px === prevX) {
        py--;
        ops.push({ op: 'add', text: y[py], b: offset + py + 1 });
      } else {
        px--;
        ops.push({ op: 'del', text: x[px], a: offset + px + 1 });
      }
    }
  }
  return ops.reverse();
}

export interface DiffRow {
  left?: DiffLine;
  right?: DiffLine;
}

/** Pairs a line diff into side-by-side rows (deletions next to the additions that replace them). */
export function sideBySide(lines: DiffLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].op === 'same') {
      rows.push({ left: lines[i], right: lines[i] });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].op !== 'same') (lines[i].op === 'del' ? dels : adds).push(lines[i++]);
    for (let j = 0; j < Math.max(dels.length, adds.length); j++) rows.push({ left: dels[j], right: adds[j] });
  }
  return rows;
}

/** Keeps changed rows plus `context` unchanged rows around them; gaps become null. */
export function collapseRows(rows: DiffRow[], context = 3): Array<DiffRow | null> {
  const changed = rows.map((r) => !(r.left && r.right && r.left.op === 'same'));
  const keep = rows.map((_, i) => {
    for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) if (changed[j]) return true;
    return false;
  });
  const out: Array<DiffRow | null> = [];
  rows.forEach((r, i) => {
    if (keep[i]) out.push(r);
    else if (out[out.length - 1] !== null) out.push(null);
  });
  return out;
}

const NOISY_ANNOTATIONS = ['kubectl.kubernetes.io/last-applied-configuration', 'deployment.kubernetes.io/revision', 'meta.helm.sh/release-name', 'meta.helm.sh/release-namespace'];

/** Removes server-assigned fields so two objects (or two versions of one) compare on what people set. */
export function cleanForCompare(obj: KubeObject, opts: { specOnly?: boolean; keepIdentity?: boolean } = {}): KubeObject {
  const o: KubeObject = JSON.parse(JSON.stringify(obj ?? {}));
  const md: any = o.metadata ?? {};
  for (const f of ['managedFields', 'resourceVersion', 'uid', 'creationTimestamp', 'generation', 'selfLink', 'ownerReferences']) delete md[f];
  if (!opts.keepIdentity) {
    delete md.name;
    delete md.namespace;
  }
  if (md.annotations) {
    for (const a of NOISY_ANNOTATIONS) delete md.annotations[a];
    if (!Object.keys(md.annotations).length) delete md.annotations;
  }
  if (md.labels && !Object.keys(md.labels).length) delete md.labels;
  // Pod template hashes differ between any two ReplicaSets; they are noise in a comparison.
  if (md.labels) delete md.labels['pod-template-hash'];
  if ((o as any).spec?.template?.metadata?.labels) delete (o as any).spec.template.metadata.labels['pod-template-hash'];
  if ((o as any).spec?.selector?.matchLabels) delete (o as any).spec.selector.matchLabels['pod-template-hash'];
  if (opts.specOnly) {
    delete (o as any).status;
    for (const k of Object.keys(md)) if (k !== 'labels' && k !== 'annotations' && k !== 'name' && k !== 'namespace') delete md[k];
  }
  o.metadata = md;
  return o;
}

export interface FieldChange {
  path: string;
  before?: unknown;
  after?: unknown;
}

const keyedBy = (arr: unknown[]): string | null => {
  if (!arr.length) return null;
  for (const k of ['name', 'containerPort', 'mountPath', 'key', 'ip']) if (arr.every((e) => e && typeof e === 'object' && (typeof (e as any)[k] === 'string' || typeof (e as any)[k] === 'number')) && new Set(arr.map((e) => (e as any)[k])).size === arr.length) return k;
  return null;
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Field-level differences between two values. Arrays of named items are matched by name, not position. */
export function diffObjects(before: unknown, after: unknown, path = '', out: FieldChange[] = [], limit = 500): FieldChange[] {
  if (out.length >= limit) return out;
  if (before === after) return out;
  if (isObj(before) && isObj(after)) {
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) diffObjects(before[k], after[k], path ? `${path}.${k}` : k, out, limit);
    return out;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const key = keyedBy(before) && keyedBy(before) === keyedBy(after) ? keyedBy(before)! : null;
    if (key) {
      const mb = new Map(before.map((e: any) => [String(e[key]), e]));
      const ma = new Map(after.map((e: any) => [String(e[key]), e]));
      for (const k of new Set([...mb.keys(), ...ma.keys()])) diffObjects(mb.get(k), ma.get(k), `${path}[${k}]`, out, limit);
      return out;
    }
    if (JSON.stringify(before) === JSON.stringify(after)) return out;
    if (before.length === after.length && before.every((e) => isObj(e) || Array.isArray(e))) {
      before.forEach((e, i) => diffObjects(e, after[i], `${path}[${i}]`, out, limit));
      return out;
    }
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) out.push({ path, before, after });
  return out;
}

const short = (v: unknown, max = 60): string => {
  if (v === undefined) return '∅';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/** One-line highlights of a change ("image app: 1.2 → 1.3", "replicas 2 → 3"), most telling first. */
export function summarizeChanges(changes: FieldChange[]): string[] {
  const out: string[] = [];
  for (const c of changes) {
    const img = /containers\[([^\]]+)\]\.image$/.exec(c.path);
    if (img) out.push(`image ${img[1]}: ${short(c.before)} → ${short(c.after)}`);
  }
  for (const c of changes) {
    if (/(^|\.)replicas$/.test(c.path) && c.path.startsWith('spec')) out.push(`replicas ${short(c.before)} → ${short(c.after)}`);
    else if (/\.env(\[|$)/.test(c.path)) out.push(`env ${c.path.replace(/.*\.env\[?/, '').replace(/\].*/, '')} changed`);
    else if (c.path.startsWith('data.') || c.path.startsWith('binaryData.') || c.path.startsWith('stringData.')) out.push(`${c.before === undefined ? 'added' : c.after === undefined ? 'removed' : 'changed'} key ${c.path.replace(/^\w+\./, '')}`);
  }
  for (const c of changes) {
    if (out.length >= 6) break;
    if (/containers\[[^\]]+\]\.image$/.test(c.path) || /(^|\.)replicas$/.test(c.path) || /\.env(\[|$)/.test(c.path) || /^(data|binaryData|stringData)\./.test(c.path)) continue;
    out.push(`${c.path}: ${short(c.before, 40)} → ${short(c.after, 40)}`);
  }
  return [...new Set(out)].slice(0, 6);
}
