// Static NetworkPolicy evaluation: may traffic flow from one pod to another pod (or a Service's pods) on a port?
// Follows the Kubernetes NetworkPolicy semantics (networking.k8s.io/v1); it cannot see CNI-specific policy kinds.
import type { KubeObject } from './types';

export type Protocol = 'TCP' | 'UDP' | 'SCTP';

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>;
}

/** Kubernetes label selector semantics; an empty selector matches everything, a missing one nothing. */
export function matchesSelector(sel: LabelSelector | undefined | null, labels: Record<string, string> | undefined): boolean {
  if (!sel) return false;
  const l = labels ?? {};
  for (const [k, v] of Object.entries(sel.matchLabels ?? {})) if (l[k] !== v) return false;
  for (const e of sel.matchExpressions ?? []) {
    const has = Object.prototype.hasOwnProperty.call(l, e.key);
    const vals = e.values ?? [];
    switch (e.operator) {
      case 'In':
        if (!has || !vals.includes(l[e.key])) return false;
        break;
      case 'NotIn':
        if (has && vals.includes(l[e.key])) return false;
        break;
      case 'Exists':
        if (!has) return false;
        break;
      case 'DoesNotExist':
        if (has) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

function ipv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

/** IPv4 CIDR containment (IPv6 blocks never match an IPv4 address and vice versa; IPv6 is compared textually for /128). */
export function cidrContains(cidr: string, ip: string): boolean {
  const [net, bitsS] = cidr.split('/');
  const bits = Number(bitsS ?? 32);
  const a = ipv4(net);
  const b = ipv4(ip);
  if (a === null || b === null) return net === ip && (bitsS === undefined || bitsS === '128');
  if (!(bits >= 0 && bits <= 32)) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

export interface Endpoint {
  pod: KubeObject;
  namespace: KubeObject | { metadata: { name: string; labels?: Record<string, string> } };
}

export interface RuleMatch {
  policy: string;
  rule: number;
  why: string;
}

export interface DirectionResult {
  /** Policies in the pod's namespace that select the pod for this direction. */
  policies: string[];
  isolated: boolean;
  allowed: boolean;
  matches: RuleMatch[];
}

export interface PathResult {
  allowed: boolean;
  egress: DirectionResult;
  ingress: DirectionResult;
  port?: number;
  protocol: Protocol;
  summary: string;
}

const nsLabels = (ns: Endpoint['namespace']) => ({ 'kubernetes.io/metadata.name': ns.metadata.name, ...(ns.metadata.labels ?? {}) });

function policyTypes(p: KubeObject): string[] {
  const t = p.spec?.policyTypes as string[] | undefined;
  if (t?.length) return t;
  return p.spec?.egress ? ['Ingress', 'Egress'] : ['Ingress'];
}

/** Resolves a numeric or named port on the destination pod's containers. */
function resolvePort(port: number | string, pod: KubeObject, protocol: Protocol): number | null {
  if (typeof port === 'number') return port;
  if (/^\d+$/.test(port)) return Number(port);
  for (const c of [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])]) for (const p of c.ports ?? []) if (p.name === port && (p.protocol ?? 'TCP') === protocol) return p.containerPort;
  return null;
}

function portsAllow(ports: any[] | undefined, dst: KubeObject, port: number | undefined, protocol: Protocol): { ok: boolean; text: string } {
  if (!ports?.length) return { ok: true, text: 'all ports' };
  const text = ports.map((p) => `${p.protocol ?? 'TCP'}/${p.port ?? '*'}${p.endPort ? `-${p.endPort}` : ''}`).join(', ');
  if (port === undefined) return { ok: true, text: `only ${text}` };
  for (const p of ports) {
    if ((p.protocol ?? 'TCP') !== protocol) continue;
    if (p.port === undefined || p.port === null) return { ok: true, text };
    const n = resolvePort(p.port, dst, protocol);
    if (n === null) continue;
    if (p.endPort ? port >= n && port <= p.endPort : port === n) return { ok: true, text };
  }
  return { ok: false, text };
}

/** Does a from/to peer list match the other endpoint? The policy's own namespace is the default for podSelector-only peers. */
function peersMatch(peers: any[] | undefined, policyNs: string, other: Endpoint): string | null {
  if (!peers || peers.length === 0) return 'any source or destination';
  const otherNs = other.namespace.metadata.name;
  const ip = other.pod.status?.podIP as string | undefined;
  const ips = ((other.pod.status?.podIPs ?? []) as Array<{ ip: string }>).map((x) => x.ip).concat(ip ? [ip] : []);
  for (const peer of peers) {
    if (peer.ipBlock) {
      const hit = ips.find((a) => cidrContains(peer.ipBlock.cidr, a) && !(peer.ipBlock.except ?? []).some((e: string) => cidrContains(e, a)));
      if (hit) return `ipBlock ${peer.ipBlock.cidr} contains ${hit}`;
      continue;
    }
    const nsOk = peer.namespaceSelector ? matchesSelector(peer.namespaceSelector, nsLabels(other.namespace)) : otherNs === policyNs;
    const podOk = peer.podSelector ? matchesSelector(peer.podSelector, other.pod.metadata.labels) : true;
    if (nsOk && podOk) {
      if (peer.namespaceSelector && peer.podSelector) return `namespace and pod selectors match ${otherNs}/${other.pod.metadata.name}`;
      if (peer.namespaceSelector) return `namespace selector matches ${otherNs}`;
      return `pod selector matches ${other.pod.metadata.name}`;
    }
  }
  return null;
}

function evaluate(direction: 'Ingress' | 'Egress', self: Endpoint, other: Endpoint, dst: KubeObject, policies: KubeObject[], port: number | undefined, protocol: Protocol): DirectionResult {
  const ns = self.namespace.metadata.name;
  const selecting = policies.filter((p) => p.metadata.namespace === ns && policyTypes(p).includes(direction) && matchesSelector(p.spec?.podSelector ?? {}, self.pod.metadata.labels));
  const res: DirectionResult = { policies: selecting.map((p) => p.metadata.name), isolated: selecting.length > 0, allowed: selecting.length === 0, matches: [] };
  for (const p of selecting) {
    const rules: any[] = (direction === 'Ingress' ? p.spec?.ingress : p.spec?.egress) ?? [];
    rules.forEach((r, i) => {
      const peer = peersMatch(direction === 'Ingress' ? r.from : r.to, ns, other);
      if (!peer) return;
      const ports = portsAllow(r.ports, dst, port, protocol);
      if (!ports.ok) return;
      res.matches.push({ policy: p.metadata.name, rule: i, why: `${peer}; ${ports.text}` });
    });
  }
  if (res.matches.length) res.allowed = true;
  return res;
}

export function checkNetworkPath(input: { src: Endpoint; dst: Endpoint; policies: KubeObject[]; port?: number; protocol?: Protocol }): PathResult {
  const protocol = input.protocol ?? 'TCP';
  const egress = evaluate('Egress', input.src, input.dst, input.dst.pod, input.policies, input.port, protocol);
  const ingress = evaluate('Ingress', input.dst, input.src, input.dst.pod, input.policies, input.port, protocol);
  const allowed = egress.allowed && ingress.allowed;
  const what = `${input.src.namespace.metadata.name}/${input.src.pod.metadata.name} → ${input.dst.namespace.metadata.name}/${input.dst.pod.metadata.name}${input.port ? ` on ${protocol}/${input.port}` : ''}`;
  let summary: string;
  if (allowed) summary = `Allowed: ${what}.${!egress.isolated && !ingress.isolated ? ' No NetworkPolicy selects either pod.' : ''}`;
  else if (!egress.allowed && !ingress.allowed) summary = `Blocked in both directions: ${what}. Egress from the source and ingress to the destination are each denied.`;
  else if (!egress.allowed) summary = `Blocked by egress policy on the source: ${what}. ${egress.policies.join(', ')} select${egress.policies.length === 1 ? 's' : ''} the source pod and no egress rule matches.`;
  else summary = `Blocked by ingress policy on the destination: ${what}. ${ingress.policies.join(', ')} select${ingress.policies.length === 1 ? 's' : ''} the destination pod and no ingress rule matches.`;
  return { allowed, egress, ingress, port: input.port, protocol, summary };
}

/** Maps a Service port (number or name) to the target port on a backend pod. */
export function serviceTargetPort(svc: KubeObject, pod: KubeObject, port: number | undefined): { port?: number; protocol: Protocol } {
  const ports: any[] = svc.spec?.ports ?? [];
  const sp = port === undefined ? ports[0] : ports.find((p) => p.port === port) ?? ports.find((p) => p.targetPort === port);
  if (!sp) return { port, protocol: 'TCP' };
  const protocol = (sp.protocol ?? 'TCP') as Protocol;
  const tp = sp.targetPort ?? sp.port;
  const n = resolvePort(tp, pod, protocol);
  return { port: n ?? undefined, protocol };
}
