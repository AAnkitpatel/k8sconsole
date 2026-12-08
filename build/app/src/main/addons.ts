// Lists the custom resources of known add-ons (read-only) and summarises them with shared/addons.
import type { ApiResourceInfo, KubeObject } from '../shared/types';
import { ADDONS, countHealth, emptyAddonContext, imageTag, refSet, summarizeAddonObject, type AddonContext, type AddonId, type AddonItem, type AddonReport, type RefSet } from '../shared/addons';
import { refFor, safeList } from './kube/inventory';
import type { KubeRest } from './kube/rest';

const MAX_PER_KIND = 1000;

/** Lists a kind across all namespaces, falling back to one namespace when that is all the user may read. */
async function listScoped(rest: KubeRest, discovery: ApiResourceInfo[], group: string, kind: string, ns: string | undefined, notes: string[]): Promise<{ items: KubeObject[]; set: RefSet; scope: string | 'all' | null }> {
  const ref = refFor(discovery, group, kind);
  if (!ref) return { items: [], set: refSet(null, null), scope: null };
  const scratch: string[] = [];
  const all = await safeList(rest, ref, undefined, scratch);
  if (!scratch.length) return { items: all, set: refSet(all, 'all'), scope: 'all' };
  if (ns && ref.namespaced) {
    const nsNotes: string[] = [];
    const some = await safeList(rest, ref, ns, nsNotes);
    if (!nsNotes.length) return { items: some, set: refSet(some, ns), scope: ns };
  }
  notes.push(...scratch);
  return { items: [], set: refSet(null, null), scope: null };
}

export function addonInstalled(discovery: ApiResourceInfo[], id: AddonId): boolean {
  const spec = ADDONS.find((a) => a.id === id)!;
  return spec.kinds.some((k) => discovery.some((d) => d.group === k.group && d.kind === k.kind));
}

/** Status of every known add-on: which are installed, and one row per custom resource with health and problems. */
export async function addonInventory(rest: KubeRest, discovery: ApiResourceInfo[], namespace?: string): Promise<{ addons: AddonReport[]; notes: string[] }> {
  const notes: string[] = [];
  const installed = new Set(ADDONS.filter((a) => addonInstalled(discovery, a.id)).map((a) => a.id));
  const reports: AddonReport[] = ADDONS.map((a) => ({
    id: a.id,
    title: a.title,
    description: a.description,
    docs: a.docs,
    installed: installed.has(a.id),
    apis: [...new Set(a.kinds.flatMap((k) => discovery.filter((d) => d.group === k.group && d.kind === k.kind).map((d) => d.apiVersion)))],
    kinds: [],
    items: [],
    counts: countHealth([]),
  }));
  if (!installed.size) return { addons: reports, notes };

  // Objects the add-on resources point at, to report broken references.
  const ctx: AddonContext = emptyAddonContext();
  const need = (...ids: AddonId[]) => ids.some((i) => installed.has(i));
  const [services, deployments, statefulSets] = await Promise.all([
    need('gateway-api', 'argo-rollouts') ? listScoped(rest, discovery, '', 'Service', namespace, notes) : null,
    need('keda', 'argo-rollouts', 'cert-manager') ? listScoped(rest, discovery, 'apps', 'Deployment', namespace, notes) : null,
    need('keda') ? listScoped(rest, discovery, 'apps', 'StatefulSet', namespace, notes) : null,
  ]);
  if (services) ctx.services = services.set;
  if (deployments) ctx.deployments = deployments.set;
  if (statefulSets) ctx.statefulSets = statefulSets.set;

  const objects = new Map<string, KubeObject[]>();
  for (const a of ADDONS) {
    if (!installed.has(a.id)) continue;
    await Promise.all(
      a.kinds.map(async (k) => {
        const ref = refFor(discovery, k.group, k.kind);
        if (!ref) return;
        // Gateways are listed everywhere so routes in one namespace can be checked against Gateways in another.
        const r = k.kind === 'Gateway' || k.kind === 'Issuer' ? await listScoped(rest, discovery, k.group, k.kind, namespace, notes) : { items: await safeList(rest, ref, namespace, notes), set: null, scope: null };
        objects.set(k.kind, r.items);
        if (k.kind === 'Gateway' && r.set) ctx.gateways = r.set;
        if (k.kind === 'Issuer' && r.set) ctx.issuers = r.set;
      }),
    );
  }
  if (objects.has('ClusterIssuer')) ctx.clusterIssuers = refSet(objects.get('ClusterIssuer')!, 'all');

  // Secrets referenced by TriggerAuthentications, checked per namespace (names only; values are dropped on read).
  const authNs = [...new Set((objects.get('TriggerAuthentication') ?? []).map((o) => o.metadata.namespace ?? ''))].filter(Boolean).slice(0, 20);
  if (authNs.length) {
    const secretRef = refFor(discovery, '', 'Secret');
    const lists = await Promise.all(authNs.map(async (n) => {
      const sn: string[] = [];
      const items = await safeList(rest, secretRef, n, sn);
      return sn.length ? null : items;
    }));
    const covered = authNs.filter((_, i) => lists[i] !== null);
    const keys = new Set(lists.flatMap((l) => (l ?? []).map((s) => `${s.metadata.namespace}/${s.metadata.name}`)));
    ctx.secrets = { has: (n, name) => (covered.includes(n) ? keys.has(`${n}/${name}`) : undefined) };
  }

  const gatewayClasses = objects.has('GatewayClass') ? new Set((objects.get('GatewayClass') ?? []).map((g) => g.metadata.name)) : null;
  for (const rep of reports) {
    if (!rep.installed) continue;
    const spec = ADDONS.find((a) => a.id === rep.id)!;
    const items: AddonItem[] = [];
    for (const k of spec.kinds) {
      const objs = objects.get(k.kind);
      if (!objs) continue;
      const inScope = k.kind === 'Gateway' || k.kind === 'Issuer' ? objs.filter((o) => !namespace || o.metadata.namespace === namespace) : objs;
      const rows = inScope.slice(0, MAX_PER_KIND).map((o) => summarizeAddonObject(o, ctx, { gatewayClasses })).filter((x): x is AddonItem => !!x);
      if (inScope.length > MAX_PER_KIND) notes.push(`${k.title}: showing the first ${MAX_PER_KIND} of ${inScope.length}`);
      rep.kinds.push({ kind: k.kind, title: k.title, count: rows.length, columns: k.columns });
      items.push(...rows);
    }
    rep.items = items;
    rep.counts = countHealth(items);
    const ctl = (deployments?.items ?? []).find((d) => spec.controllers.test(d.metadata.name));
    const img = ctl ? String((ctl as any).spec?.template?.spec?.containers?.[0]?.image ?? '') : '';
    if (img) rep.version = imageTag(img);
  }

  const gw = reports.find((r) => r.id === 'gateway-api');
  if (gw?.installed) {
    try {
      const crd = await rest.request('GET', '/apis/apiextensions.k8s.io/v1/customresourcedefinitions/gateways.gateway.networking.k8s.io');
      const a = crd?.metadata?.annotations ?? {};
      const v = a['gateway.networking.k8s.io/bundle-version'];
      if (v) gw.version = `${v}${a['gateway.networking.k8s.io/channel'] ? ` (${a['gateway.networking.k8s.io/channel']})` : ''}`;
    } catch {
      // Reading CRDs is optional.
    }
  }
  return { addons: reports, notes: [...new Set(notes)] };
}
