// Kubernetes API versions that were removed, and where objects still declare them.
import type { KubeObject } from './types';

export interface RemovedApi {
  group: string;
  version: string;
  /** Kinds affected; undefined means every kind of the group version. */
  kinds?: string[];
  /** First Kubernetes minor version that no longer serves it, e.g. "1.25". */
  removedIn: string;
  replacement: string;
}

export const REMOVED_APIS: RemovedApi[] = [
  { group: 'extensions', version: 'v1beta1', kinds: ['Deployment', 'DaemonSet', 'ReplicaSet', 'NetworkPolicy', 'PodSecurityPolicy'], removedIn: '1.16', replacement: 'apps/v1 (networking.k8s.io/v1 for NetworkPolicy)' },
  { group: 'extensions', version: 'v1beta1', kinds: ['Ingress'], removedIn: '1.22', replacement: 'networking.k8s.io/v1' },
  { group: 'apps', version: 'v1beta1', removedIn: '1.16', replacement: 'apps/v1' },
  { group: 'apps', version: 'v1beta2', removedIn: '1.16', replacement: 'apps/v1' },
  { group: 'networking.k8s.io', version: 'v1beta1', kinds: ['Ingress', 'IngressClass'], removedIn: '1.22', replacement: 'networking.k8s.io/v1' },
  { group: 'rbac.authorization.k8s.io', version: 'v1beta1', removedIn: '1.22', replacement: 'rbac.authorization.k8s.io/v1' },
  { group: 'admissionregistration.k8s.io', version: 'v1beta1', kinds: ['MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration'], removedIn: '1.22', replacement: 'admissionregistration.k8s.io/v1' },
  { group: 'apiextensions.k8s.io', version: 'v1beta1', removedIn: '1.22', replacement: 'apiextensions.k8s.io/v1' },
  { group: 'apiregistration.k8s.io', version: 'v1beta1', removedIn: '1.22', replacement: 'apiregistration.k8s.io/v1' },
  { group: 'certificates.k8s.io', version: 'v1beta1', removedIn: '1.22', replacement: 'certificates.k8s.io/v1' },
  { group: 'coordination.k8s.io', version: 'v1beta1', removedIn: '1.22', replacement: 'coordination.k8s.io/v1' },
  { group: 'scheduling.k8s.io', version: 'v1beta1', removedIn: '1.22', replacement: 'scheduling.k8s.io/v1' },
  { group: 'storage.k8s.io', version: 'v1beta1', kinds: ['CSIDriver', 'CSINode', 'StorageClass', 'VolumeAttachment'], removedIn: '1.22', replacement: 'storage.k8s.io/v1' },
  { group: 'batch', version: 'v1beta1', kinds: ['CronJob'], removedIn: '1.25', replacement: 'batch/v1' },
  { group: 'discovery.k8s.io', version: 'v1beta1', removedIn: '1.25', replacement: 'discovery.k8s.io/v1' },
  { group: 'events.k8s.io', version: 'v1beta1', removedIn: '1.25', replacement: 'events.k8s.io/v1' },
  { group: 'autoscaling', version: 'v2beta1', removedIn: '1.25', replacement: 'autoscaling/v2' },
  { group: 'policy', version: 'v1beta1', kinds: ['PodDisruptionBudget'], removedIn: '1.25', replacement: 'policy/v1' },
  { group: 'policy', version: 'v1beta1', kinds: ['PodSecurityPolicy'], removedIn: '1.25', replacement: 'Pod Security Admission (namespace labels); there is no direct replacement' },
  { group: 'node.k8s.io', version: 'v1beta1', removedIn: '1.25', replacement: 'node.k8s.io/v1' },
  { group: 'autoscaling', version: 'v2beta2', removedIn: '1.26', replacement: 'autoscaling/v2' },
  { group: 'flowcontrol.apiserver.k8s.io', version: 'v1beta1', removedIn: '1.26', replacement: 'flowcontrol.apiserver.k8s.io/v1' },
  { group: 'storage.k8s.io', version: 'v1beta1', kinds: ['CSIStorageCapacity'], removedIn: '1.27', replacement: 'storage.k8s.io/v1' },
  { group: 'flowcontrol.apiserver.k8s.io', version: 'v1beta2', removedIn: '1.29', replacement: 'flowcontrol.apiserver.k8s.io/v1' },
  { group: 'flowcontrol.apiserver.k8s.io', version: 'v1beta3', removedIn: '1.32', replacement: 'flowcontrol.apiserver.k8s.io/v1' },
];

export function splitApiVersion(apiVersion: string): { group: string; version: string } {
  const i = apiVersion.lastIndexOf('/');
  return i < 0 ? { group: '', version: apiVersion } : { group: apiVersion.slice(0, i), version: apiVersion.slice(i + 1) };
}

export function findRemoved(apiVersion: string, kind: string): RemovedApi | null {
  const { group, version } = splitApiVersion(apiVersion);
  return REMOVED_APIS.find((r) => r.group === group && r.version === version && (!r.kinds || r.kinds.includes(kind))) ?? null;
}

/** "1.29.3", "v1.29.3+k3s1" or "1.29" → [1, 29]. */
export function parseMinor(version: string | undefined): [number, number] | null {
  const m = /(\d+)\.(\d+)/.exec(version ?? '');
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export function compareMinor(a: string, b: string): number {
  const x = parseMinor(a) ?? [0, 0];
  const y = parseMinor(b) ?? [0, 0];
  return x[0] - y[0] || x[1] - y[1];
}

export interface DeprecatedUse {
  target: { apiVersion: string; kind: string; namespace?: string; name: string };
  declared: string;
  removed: RemovedApi;
  /** Where the old version was found. */
  source: 'last-applied' | 'managed-fields' | 'manifest';
  manager?: string;
}

/**
 * Objects whose last-applied configuration or managed fields still use a removed API version.
 * The server converts stored objects, so the live apiVersion is always current: these traces show
 * which manifests and tools will break once the old version is gone.
 */
export function deprecatedUses(objects: KubeObject[]): DeprecatedUse[] {
  const out: DeprecatedUse[] = [];
  for (const o of objects) {
    if (!o?.metadata || !o.kind) continue;
    const target = { apiVersion: o.apiVersion ?? '', kind: o.kind, namespace: o.metadata.namespace, name: o.metadata.name };
    const seen = new Set<string>();
    const last = o.metadata.annotations?.['kubectl.kubernetes.io/last-applied-configuration'];
    if (last) {
      try {
        const v = JSON.parse(last)?.apiVersion;
        const r = typeof v === 'string' ? findRemoved(v, o.kind) : null;
        if (r) {
          out.push({ target, declared: v, removed: r, source: 'last-applied' });
          seen.add(v);
        }
      } catch {
        // Not JSON: ignore.
      }
    }
    for (const mf of o.metadata.managedFields ?? []) {
      const v = (mf as any)?.apiVersion;
      if (typeof v !== 'string' || seen.has(v)) continue;
      const r = findRemoved(v, o.kind);
      if (r) {
        out.push({ target, declared: v, removed: r, source: 'managed-fields', manager: (mf as any).manager });
        seen.add(v);
      }
    }
  }
  return out;
}

/** Manifests (for example a Helm release's rendered YAML documents) that declare a removed API version. */
export function deprecatedInManifests(docs: Array<{ apiVersion?: string; kind?: string; metadata?: { name?: string; namespace?: string } }>, source = 'manifest'): DeprecatedUse[] {
  const out: DeprecatedUse[] = [];
  for (const d of docs) {
    if (!d?.apiVersion || !d.kind) continue;
    const r = findRemoved(d.apiVersion, d.kind);
    if (r) out.push({ target: { apiVersion: d.apiVersion, kind: d.kind, namespace: d.metadata?.namespace, name: d.metadata?.name ?? '' }, declared: d.apiVersion, removed: r, source: 'manifest', manager: source });
  }
  return out;
}
