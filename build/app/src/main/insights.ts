// Main-process services for diagnosis: the Issues queue, certificates, set image, debug containers and object search.
import { randomBytes } from 'node:crypto';
import type { ApiResourceInfo, KubeObject, ResourceRef } from '../shared/types';
import { detectIssues, type Issue } from '../shared/issues';
import type { CertInfo, CertManagerCert } from '../shared/certs';
import type { GitOpsItem } from '../shared/gitops';
import { isValidImageRef } from '../shared/images';
import { isValidName, resourcePath } from '../shared/resources';
import { refFor, safeList } from './kube/inventory';
import { certificateInventory } from './certs';
import { KubeApiError, type KubeRest } from './kube/rest';
import { FIELD_MANAGER } from './kube/resources';

/** Secrets with their data (only this module and certs.ts ever read it; nothing but metadata is returned). */
async function listSecretsWithData(rest: KubeRest, discovery: ApiResourceInfo[], namespace: string | undefined, notes: string[]): Promise<KubeObject[]> {
  const ref = refFor(discovery, '', 'Secret');
  if (!ref) return [];
  try {
    const path = resourcePath(ref, namespace);
    const out: KubeObject[] = [];
    let cont: string | undefined;
    do {
      const page = await rest.get(path, { query: { limit: 500, continue: cont } });
      out.push(...(page.items ?? []));
      cont = page.metadata?.continue || undefined;
    } while (cont && out.length < 20000);
    return out;
  } catch (err) {
    if (err instanceof KubeApiError && (err.code === 403 || err.code === 404)) {
      notes.push(`Secrets: ${err.code === 403 ? 'not permitted, so certificates cannot be read' : 'not available'}`);
      return [];
    }
    throw err;
  }
}

export async function listCertificates(rest: KubeRest, discovery: ApiResourceInfo[], namespace?: string): Promise<{ certificates: CertInfo[]; certManager: CertManagerCert[]; notes: string[] }> {
  const notes: string[] = [];
  const cmRef = discovery.find((d) => d.group === 'cert-manager.io' && d.kind === 'Certificate' && d.verbs.includes('list'));
  const [secrets, ingresses, certManager] = await Promise.all([
    listSecretsWithData(rest, discovery, namespace, notes),
    safeList(rest, refFor(discovery, 'networking.k8s.io', 'Ingress'), namespace, notes),
    cmRef ? safeList(rest, { apiVersion: cmRef.apiVersion, kind: cmRef.kind, plural: cmRef.plural, namespaced: cmRef.namespaced }, namespace, notes) : Promise.resolve([]),
  ]);
  const r = certificateInventory(secrets, ingresses, certManager);
  // Drop the decoded data references as early as possible.
  secrets.length = 0;
  return { ...r, notes };
}

export async function clusterIssues(
  rest: KubeRest,
  discovery: ApiResourceInfo[],
  namespace: string | undefined,
  extras: { gitops?: () => Promise<GitOpsItem[]>; certificates?: () => Promise<CertInfo[]> } = {},
): Promise<{ issues: Issue[]; notes: string[]; checkedAt: number }> {
  const notes: string[] = [];
  const l = (g: string, k: string, ns = namespace) => safeList(rest, refFor(discovery, g, k), ns, notes);
  const soft = async <T,>(fn: (() => Promise<T[]>) | undefined, label: string): Promise<T[]> => {
    if (!fn) return [];
    try {
      return await fn();
    } catch (err) {
      notes.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };
  const [pods, deployments, statefulSets, daemonSets, jobs, services, ingresses, pvcs, nodes, hpas, gitops, certificates] = await Promise.all([
    l('', 'Pod'),
    l('apps', 'Deployment'),
    l('apps', 'StatefulSet'),
    l('apps', 'DaemonSet'),
    l('batch', 'Job'),
    l('', 'Service'),
    l('networking.k8s.io', 'Ingress'),
    l('', 'PersistentVolumeClaim'),
    namespace ? Promise.resolve([] as KubeObject[]) : l('', 'Node', undefined),
    l('autoscaling', 'HorizontalPodAutoscaler'),
    soft(extras.gitops, 'GitOps'),
    soft(extras.certificates, 'Certificates'),
  ]);
  const issues = detectIssues({ pods, deployments, statefulSets, daemonSets, jobs, services, ingresses, pvcs, nodes, hpas, gitops, certificates });
  return { issues, notes, checkedAt: Date.now() };
}

const TEMPLATE_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job', 'CronJob']);

export interface ImageChange {
  container: string;
  image: string;
  init?: boolean;
}

/** Sets container images with a strategic merge patch (the same as `kubectl set image`). */
export async function setImages(rest: KubeRest, ref: ResourceRef, namespace: string, name: string, changes: ImageChange[], dryRun: boolean): Promise<KubeObject> {
  if (!TEMPLATE_KINDS.has(ref.kind) || ref.kind === 'Job') throw new Error(`${ref.kind} images cannot be changed here`);
  if (!isValidName(namespace) || !isValidName(name)) throw new Error('Invalid namespace or name');
  if (!Array.isArray(changes) || !changes.length || changes.length > 50) throw new Error('No image changes');
  const containers: Array<{ name: string; image: string }> = [];
  const initContainers: Array<{ name: string; image: string }> = [];
  for (const c of changes) {
    if (!c || typeof c.container !== 'string' || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(c.container) || c.container.length > 63) throw new Error(`Invalid container name ${String(c?.container)}`);
    if (!isValidImageRef(c.image)) throw new Error(`Invalid image reference ${String(c.image)}`);
    (c.init ? initContainers : containers).push({ name: c.container, image: c.image });
  }
  const podSpec: Record<string, unknown> = {};
  if (containers.length) podSpec.containers = containers;
  if (initContainers.length) podSpec.initContainers = initContainers;
  const body = ref.kind === 'CronJob' ? { spec: { jobTemplate: { spec: { template: { spec: podSpec } } } } } : { spec: { template: { spec: podSpec } } };
  return rest.request('PATCH', resourcePath(ref, namespace, name), { body, contentType: 'application/strategic-merge-patch+json', query: { dryRun: dryRun ? 'All' : undefined, fieldManager: FIELD_MANAGER } });
}

const POD_REF: ResourceRef = { apiVersion: 'v1', kind: 'Pod', plural: 'pods', namespaced: true };

/**
 * Adds an ephemeral debug container to a running pod (like `kubectl debug -it --target`), waits until it runs,
 * and returns its name so a shell can attach to it.
 */
export async function addDebugContainer(rest: KubeRest, namespace: string, pod: string, opts: { image: string; target?: string; timeoutMs?: number; sleep?: (ms: number) => Promise<void> }): Promise<{ container: string }> {
  if (!isValidName(namespace) || !isValidName(pod)) throw new Error('Invalid namespace or pod');
  if (!isValidImageRef(opts.image)) throw new Error('Invalid debug image');
  if (opts.target !== undefined && !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(opts.target)) throw new Error('Invalid target container');
  const name = `debugger-${randomBytes(3).toString('hex')}`;
  const container: Record<string, unknown> = { name, image: opts.image, command: ['sh'], stdin: true, tty: true, terminationMessagePolicy: 'File', imagePullPolicy: 'IfNotPresent' };
  if (opts.target) container.targetContainerName = opts.target;
  try {
    await rest.request('PATCH', resourcePath(POD_REF, namespace, pod, 'ephemeralcontainers'), { body: { spec: { ephemeralContainers: [container] } }, contentType: 'application/strategic-merge-patch+json', query: { fieldManager: FIELD_MANAGER } });
  } catch (err) {
    if (err instanceof KubeApiError && err.code === 404) throw new Error('This cluster does not support ephemeral debug containers (Kubernetes 1.25 or later is needed).');
    throw err;
  }
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
  while (Date.now() < deadline) {
    const p = await rest.get(resourcePath(POD_REF, namespace, pod));
    const st = (p.status?.ephemeralContainerStatuses ?? []).find((s: any) => s.name === name);
    if (st?.state?.running) return { container: name };
    const waiting = st?.state?.waiting?.reason;
    if (waiting && /ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerError/.test(waiting)) throw new Error(`Debug container failed to start: ${waiting}${st.state.waiting.message ? ` (${st.state.waiting.message})` : ''}`);
    if (st?.state?.terminated) throw new Error(`Debug container exited: ${st.state.terminated.reason ?? 'terminated'}`);
    await sleep(1000);
  }
  throw new Error('The debug container did not start in time. Check the pod events.');
}

/** Kinds offered by the command palette's object search. */
const SEARCH_KINDS: Array<[string, string]> = [
  ['', 'Pod'],
  ['apps', 'Deployment'],
  ['apps', 'StatefulSet'],
  ['apps', 'DaemonSet'],
  ['batch', 'CronJob'],
  ['batch', 'Job'],
  ['', 'Service'],
  ['networking.k8s.io', 'Ingress'],
  ['', 'ConfigMap'],
  ['', 'Secret'],
  ['', 'PersistentVolumeClaim'],
  ['', 'Node'],
  ['', 'Namespace'],
];

export interface SearchHit {
  apiVersion: string;
  kind: string;
  namespace?: string;
  name: string;
}

export class ObjectSearch {
  private cache: { key: string; at: number; items: SearchHit[] } | null = null;

  constructor(private readonly rest: () => KubeRest, private readonly discovery: () => ApiResourceInfo[]) {}

  async search(query: string, namespace?: string, limit = 40): Promise<SearchHit[]> {
    const q = String(query ?? '').trim().toLowerCase().slice(0, 100);
    if (!q) return [];
    const key = namespace ?? '';
    if (!this.cache || this.cache.key !== key || Date.now() - this.cache.at > 20_000) {
      const notes: string[] = [];
      const lists = await Promise.all(
        SEARCH_KINDS.map(async ([g, k]) => {
          const ref = refFor(this.discovery(), g, k);
          if (!ref) return [];
          const items = await safeList(this.rest(), ref, ref.namespaced ? namespace : undefined, notes).catch(() => []);
          return items.map((o) => ({ apiVersion: ref.apiVersion, kind: ref.kind, namespace: o.metadata.namespace, name: o.metadata.name }));
        }),
      );
      this.cache = { key, at: Date.now(), items: lists.flat() };
    }
    const score = (h: SearchHit) => (h.name.toLowerCase() === q ? 0 : h.name.toLowerCase().startsWith(q) ? 1 : 2);
    return this.cache.items
      .filter((h) => h.name.toLowerCase().includes(q))
      .sort((a, b) => score(a) - score(b) || a.name.length - b.name.length || a.name.localeCompare(b.name))
      .slice(0, limit);
  }

  clear(): void {
    this.cache = null;
  }
}
