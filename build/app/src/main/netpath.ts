// Reads what a network path check needs: the two pods (or a Service's backends), their namespaces and NetworkPolicies.
import type { ApiResourceInfo, KubeObject } from '../shared/types';
import { isValidName } from '../shared/resources';
import { checkNetworkPath, matchesSelector, serviceTargetPort, type PathResult, type Protocol } from '../shared/netpath';
import { refFor, safeList } from './kube/inventory';
import { getResource } from './kube/resources';
import { KubeApiError, type KubeRest } from './kube/rest';

export interface NetPathRequest {
  srcNamespace: string;
  srcPod: string;
  dstKind: 'Pod' | 'Service';
  dstNamespace: string;
  dstName: string;
  port?: number;
  protocol?: Protocol;
}

export interface NetPathReport {
  source: string;
  destination: string;
  service?: string;
  results: Array<PathResult & { backend: string }>;
  allowed: boolean;
  notes: string[];
}

const CNI_POLICY_KINDS = ['CiliumNetworkPolicy', 'CiliumClusterwideNetworkPolicy', 'GlobalNetworkPolicy', 'AdminNetworkPolicy', 'BaselineAdminNetworkPolicy', 'AuthorizationPolicy'];

export function validateNetPath(r: unknown): NetPathRequest {
  const x = (r ?? {}) as Record<string, unknown>;
  const name = (v: unknown, what: string) => {
    if (typeof v !== 'string' || !isValidName(v)) throw new Error(`Invalid ${what}`);
    return v;
  };
  const port = x.port === undefined || x.port === null || x.port === '' ? undefined : Number(x.port);
  if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) throw new Error('Port must be 1–65535');
  const protocol = x.protocol === undefined ? undefined : String(x.protocol);
  if (protocol !== undefined && !['TCP', 'UDP', 'SCTP'].includes(protocol)) throw new Error('Protocol must be TCP, UDP or SCTP');
  if (x.dstKind !== 'Pod' && x.dstKind !== 'Service') throw new Error('Destination must be a Pod or a Service');
  return { srcNamespace: name(x.srcNamespace, 'source namespace'), srcPod: name(x.srcPod, 'source pod'), dstKind: x.dstKind, dstNamespace: name(x.dstNamespace, 'destination namespace'), dstName: name(x.dstName, 'destination name'), port, protocol: protocol as Protocol | undefined };
}

export async function networkPath(rest: KubeRest, discovery: ApiResourceInfo[], raw: NetPathRequest): Promise<NetPathReport> {
  const req = validateNetPath(raw);
  const notes: string[] = [];
  const podRef = refFor(discovery, '', 'Pod');
  const svcRef = refFor(discovery, '', 'Service');
  const npRef = refFor(discovery, 'networking.k8s.io', 'NetworkPolicy');
  if (!podRef) throw new Error('Pods are not served by this cluster');
  const nsFor = async (name: string): Promise<KubeObject> => {
    const ref = refFor(discovery, '', 'Namespace');
    try {
      if (ref) return await getResource(rest, ref, undefined, name);
    } catch (err) {
      if (!(err instanceof KubeApiError && err.code === 403)) throw err;
      notes.push(`Namespace ${name}: labels not readable; only its name is used for namespace selectors`);
    }
    return { apiVersion: 'v1', kind: 'Namespace', metadata: { name, labels: { 'kubernetes.io/metadata.name': name } } };
  };
  const src = await getResource(rest, podRef, req.srcNamespace, req.srcPod);
  const [srcNs, dstNs] = await Promise.all([nsFor(req.srcNamespace), req.dstNamespace === req.srcNamespace ? Promise.resolve(null) : nsFor(req.dstNamespace)]);
  const dstNamespace = dstNs ?? srcNs;
  const policies = [
    ...(await safeList(rest, npRef, req.srcNamespace, notes)),
    ...(req.dstNamespace !== req.srcNamespace ? await safeList(rest, npRef, req.dstNamespace, notes) : []),
  ];

  let backends: KubeObject[];
  let svc: KubeObject | undefined;
  if (req.dstKind === 'Pod') {
    backends = [await getResource(rest, podRef, req.dstNamespace, req.dstName)];
  } else {
    if (!svcRef) throw new Error('Services are not served by this cluster');
    svc = await getResource(rest, svcRef, req.dstNamespace, req.dstName);
    const sel = svc.spec?.selector as Record<string, string> | undefined;
    if (!sel || !Object.keys(sel).length) throw new Error(`Service ${req.dstName} has no selector (its endpoints are managed by hand), so its pods cannot be determined`);
    const pods = await safeList(rest, podRef, req.dstNamespace, notes);
    backends = pods.filter((p) => matchesSelector({ matchLabels: sel }, p.metadata.labels) && p.status?.phase === 'Running');
    if (!backends.length) notes.push(`Service ${req.dstName} has no running pods behind it`);
    if (backends.length > 20) {
      notes.push(`Checked 20 of ${backends.length} backend pods`);
      backends = backends.slice(0, 20);
    }
  }

  const present = new Set(discovery.map((d) => d.kind));
  const extra = CNI_POLICY_KINDS.filter((k) => present.has(k));
  if (extra.length) notes.push(`This cluster also has ${extra.join(', ')} objects, which this check does not evaluate`);
  notes.push('NetworkPolicies only take effect when the network plugin enforces them');

  const results = backends.map((pod) => {
    const tp = svc ? serviceTargetPort(svc, pod, req.port) : { port: req.port, protocol: req.protocol ?? 'TCP' };
    const r = checkNetworkPath({ src: { pod: src, namespace: srcNs }, dst: { pod, namespace: dstNamespace }, policies, port: tp.port, protocol: req.protocol ?? tp.protocol });
    return { ...r, backend: pod.metadata.name };
  });
  return {
    source: `${req.srcNamespace}/${req.srcPod}`,
    destination: `${req.dstKind} ${req.dstNamespace}/${req.dstName}`,
    service: svc ? svc.metadata.name : undefined,
    results,
    allowed: results.length > 0 && results.every((r) => r.allowed),
    notes,
  };
}
