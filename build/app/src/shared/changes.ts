// Change history: what changed on tracked objects, as field-level diffs.
import type { KubeObject } from './types';
import { diffObjects, summarizeChanges, type FieldChange } from './diff';

export interface ChangeRecord {
  id: number;
  at: number;
  type: 'ADDED' | 'MODIFIED' | 'DELETED';
  apiVersion: string;
  kind: string;
  namespace?: string;
  name: string;
  changes: FieldChange[];
  summary: string[];
  /** Field manager of the most recent write (e.g. kubectl-client-side-apply, helm, argocd-controller). */
  actor?: string;
}

export interface ChangeQuery {
  namespace?: string;
  kind?: string;
  name?: string;
  since?: number;
  search?: string;
  limit?: number;
}

export interface ChangeTrackerStatus {
  enabled: boolean;
  startedAt?: number;
  count: number;
  kinds: Array<{ kind: string; state: 'connecting' | 'live' | 'error'; error?: string }>;
  scope: 'cluster' | 'namespace';
  namespace?: string;
}

/** Kinds whose changes are recorded (group, kind). Pods and ReplicaSets are left out: they change constantly. */
export const TRACKED_KINDS: Array<[string, string]> = [
  ['apps', 'Deployment'],
  ['apps', 'StatefulSet'],
  ['apps', 'DaemonSet'],
  ['batch', 'CronJob'],
  ['', 'Service'],
  ['networking.k8s.io', 'Ingress'],
  ['', 'ConfigMap'],
  ['', 'Secret'],
  ['autoscaling', 'HorizontalPodAutoscaler'],
  ['policy', 'PodDisruptionBudget'],
  ['networking.k8s.io', 'NetworkPolicy'],
  ['rbac.authorization.k8s.io', 'Role'],
  ['rbac.authorization.k8s.io', 'RoleBinding'],
  ['rbac.authorization.k8s.io', 'ClusterRole'],
  ['rbac.authorization.k8s.io', 'ClusterRoleBinding'],
  ['', 'Node'],
];

const IGNORED_ANNOTATIONS = /^(kubectl\.kubernetes\.io\/last-applied-configuration|deployment\.kubernetes\.io\/revision|control-plane\.alpha\.kubernetes\.io\/leader|endpoints\.kubernetes\.io\/last-change-trigger-time|autoscaling\.alpha\.kubernetes\.io\/.*|node\.alpha\.kubernetes\.io\/ttl|volumes\.kubernetes\.io\/controller-managed-attach-detach|flannel\.alpha\.coreos\.com\/.*|csi\.volume\.kubernetes\.io\/nodeid|k3s\.io\/.*|rke2\.io\/.*|alpha\.kubernetes\.io\/provided-node-ip)$/;
const MAX_VALUE = 4096;

/** Objects whose updates are bookkeeping, not configuration (leader election, generated CA bundles). */
export function isNoise(o: KubeObject): boolean {
  if (o.kind === 'ConfigMap' && (o.metadata.annotations?.['control-plane.alpha.kubernetes.io/leader'] || o.metadata.name === 'kube-root-ca.crt')) return true;
  if (o.kind === 'Secret' && ((o as any).type === 'helm.sh/release.v1' || (o as any).type === 'kubernetes.io/service-account-token')) return true;
  return false;
}

const clip = (v: string, hash: (s: string) => string) => (v.length > MAX_VALUE ? `<${(v.length / 1024).toFixed(1)} KB, sha256:${hash(v)}>` : v);

/**
 * The part of an object whose changes matter, with Secret values replaced by short hashes and large values clipped.
 * Status and server bookkeeping are dropped.
 */
export function trackedView(o: KubeObject, hash: (s: string) => string): Record<string, unknown> {
  const md = o.metadata ?? ({} as KubeObject['metadata']);
  const annotations = Object.fromEntries(Object.entries(md.annotations ?? {}).filter(([k]) => !IGNORED_ANNOTATIONS.test(k)));
  const view: Record<string, unknown> = { metadata: { labels: md.labels ?? {}, ...(o.kind === 'Node' ? {} : { annotations }) } };
  const a = o as any;
  if (o.kind === 'Secret') {
    view.type = a.type;
    view.data = Object.fromEntries(Object.entries(a.data ?? {}).map(([k, v]) => [k, `sha256:${hash(String(v))}`]));
  } else if (o.kind === 'ConfigMap') {
    view.data = Object.fromEntries(Object.entries(a.data ?? {}).map(([k, v]) => [k, clip(String(v), hash)]));
    if (a.binaryData) view.binaryData = Object.fromEntries(Object.entries(a.binaryData).map(([k, v]) => [k, `sha256:${hash(String(v))}`]));
  } else if (o.kind === 'Role' || o.kind === 'ClusterRole') {
    view.rules = a.rules ?? [];
    if (a.aggregationRule) view.aggregationRule = a.aggregationRule;
  } else if (o.kind === 'RoleBinding' || o.kind === 'ClusterRoleBinding') {
    view.roleRef = a.roleRef;
    view.subjects = a.subjects ?? [];
  } else if (o.kind === 'Node') {
    view.spec = { unschedulable: a.spec?.unschedulable ?? false, taints: a.spec?.taints ?? [] };
  } else {
    view.spec = a.spec ?? {};
  }
  return view;
}

/**
 * Field manager of the newest managedFields entry that changed configuration. Status writes are skipped:
 * controllers update status right after every change, which would hide who made it.
 */
export function lastManager(o: KubeObject): string | undefined {
  const mf = (o.metadata?.managedFields ?? []) as Array<{ manager?: string; time?: string; operation?: string; subresource?: string }>;
  let best: { manager?: string; time?: string } | undefined;
  for (const m of mf) if (m.time && m.subresource !== 'status' && (!best?.time || m.time >= best.time)) best = m;
  return best?.manager;
}

const shorten = (v: unknown): unknown => (typeof v === 'string' && v.length > 500 ? `${v.slice(0, 499)}…` : v);

/** A change record for one transition, or null when nothing tracked changed. */
export function computeChange(type: ChangeRecord['type'], prev: Record<string, unknown> | undefined, next: Record<string, unknown> | undefined, o: KubeObject, id: number, at: number): ChangeRecord | null {
  const changes = type === 'MODIFIED' ? diffObjects(prev, next, '', [], 100).map((c) => ({ path: c.path, before: shorten(c.before), after: shorten(c.after) })) : [];
  if (type === 'MODIFIED' && !changes.length) return null;
  const summary = type === 'ADDED' ? ['created'] : type === 'DELETED' ? ['deleted'] : summarizeChanges(changes);
  return { id, at, type, apiVersion: o.apiVersion ?? 'v1', kind: o.kind!, namespace: o.metadata.namespace, name: o.metadata.name, changes, summary, actor: type === 'DELETED' ? undefined : lastManager(o) };
}

export function matchesQuery(r: ChangeRecord, q: ChangeQuery): boolean {
  if (q.namespace && r.namespace !== q.namespace) return false;
  if (q.kind && r.kind !== q.kind) return false;
  if (q.name && r.name !== q.name) return false;
  if (q.since && r.at < q.since) return false;
  if (q.search) {
    const s = q.search.toLowerCase();
    if (![r.name, r.kind, r.namespace ?? '', r.actor ?? '', ...r.summary].some((x) => x.toLowerCase().includes(s))) return false;
  }
  return true;
}
