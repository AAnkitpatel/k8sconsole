// Collects what the upgrade impact check needs. Helm release payloads are decoded here, in the main process, and
// only the identity of each manifest document (apiVersion, kind, name, namespace) is kept; values never leave.
import { gunzipSync } from 'node:zlib';
import { parseAllDocuments } from 'yaml';
import type { ApiResourceInfo, KubeObject } from '../shared/types';
import { deprecatedUses } from '../shared/deprecations';
import { parseDeprecatedApiMetric, upgradeImpact, type HelmReleaseManifest, type UpgradeReport } from '../shared/upgrade';
import { refFor, safeList, scanInventory } from './kube/inventory';
import { listResources } from './kube/resources';
import { KubeApiError, type KubeRest } from './kube/rest';

const MAX_RELEASE_BYTES = 32 * 1024 * 1024;

/** Decodes one Helm v3 release payload (Secret: base64 of base64; ConfigMap: base64) into its manifest documents. */
export function decodeHelmRelease(payload: string, fromSecret: boolean): HelmReleaseManifest | null {
  try {
    let buf: Buffer = Buffer.from(payload, 'base64');
    if (fromSecret) buf = Buffer.from(buf.toString('utf8'), 'base64');
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf, { maxOutputLength: MAX_RELEASE_BYTES });
    const rel = JSON.parse(buf.toString('utf8'));
    if (!rel || typeof rel.name !== 'string') return null;
    const docs: HelmReleaseManifest['docs'] = [];
    for (const d of parseAllDocuments(String(rel.manifest ?? ''))) {
      const j = d.toJS({ maxAliasCount: 50 }) as any;
      if (j && typeof j === 'object' && typeof j.apiVersion === 'string' && typeof j.kind === 'string') {
        docs.push({ apiVersion: j.apiVersion, kind: j.kind, metadata: { name: typeof j.metadata?.name === 'string' ? j.metadata.name : undefined, namespace: typeof j.metadata?.namespace === 'string' ? j.metadata.namespace : undefined } });
      }
    }
    const chart = rel.chart?.metadata ? `${rel.chart.metadata.name}-${rel.chart.metadata.version}` : undefined;
    return { release: rel.name, namespace: String(rel.namespace ?? ''), revision: typeof rel.version === 'number' ? rel.version : undefined, chart, docs };
  } catch {
    return null;
  }
}

async function helmReleases(rest: KubeRest, discovery: ApiResourceInfo[], namespace: string | undefined, notes: string[]): Promise<HelmReleaseManifest[]> {
  const out: HelmReleaseManifest[] = [];
  for (const kind of ['Secret', 'ConfigMap'] as const) {
    const ref = refFor(discovery, '', kind);
    if (!ref) continue;
    try {
      const { items } = await listResources(rest, { resource: ref, namespace, labelSelector: 'owner=helm,status=deployed' });
      for (const o of items) {
        const payload = (o as any).data?.release;
        if (typeof payload !== 'string') continue;
        const r = decodeHelmRelease(payload, kind === 'Secret');
        if (r) out.push({ ...r, namespace: r.namespace || o.metadata.namespace || '' });
      }
    } catch (err) {
      if (err instanceof KubeApiError && err.code === 403) {
        if (kind === 'Secret') notes.push('Helm releases: reading Secrets is not permitted, so release manifests were not checked');
      } else if (!(err instanceof KubeApiError && err.code === 404)) throw err;
    }
  }
  return out;
}

export async function collectUpgradeImpact(rest: KubeRest, discovery: ApiResourceInfo[], serverVersion: string, target: string, namespace?: string): Promise<UpgradeReport & { notes: string[]; helmReleases: number; nodes: number; crds: number }> {
  const notes: string[] = [];
  const [{ input, notes: invNotes }, helm, nodes, crds, metrics] = await Promise.all([
    scanInventory(rest, discovery, namespace),
    helmReleases(rest, discovery, namespace, notes),
    namespace ? Promise.resolve([] as KubeObject[]) : safeList(rest, refFor(discovery, '', 'Node'), undefined, notes),
    namespace ? Promise.resolve([] as KubeObject[]) : safeList(rest, refFor(discovery, 'apiextensions.k8s.io', 'CustomResourceDefinition'), undefined, notes),
    namespace
      ? Promise.resolve(null)
      : rest.request<string>('GET', '/metrics', { raw: true, timeoutMs: 20000 }).catch(() => {
          notes.push('API server metrics are not readable (needs get on the /metrics URL), so live calls to deprecated APIs were not checked');
          return null;
        }),
  ]);
  notes.push(...invNotes);
  if (namespace) notes.push(`Only namespace ${namespace} was checked; node, CRD and API call checks need the whole cluster`);
  const controlled = (o: KubeObject) => (o.metadata.ownerReferences ?? []).some((r) => r.controller);
  const objects = [...input.workloads.filter((w) => !controlled(w)), ...input.services, ...(input.ingresses ?? []), ...(input.hpas ?? []), ...(input.pdbs ?? []), ...input.roles, ...input.bindings, ...input.networkPolicies];
  const report = upgradeImpact({ serverVersion, target, deprecated: deprecatedUses(objects), helm, nodes, crds, apiCalls: metrics ? parseDeprecatedApiMetric(metrics) : undefined });
  return { ...report, notes: [...new Set(notes)], helmReleases: helm.length, nodes: nodes.length, crds: crds.length };
}
