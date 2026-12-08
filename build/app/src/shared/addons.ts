// Status views for popular cluster add-ons, built from their custom resources: cert-manager, Argo Rollouts, Gateway API and KEDA.
// Pure functions: the main process lists the objects, these turn them into rows with health, columns and cross-checks.

export type AddonId = 'cert-manager' | 'argo-rollouts' | 'gateway-api' | 'keda';
export type AddonHealth = 'ok' | 'progress' | 'warn' | 'error' | 'unknown';

export interface AddonKindSpec {
  group: string;
  kind: string;
  title: string;
  columns: Array<{ key: string; title: string }>;
}

export interface AddonSpec {
  id: AddonId;
  title: string;
  description: string;
  docs: string;
  /** Deployment name fragments of the controller, used to show its version. */
  controllers: RegExp;
  kinds: AddonKindSpec[];
}

export interface AddonRef {
  kind: string;
  apiVersion?: string;
  namespace?: string;
  name: string;
}

export interface AddonItem {
  addon: AddonId;
  kind: string;
  apiVersion: string;
  namespace?: string;
  name: string;
  health: AddonHealth;
  status: string;
  columns: Record<string, string>;
  details: Array<[string, string]>;
  problems: string[];
  related: AddonRef[];
}

export interface AddonReport {
  id: AddonId;
  title: string;
  description: string;
  docs: string;
  installed: boolean;
  /** Served API versions, e.g. cert-manager.io/v1. */
  apis: string[];
  /** Controller image tag or bundle version when it could be found. */
  version?: string;
  kinds: Array<{ kind: string; title: string; count: number; columns: Array<{ key: string; title: string }> }>;
  items: AddonItem[];
  counts: Record<AddonHealth, number>;
}

const ROUTE_COLUMNS = [
  { key: 'parents', title: 'Gateways' },
  { key: 'hostnames', title: 'Hostnames' },
  { key: 'backends', title: 'Backends' },
];

export const ADDONS: AddonSpec[] = [
  {
    id: 'cert-manager',
    title: 'cert-manager',
    description: 'Certificates, issuers and ACME orders',
    docs: 'https://cert-manager.io/docs/',
    controllers: /^cert-manager$|cert-manager-controller/,
    kinds: [
      { group: 'cert-manager.io', kind: 'Certificate', title: 'Certificates', columns: [{ key: 'issuer', title: 'Issuer' }, { key: 'secret', title: 'Secret' }, { key: 'dnsNames', title: 'DNS names' }, { key: 'expires', title: 'Expires' }, { key: 'renews', title: 'Renews' }] },
      { group: 'cert-manager.io', kind: 'Issuer', title: 'Issuers', columns: [{ key: 'type', title: 'Type' }, { key: 'server', title: 'Server' }] },
      { group: 'cert-manager.io', kind: 'ClusterIssuer', title: 'Cluster issuers', columns: [{ key: 'type', title: 'Type' }, { key: 'server', title: 'Server' }] },
      { group: 'cert-manager.io', kind: 'CertificateRequest', title: 'Certificate requests', columns: [{ key: 'issuer', title: 'Issuer' }, { key: 'approved', title: 'Approved' }, { key: 'age', title: 'Created' }] },
      { group: 'acme.cert-manager.io', kind: 'Order', title: 'ACME orders', columns: [{ key: 'state', title: 'State' }, { key: 'dnsNames', title: 'DNS names' }] },
      { group: 'acme.cert-manager.io', kind: 'Challenge', title: 'ACME challenges', columns: [{ key: 'type', title: 'Type' }, { key: 'dnsName', title: 'DNS name' }, { key: 'state', title: 'State' }] },
    ],
  },
  {
    id: 'argo-rollouts',
    title: 'Argo Rollouts',
    description: 'Canary and blue-green rollouts and their analysis runs',
    docs: 'https://argo-rollouts.readthedocs.io/',
    controllers: /argo-rollouts/,
    kinds: [
      { group: 'argoproj.io', kind: 'Rollout', title: 'Rollouts', columns: [{ key: 'strategy', title: 'Strategy' }, { key: 'step', title: 'Step' }, { key: 'weight', title: 'Canary weight' }, { key: 'replicas', title: 'Ready / desired' }, { key: 'images', title: 'Images' }] },
      { group: 'argoproj.io', kind: 'AnalysisRun', title: 'Analysis runs', columns: [{ key: 'rollout', title: 'Rollout' }, { key: 'metrics', title: 'Metrics' }, { key: 'age', title: 'Created' }] },
    ],
  },
  {
    id: 'gateway-api',
    title: 'Gateway API',
    description: 'Gateway classes, gateways and the routes attached to them',
    docs: 'https://gateway-api.sigs.k8s.io/',
    controllers: /$^/,
    kinds: [
      { group: 'gateway.networking.k8s.io', kind: 'GatewayClass', title: 'Gateway classes', columns: [{ key: 'controller', title: 'Controller' }] },
      { group: 'gateway.networking.k8s.io', kind: 'Gateway', title: 'Gateways', columns: [{ key: 'class', title: 'Class' }, { key: 'listeners', title: 'Listeners' }, { key: 'addresses', title: 'Addresses' }, { key: 'routes', title: 'Attached routes' }] },
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', title: 'HTTP routes', columns: ROUTE_COLUMNS },
      { group: 'gateway.networking.k8s.io', kind: 'GRPCRoute', title: 'gRPC routes', columns: ROUTE_COLUMNS },
      { group: 'gateway.networking.k8s.io', kind: 'TLSRoute', title: 'TLS routes', columns: ROUTE_COLUMNS },
      { group: 'gateway.networking.k8s.io', kind: 'TCPRoute', title: 'TCP routes', columns: ROUTE_COLUMNS },
      { group: 'gateway.networking.k8s.io', kind: 'UDPRoute', title: 'UDP routes', columns: ROUTE_COLUMNS },
    ],
  },
  {
    id: 'keda',
    title: 'KEDA',
    description: 'Event-driven autoscaling: scaled objects, scaled jobs and trigger authentication',
    docs: 'https://keda.sh/docs/',
    controllers: /keda-operator$|^keda$/,
    kinds: [
      { group: 'keda.sh', kind: 'ScaledObject', title: 'Scaled objects', columns: [{ key: 'target', title: 'Target' }, { key: 'replicas', title: 'Min / max' }, { key: 'triggers', title: 'Triggers' }, { key: 'active', title: 'Active' }] },
      { group: 'keda.sh', kind: 'ScaledJob', title: 'Scaled jobs', columns: [{ key: 'triggers', title: 'Triggers' }, { key: 'max', title: 'Max jobs' }, { key: 'strategy', title: 'Strategy' }] },
      { group: 'keda.sh', kind: 'TriggerAuthentication', title: 'Trigger authentication', columns: [{ key: 'sources', title: 'Credential sources' }] },
      { group: 'keda.sh', kind: 'ClusterTriggerAuthentication', title: 'Cluster trigger authentication', columns: [{ key: 'sources', title: 'Credential sources' }] },
    ],
  },
];

/** Existence check against a listed set of objects. `undefined` means the set does not cover that namespace. */
export interface RefSet {
  has(namespace: string, name: string): boolean | undefined;
}

export function refSet(objects: Array<{ metadata: { namespace?: string; name: string } }> | null, scope: string | 'all' | null): RefSet {
  const keys = new Set((objects ?? []).map((o) => `${o.metadata.namespace ?? ''}/${o.metadata.name}`));
  return {
    has: (ns, name) => (objects === null || scope === null ? undefined : scope === 'all' || scope === ns ? keys.has(`${ns}/${name}`) : undefined),
  };
}

export interface AddonContext {
  now: number;
  services: RefSet;
  deployments: RefSet;
  statefulSets: RefSet;
  gateways: RefSet;
  secrets: RefSet;
  issuers: RefSet;
  clusterIssuers: RefSet;
}

const EMPTY: RefSet = { has: () => undefined };
export const emptyAddonContext = (now = Date.now()): AddonContext => ({ now, services: EMPTY, deployments: EMPTY, statefulSets: EMPTY, gateways: EMPTY, secrets: EMPTY, issuers: EMPTY, clusterIssuers: EMPTY });

interface Cond {
  type: string;
  status: string;
  reason?: string;
  message?: string;
}

export function condition(conditions: unknown, type: string): Cond | undefined {
  return Array.isArray(conditions) ? (conditions as Cond[]).find((c) => c && c.type === type) : undefined;
}

const condText = (c?: Cond) => (c ? [c.reason, c.message].filter(Boolean).join(': ') : '');
const list = (a: unknown): any[] => (Array.isArray(a) ? a : []);
const short = (a: string[], n = 3) => (a.length > n ? `${a.slice(0, n).join(', ')} +${a.length - n}` : a.join(', '));
const date = (iso?: string) => (iso ? iso.slice(0, 10) : '');

export function daysLeft(iso: string | undefined, now: number): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor((t - now) / 86_400_000) : undefined;
}

function base(addon: AddonId, o: any, health: AddonHealth, status: string): AddonItem {
  return { addon, kind: o.kind, apiVersion: o.apiVersion, namespace: o.metadata?.namespace, name: o.metadata?.name ?? '', health, status, columns: {}, details: [], problems: [], related: [] };
}

/** Health from a Ready-style condition: True ok, False error, missing unknown. */
function readyHealth(c?: Cond): AddonHealth {
  return !c ? 'unknown' : c.status === 'True' ? 'ok' : c.status === 'False' ? 'error' : 'progress';
}

const missing = (has: boolean | undefined) => has === false;

// ---------- cert-manager ----------

function certificate(o: any, ctx: AddonContext): AddonItem {
  const ready = condition(o.status?.conditions, 'Ready');
  const issuing = condition(o.status?.conditions, 'Issuing');
  const left = daysLeft(o.status?.notAfter, ctx.now);
  let health = readyHealth(ready);
  let status = ready ? (ready.status === 'True' ? 'Ready' : 'Not ready') : 'Pending';
  if (issuing?.status === 'True') {
    health = health === 'error' ? 'error' : 'progress';
    status = 'Issuing';
  }
  const it = base('cert-manager', o, health, status);
  const ns = o.metadata?.namespace ?? '';
  const ref = o.spec?.issuerRef ?? {};
  const issuerKind = ref.kind ?? 'Issuer';
  it.columns = {
    issuer: ref.name ? `${issuerKind}/${ref.name}` : '',
    secret: o.spec?.secretName ?? '',
    dnsNames: short(list(o.spec?.dnsNames).map(String)),
    expires: left === undefined ? '' : left < 0 ? `expired ${-left}d ago` : `${left}d`,
    renews: date(o.status?.renewalTime),
  };
  it.details = [
    ['Common name', o.spec?.commonName ?? ''],
    ['DNS names', list(o.spec?.dnsNames).join(', ')],
    ['Not after', o.status?.notAfter ?? ''],
    ['Renewal time', o.status?.renewalTime ?? ''],
    ['Revision', String(o.status?.revision ?? '')],
    ['Ready', condText(ready)],
  ].filter(([, v]) => v) as Array<[string, string]>;
  if (ready?.status === 'False') it.problems.push(`Not ready: ${condText(ready) || 'no reason given'}`);
  if (issuing?.status === 'False' && issuing.reason === 'Failed') it.problems.push(`Issuance failed: ${issuing.message ?? ''}`.trim());
  if (left !== undefined && left < 0) {
    it.health = 'error';
    it.problems.push(`The certificate expired ${-left} day(s) ago.`);
  } else if (left !== undefined && left < 7 && it.health === 'ok') {
    it.health = 'warn';
    it.problems.push(`The certificate expires in ${left} day(s) and has not been renewed.`);
  }
  if (ref.name) {
    const exists = issuerKind === 'ClusterIssuer' ? ctx.clusterIssuers.has('', ref.name) : issuerKind === 'Issuer' ? ctx.issuers.has(ns, ref.name) : undefined;
    if (missing(exists)) {
      it.problems.push(`${issuerKind} ${ref.name} does not exist.`);
      if (it.health !== 'error' || !ready) it.status = 'Issuer missing';
      it.health = 'error';
    }
    if (issuerKind === 'Issuer' || issuerKind === 'ClusterIssuer') it.related.push({ kind: issuerKind, apiVersion: 'cert-manager.io/v1', namespace: issuerKind === 'Issuer' ? ns : undefined, name: ref.name });
  }
  if (o.spec?.secretName) it.related.push({ kind: 'Secret', apiVersion: 'v1', namespace: ns, name: o.spec.secretName });
  return it;
}

export function issuerType(spec: any): string {
  for (const t of ['acme', 'ca', 'selfSigned', 'vault', 'venafi']) if (spec && spec[t] !== undefined) return t;
  return Object.keys(spec ?? {})[0] ?? 'unknown';
}

function issuer(o: any): AddonItem {
  const ready = condition(o.status?.conditions, 'Ready');
  const it = base('cert-manager', o, readyHealth(ready), ready ? (ready.status === 'True' ? 'Ready' : 'Not ready') : 'Pending');
  const type = issuerType(o.spec);
  const server: string = o.spec?.acme?.server ?? o.spec?.vault?.server ?? '';
  it.columns = { type, server };
  it.details = [
    ['Type', type],
    ['Server', server],
    ['ACME account', o.spec?.acme?.email ? '(email set)' : ''],
    ['Solvers', list(o.spec?.acme?.solvers).map((s) => (s.http01 ? 'http-01' : s.dns01 ? `dns-01 (${Object.keys(s.dns01)[0] ?? ''})` : '?')).join(', ')],
    ['CA secret', o.spec?.ca?.secretName ?? ''],
    ['Ready', condText(ready)],
  ].filter(([, v]) => v) as Array<[string, string]>;
  if (ready?.status === 'False') it.problems.push(`Not ready: ${condText(ready) || 'no reason given'}`);
  if (/acme-staging/.test(server)) {
    it.problems.push('Uses the Let’s Encrypt staging server: browsers do not trust its certificates.');
    if (it.health === 'ok') it.health = 'warn';
  }
  return it;
}

function certificateRequest(o: any, ctx: AddonContext): AddonItem {
  const ready = condition(o.status?.conditions, 'Ready');
  const approved = condition(o.status?.conditions, 'Approved');
  const denied = condition(o.status?.conditions, 'Denied');
  let health: AddonHealth = readyHealth(ready);
  let status = ready?.status === 'True' ? 'Issued' : ready?.reason ?? 'Pending';
  if (ready?.status === 'False' && ready.reason === 'Pending') {
    health = 'progress';
    status = 'Pending';
  }
  if (denied?.status === 'True') {
    health = 'error';
    status = 'Denied';
  }
  const it = base('cert-manager', o, health, status);
  const ref = o.spec?.issuerRef ?? {};
  it.columns = { issuer: ref.name ? `${ref.kind ?? 'Issuer'}/${ref.name}` : '', approved: denied?.status === 'True' ? 'denied' : approved?.status === 'True' ? 'yes' : 'not yet', age: date(o.metadata?.creationTimestamp) };
  it.details = [['Ready', condText(ready)], ['Approved', condText(approved)], ['Denied', condText(denied)]].filter(([, v]) => v) as Array<[string, string]>;
  if (health === 'error') it.problems.push(denied?.status === 'True' ? `Denied: ${condText(denied)}` : `Failed: ${condText(ready) || 'no reason given'}`);
  const age = o.metadata?.creationTimestamp ? (ctx.now - Date.parse(o.metadata.creationTimestamp)) / 60_000 : 0;
  if (health === 'progress' && age > 30) {
    it.health = 'warn';
    it.problems.push(`Pending for ${Math.round(age)} minutes${approved?.status === 'True' ? '' : ' and not approved'}.`);
  }
  const owner = list(o.metadata?.ownerReferences).find((r) => r.kind === 'Certificate');
  if (owner) it.related.push({ kind: 'Certificate', apiVersion: 'cert-manager.io/v1', namespace: o.metadata?.namespace, name: owner.name });
  return it;
}

function acmeState(o: any, kind: 'Order' | 'Challenge', ctx: AddonContext): AddonItem {
  const state: string = o.status?.state ?? 'pending';
  const health: AddonHealth = state === 'valid' ? 'ok' : state === 'invalid' || state === 'errored' || state === 'expired' ? 'error' : 'progress';
  const it = base('cert-manager', o, health, state);
  if (kind === 'Order') {
    it.columns = { state, dnsNames: short(list(o.spec?.dnsNames).map(String)) };
    it.details = [['Reason', o.status?.reason ?? ''], ['URL', o.status?.url ?? ''], ['Failure time', o.status?.failureTime ?? '']].filter(([, v]) => v) as Array<[string, string]>;
  } else {
    it.columns = { type: o.spec?.type ?? '', dnsName: o.spec?.dnsName ?? '', state };
    it.details = [['Reason', o.status?.reason ?? ''], ['Presented', String(o.status?.presented ?? '')], ['Processing', String(o.status?.processing ?? '')]].filter(([, v]) => v) as Array<[string, string]>;
  }
  if (health === 'error') it.problems.push(`${kind} ${state}${o.status?.reason ? `: ${o.status.reason}` : ''}`);
  const age = o.metadata?.creationTimestamp ? (ctx.now - Date.parse(o.metadata.creationTimestamp)) / 60_000 : 0;
  if (health === 'progress' && age > 30) {
    it.health = 'warn';
    it.problems.push(`${kind} has been ${state} for ${Math.round(age)} minutes${o.status?.reason ? `: ${o.status.reason}` : ''}`);
  }
  return it;
}

// ---------- Argo Rollouts ----------

export function rolloutPhase(o: any): { phase: string; health: AddonHealth; message: string } {
  const st = o.status ?? {};
  const message: string = st.message ?? '';
  if (st.abort) return { phase: 'Degraded', health: 'error', message: message || 'The rollout was aborted' };
  const phase: string = st.phase ?? (o.spec?.paused || list(st.pauseConditions).length ? 'Paused' : st.updatedReplicas !== undefined && st.updatedReplicas === st.replicas && st.availableReplicas === st.replicas ? 'Healthy' : 'Progressing');
  const health: AddonHealth = phase === 'Healthy' ? 'ok' : phase === 'Degraded' ? 'error' : phase === 'Paused' || phase === 'Progressing' ? 'progress' : 'unknown';
  return { phase, health, message };
}

/** Canary weight in percent at the current step (the last setWeight before it), or the live weight from status. */
export function canaryWeight(o: any): number | undefined {
  const live = o.status?.canary?.weights?.canary?.weight;
  if (typeof live === 'number') return live;
  const steps = list(o.spec?.strategy?.canary?.steps);
  if (!steps.length) return undefined;
  const idx = typeof o.status?.currentStepIndex === 'number' ? o.status.currentStepIndex : steps.length;
  let w: number | undefined;
  for (let i = 0; i < Math.min(idx, steps.length); i++) if (typeof steps[i]?.setWeight === 'number') w = steps[i].setWeight;
  return idx >= steps.length ? 100 : w ?? 0;
}

function rollout(o: any, ctx: AddonContext): AddonItem {
  const p = rolloutPhase(o);
  const it = base('argo-rollouts', o, p.health, p.phase);
  const ns = o.metadata?.namespace ?? '';
  const canary = o.spec?.strategy?.canary;
  const bg = o.spec?.strategy?.blueGreen;
  const steps = list(canary?.steps);
  const idx = o.status?.currentStepIndex;
  const st = o.status ?? {};
  const desired = o.spec?.replicas ?? 1;
  const images = list(o.spec?.template?.spec?.containers).map((c) => String(c.image ?? ''));
  const weight = canary ? canaryWeight(o) : undefined;
  it.columns = {
    strategy: canary ? 'canary' : bg ? 'blue-green' : '',
    step: canary && steps.length ? `${Math.min(typeof idx === 'number' ? idx : steps.length, steps.length)}/${steps.length}` : '',
    weight: weight === undefined ? '' : `${weight}%`,
    replicas: `${st.readyReplicas ?? 0} / ${desired}`,
    images: short(images, 2) || (o.spec?.workloadRef ? `${o.spec.workloadRef.kind}/${o.spec.workloadRef.name}` : ''),
  };
  const pause = list(st.pauseConditions).map((c) => c.reason).filter(Boolean);
  it.details = [
    ['Message', p.message],
    ['Paused because', pause.join(', ')],
    ['Replicas', `${st.replicas ?? 0} total, ${st.updatedReplicas ?? 0} updated, ${st.readyReplicas ?? 0} ready, ${st.availableReplicas ?? 0} available`],
    ['Stable ReplicaSet', st.stableRS ? `${o.metadata?.name}-${st.stableRS}` : ''],
    ['Current pod hash', st.currentPodHash ?? ''],
    ['Steps', steps.map((s, i) => `${i === idx ? '▶ ' : ''}${s.setWeight !== undefined ? `setWeight ${s.setWeight}` : s.pause ? `pause${s.pause.duration ? ` ${s.pause.duration}` : ''}` : s.analysis ? 'analysis' : s.experiment ? 'experiment' : Object.keys(s)[0] ?? '?'}`).join(' → ')],
  ].filter(([, v]) => v) as Array<[string, string]>;
  if (p.health === 'error') it.problems.push(p.message || 'The rollout is degraded.');
  if (p.phase === 'Paused' && pause.includes('CanaryPauseStep') && !steps[idx]?.pause?.duration) it.problems.push('Waiting for a manual promotion (pause step without a duration).');
  const svcs: Array<[string, string | undefined]> = canary
    ? [['canary', canary.canaryService], ['stable', canary.stableService]]
    : bg
      ? [['active', bg.activeService], ['preview', bg.previewService]]
      : [];
  for (const [role, name] of svcs) {
    if (!name) continue;
    it.related.push({ kind: 'Service', apiVersion: 'v1', namespace: ns, name });
    if (missing(ctx.services.has(ns, name))) {
      it.problems.push(`The ${role} Service ${name} does not exist.`);
      it.health = 'error';
    }
  }
  const wr = o.spec?.workloadRef;
  if (wr?.name) {
    it.related.push({ kind: wr.kind ?? 'Deployment', namespace: ns, name: wr.name });
    if ((wr.kind ?? 'Deployment') === 'Deployment' && missing(ctx.deployments.has(ns, wr.name))) {
      it.problems.push(`The referenced Deployment ${wr.name} does not exist.`);
      it.health = 'error';
    }
  }
  return it;
}

function analysisRun(o: any): AddonItem {
  const phase: string = o.status?.phase ?? 'Pending';
  const health: AddonHealth = phase === 'Successful' ? 'ok' : phase === 'Failed' || phase === 'Error' ? 'error' : phase === 'Inconclusive' ? 'warn' : 'progress';
  const it = base('argo-rollouts', o, health, phase);
  const owner = list(o.metadata?.ownerReferences).find((r) => r.kind === 'Rollout');
  const metrics = list(o.status?.metricResults);
  it.columns = { rollout: owner?.name ?? o.metadata?.labels?.['rollouts-pod-template-hash'] ?? '', metrics: short(metrics.map((m) => `${m.name}: ${m.phase}`), 3), age: date(o.metadata?.creationTimestamp) };
  it.details = [['Message', o.status?.message ?? ''], ...metrics.map((m): [string, string] => [m.name, `${m.phase} · ${m.successful ?? 0} ok, ${m.failed ?? 0} failed, ${m.inconclusive ?? 0} inconclusive, ${m.error ?? 0} errors${m.message ? ` · ${m.message}` : ''}`])].filter(([, v]) => v) as Array<[string, string]>;
  if (health === 'error') it.problems.push(o.status?.message || `Analysis ${phase.toLowerCase()}: ${metrics.filter((m) => m.phase === 'Failed' || m.phase === 'Error').map((m) => m.name).join(', ')}`);
  if (owner) it.related.push({ kind: 'Rollout', apiVersion: 'argoproj.io/v1alpha1', namespace: o.metadata?.namespace, name: owner.name });
  return it;
}

// ---------- Gateway API ----------

function gatewayClass(o: any): AddonItem {
  const acc = condition(o.status?.conditions, 'Accepted');
  const it = base('gateway-api', o, readyHealth(acc), acc ? (acc.status === 'True' ? 'Accepted' : 'Not accepted') : 'Waiting for controller');
  it.columns = { controller: o.spec?.controllerName ?? '' };
  it.details = [['Controller', o.spec?.controllerName ?? ''], ['Description', o.spec?.description ?? ''], ['Accepted', condText(acc)]].filter(([, v]) => v) as Array<[string, string]>;
  if (acc?.status === 'False') it.problems.push(`Not accepted: ${condText(acc)}`);
  if (!acc) {
    it.health = 'warn';
    it.problems.push(`No controller has accepted this class. Is ${o.spec?.controllerName ?? 'its controller'} installed?`);
  }
  return it;
}

function gateway(o: any, classes: Set<string> | null): AddonItem {
  const prog = condition(o.status?.conditions, 'Programmed');
  const acc = condition(o.status?.conditions, 'Accepted');
  let health = readyHealth(prog ?? acc);
  const it = base('gateway-api', o, health, prog?.status === 'True' ? 'Programmed' : acc?.status === 'False' ? 'Not accepted' : prog ? 'Not programmed' : 'Pending');
  const listeners = list(o.spec?.listeners);
  const lstatus = new Map(list(o.status?.listeners).map((l) => [l.name, l]));
  const attached = list(o.status?.listeners).reduce((n, l) => n + (Number(l.attachedRoutes) || 0), 0);
  it.columns = {
    class: o.spec?.gatewayClassName ?? '',
    listeners: short(listeners.map((l) => `${l.name} ${l.protocol}/${l.port}${l.hostname ? ` ${l.hostname}` : ''}`), 2),
    addresses: short(list(o.status?.addresses).map((a) => String(a.value)), 2),
    routes: String(attached),
  };
  it.details = [
    ['Accepted', condText(acc)],
    ['Programmed', condText(prog)],
    ...listeners.map((l): [string, string] => {
      const s = lstatus.get(l.name);
      const bad = list(s?.conditions).filter((c) => (c.type === 'Conflicted' ? c.status === 'True' : c.status === 'False') && ['Accepted', 'Programmed', 'ResolvedRefs', 'Conflicted'].includes(c.type));
      return [`Listener ${l.name}`, `${l.protocol}/${l.port}${l.hostname ? ` · ${l.hostname}` : ''} · ${s?.attachedRoutes ?? 0} route(s)${bad.length ? ` · ${bad.map((c) => `${c.type}=${c.status} (${c.reason})`).join(', ')}` : ''}`];
    }),
  ].filter(([, v]) => v) as Array<[string, string]>;
  if (acc?.status === 'False') it.problems.push(`Not accepted: ${condText(acc)}`);
  else if (prog?.status === 'False') it.problems.push(`Not programmed: ${condText(prog)}`);
  for (const l of listeners) {
    const s = lstatus.get(l.name);
    for (const c of list(s?.conditions)) {
      if (c.type === 'ResolvedRefs' && c.status === 'False') it.problems.push(`Listener ${l.name}: references not resolved (${condText(c)})`);
      if (c.type === 'Conflicted' && c.status === 'True') it.problems.push(`Listener ${l.name} conflicts with another listener (${condText(c)})`);
    }
  }
  if (it.problems.length && health === 'ok') health = 'warn';
  it.health = health;
  const cls = o.spec?.gatewayClassName;
  if (cls) {
    it.related.push({ kind: 'GatewayClass', apiVersion: 'gateway.networking.k8s.io/v1', name: cls });
    if (classes && !classes.has(cls)) {
      it.problems.push(`GatewayClass ${cls} does not exist.`);
      it.health = 'error';
    }
  }
  return it;
}

function route(o: any, ctx: AddonContext): AddonItem {
  const ns = o.metadata?.namespace ?? '';
  const parents = list(o.spec?.parentRefs);
  const statuses = list(o.status?.parents);
  const it = base('gateway-api', o, 'ok', 'Accepted');
  const parentName = (p: any) => `${p.namespace ?? ns}/${p.name}${p.sectionName ? `:${p.sectionName}` : ''}`;
  const backends: Array<{ ns: string; name: string; port?: number; kind: string; group: string; weight?: number }> = [];
  for (const r of list(o.spec?.rules)) for (const b of list(r.backendRefs)) backends.push({ ns: b.namespace ?? ns, name: b.name, port: b.port, kind: b.kind ?? 'Service', group: b.group ?? '', weight: b.weight });
  it.columns = {
    parents: short(parents.map(parentName), 2),
    hostnames: short(list(o.spec?.hostnames).map(String), 2) || '*',
    backends: short([...new Set(backends.map((b) => `${b.ns === ns ? '' : `${b.ns}/`}${b.name}${b.port ? `:${b.port}` : ''}`))], 3),
  };
  it.details = [
    ['Hostnames', list(o.spec?.hostnames).join(', ') || 'any'],
    ['Rules', String(list(o.spec?.rules).length)],
    ...statuses.map((s): [string, string] => [`Parent ${parentName(s.parentRef ?? {})}`, list(s.conditions).map((c) => `${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ''}`).join(', ')]),
  ];
  let worst: AddonHealth = 'ok';
  const bump = (h: AddonHealth) => {
    const rank: Record<AddonHealth, number> = { ok: 0, unknown: 1, progress: 2, warn: 3, error: 4 };
    if (rank[h] > rank[worst]) worst = h;
  };
  for (const p of parents) {
    const pns = p.namespace ?? ns;
    if ((p.kind ?? 'Gateway') === 'Gateway' && (p.group ?? 'gateway.networking.k8s.io') === 'gateway.networking.k8s.io') {
      it.related.push({ kind: 'Gateway', apiVersion: 'gateway.networking.k8s.io/v1', namespace: pns, name: p.name });
      if (missing(ctx.gateways.has(pns, p.name))) {
        it.problems.push(`Gateway ${pns}/${p.name} does not exist.`);
        bump('error');
        continue;
      }
    }
    const s = statuses.find((x) => x.parentRef?.name === p.name && (x.parentRef?.namespace ?? ns) === pns && (x.parentRef?.sectionName ?? '') === (p.sectionName ?? ''));
    const acc = condition(s?.conditions, 'Accepted');
    const refs = condition(s?.conditions, 'ResolvedRefs');
    if (!s || !acc) {
      it.problems.push(`${parentName(p)} has not accepted the route yet.`);
      bump('warn');
    } else if (acc.status === 'False') {
      it.problems.push(`Not accepted by ${parentName(p)}: ${condText(acc)}`);
      bump('error');
    }
    if (refs?.status === 'False') {
      it.problems.push(`Backends not resolved for ${parentName(p)}: ${condText(refs)}`);
      bump('error');
    }
  }
  if (!parents.length) {
    it.problems.push('The route has no parentRefs, so no Gateway serves it.');
    bump('warn');
  }
  for (const b of backends) {
    if (b.kind !== 'Service' || b.group !== '') continue;
    if (!it.related.some((r) => r.kind === 'Service' && r.namespace === b.ns && r.name === b.name)) it.related.push({ kind: 'Service', apiVersion: 'v1', namespace: b.ns, name: b.name });
    if (missing(ctx.services.has(b.ns, b.name)) && !it.problems.some((p) => p.includes(`Service ${b.ns}/${b.name}`))) {
      it.problems.push(`Backend Service ${b.ns}/${b.name} does not exist.`);
      bump('error');
    }
  }
  it.health = worst;
  it.status = worst === 'ok' ? 'Accepted' : worst === 'error' ? 'Broken' : 'Pending';
  return it;
}

// ---------- KEDA ----------

function scaledObject(o: any, ctx: AddonContext): AddonItem {
  const ns = o.metadata?.namespace ?? '';
  const ready = condition(o.status?.conditions, 'Ready');
  const active = condition(o.status?.conditions, 'Active');
  const fallback = condition(o.status?.conditions, 'Fallback');
  const paused = condition(o.status?.conditions, 'Paused');
  const ann = o.metadata?.annotations ?? {};
  const isPaused = paused?.status === 'True' || ann['autoscaling.keda.sh/paused'] === 'true' || ann['autoscaling.keda.sh/paused-replicas'] !== undefined;
  let health = readyHealth(ready);
  let status = ready?.status === 'True' ? (active?.status === 'True' ? 'Active' : 'Idle') : ready?.status === 'False' ? 'Not ready' : 'Pending';
  if (isPaused) {
    health = health === 'error' ? 'error' : 'warn';
    status = 'Paused';
  }
  const it = base('keda', o, health, status);
  const t = o.spec?.scaleTargetRef ?? {};
  const tkind: string = t.kind ?? 'Deployment';
  const triggers = list(o.spec?.triggers);
  it.columns = {
    target: t.name ? `${tkind}/${t.name}` : '',
    replicas: `${o.spec?.minReplicaCount ?? 0} / ${o.spec?.maxReplicaCount ?? 100}`,
    triggers: short(triggers.map((x) => String(x.type ?? '?'))),
    active: active?.status === 'True' ? 'yes' : active?.status === 'False' ? 'no' : '',
  };
  it.details = [
    ['HPA', o.status?.hpaName ?? ''],
    ['Polling interval', `${o.spec?.pollingInterval ?? 30}s`],
    ['Cooldown', `${o.spec?.cooldownPeriod ?? 300}s`],
    ['Paused replicas', ann['autoscaling.keda.sh/paused-replicas'] ?? ''],
    ['Fallback', o.spec?.fallback ? `${o.spec.fallback.replicas} replicas after ${o.spec.fallback.failureThreshold} failures` : ''],
    ...triggers.map((x, i): [string, string] => [`Trigger ${i + 1}`, `${x.type}${x.name ? ` (${x.name})` : ''}${x.authenticationRef?.name ? ` · auth ${x.authenticationRef.kind ?? 'TriggerAuthentication'}/${x.authenticationRef.name}` : ''}`]),
    ['Ready', condText(ready)],
    ['Active', condText(active)],
  ].filter(([, v]) => v) as Array<[string, string]>;
  if (ready?.status === 'False') it.problems.push(`Not ready: ${condText(ready) || 'no reason given'}`);
  if (fallback?.status === 'True') {
    it.problems.push(`Fallback is active: the scaler is failing, so replicas are fixed (${condText(fallback)}).`);
    if (it.health === 'ok') it.health = 'warn';
  }
  if (t.name) {
    it.related.push({ kind: tkind, apiVersion: t.apiVersion, namespace: ns, name: t.name });
    const exists = tkind === 'Deployment' ? ctx.deployments.has(ns, t.name) : tkind === 'StatefulSet' ? ctx.statefulSets.has(ns, t.name) : undefined;
    if (missing(exists)) {
      it.problems.push(`The scale target ${tkind}/${t.name} does not exist.`);
      it.health = 'error';
    }
  }
  for (const x of triggers) if (x.authenticationRef?.name) it.related.push({ kind: x.authenticationRef.kind ?? 'TriggerAuthentication', apiVersion: 'keda.sh/v1alpha1', namespace: (x.authenticationRef.kind ?? 'TriggerAuthentication') === 'TriggerAuthentication' ? ns : undefined, name: x.authenticationRef.name });
  return it;
}

function scaledJob(o: any): AddonItem {
  const ready = condition(o.status?.conditions, 'Ready');
  const it = base('keda', o, readyHealth(ready), ready?.status === 'True' ? 'Ready' : ready?.status === 'False' ? 'Not ready' : 'Pending');
  const triggers = list(o.spec?.triggers);
  it.columns = { triggers: short(triggers.map((x) => String(x.type ?? '?'))), max: String(o.spec?.maxReplicaCount ?? 100), strategy: o.spec?.scalingStrategy?.strategy ?? 'default' };
  it.details = [['Polling interval', `${o.spec?.pollingInterval ?? 30}s`], ['Ready', condText(ready)]].filter(([, v]) => v) as Array<[string, string]>;
  if (ready?.status === 'False') it.problems.push(`Not ready: ${condText(ready) || 'no reason given'}`);
  return it;
}

function triggerAuth(o: any, ctx: AddonContext): AddonItem {
  const ns = o.metadata?.namespace ?? '';
  const spec = o.spec ?? {};
  const secretRefs = list(spec.secretTargetRef).map((r) => ({ param: String(r.parameter ?? ''), name: String(r.name ?? ''), key: String(r.key ?? '') }));
  const sources = [
    secretRefs.length ? `secrets (${[...new Set(secretRefs.map((r) => r.name))].join(', ')})` : '',
    list(spec.env).length ? 'env' : '',
    spec.podIdentity?.provider && spec.podIdentity.provider !== 'none' ? `pod identity (${spec.podIdentity.provider})` : '',
    spec.hashiCorpVault ? 'Vault' : '',
    spec.awsSecretManager ? 'AWS Secrets Manager' : '',
    spec.azureKeyVault ? 'Azure Key Vault' : '',
    spec.gcpSecretManager ? 'GCP Secret Manager' : '',
    spec.configMapTargetRef ? 'ConfigMaps' : '',
  ].filter(Boolean);
  const it = base('keda', o, 'ok', 'Defined');
  it.columns = { sources: sources.join(', ') || 'none' };
  // Parameter and key names only: values never leave the cluster.
  it.details = secretRefs.map((r): [string, string] => [r.param, `Secret ${r.name}, key ${r.key}`]);
  if (o.kind === 'TriggerAuthentication') {
    for (const name of new Set(secretRefs.map((r) => r.name))) {
      it.related.push({ kind: 'Secret', apiVersion: 'v1', namespace: ns, name });
      if (missing(ctx.secrets.has(ns, name))) {
        it.problems.push(`Secret ${name} does not exist.`);
        it.health = 'error';
        it.status = 'Broken';
      }
    }
  }
  if (!sources.length) {
    it.health = 'warn';
    it.problems.push('No credential source is configured.');
  }
  return it;
}

/** Turns one add-on custom resource into a row. */
export function summarizeAddonObject(o: any, ctx: AddonContext, extra: { gatewayClasses?: Set<string> | null } = {}): AddonItem | null {
  switch (o?.kind) {
    case 'Certificate':
      return certificate(o, ctx);
    case 'Issuer':
    case 'ClusterIssuer':
      return issuer(o);
    case 'CertificateRequest':
      return certificateRequest(o, ctx);
    case 'Order':
      return acmeState(o, 'Order', ctx);
    case 'Challenge':
      return acmeState(o, 'Challenge', ctx);
    case 'Rollout':
      return rollout(o, ctx);
    case 'AnalysisRun':
      return analysisRun(o);
    case 'GatewayClass':
      return gatewayClass(o);
    case 'Gateway':
      return gateway(o, extra.gatewayClasses ?? null);
    case 'HTTPRoute':
    case 'GRPCRoute':
    case 'TLSRoute':
    case 'TCPRoute':
    case 'UDPRoute':
      return route(o, ctx);
    case 'ScaledObject':
      return scaledObject(o, ctx);
    case 'ScaledJob':
      return scaledJob(o);
    case 'TriggerAuthentication':
    case 'ClusterTriggerAuthentication':
      return triggerAuth(o, ctx);
    default:
      return null;
  }
}

export function countHealth(items: AddonItem[]): Record<AddonHealth, number> {
  const c: Record<AddonHealth, number> = { ok: 0, progress: 0, warn: 0, error: 0, unknown: 0 };
  for (const i of items) c[i.health]++;
  return c;
}

/** Image tag of a controller container, e.g. v1.16.2 from quay.io/jetstack/cert-manager-controller:v1.16.2. */
export function imageTag(image: string): string | undefined {
  const noDigest = image.split('@')[0];
  const i = noDigest.lastIndexOf(':');
  return i > noDigest.lastIndexOf('/') ? noDigest.slice(i + 1) : undefined;
}
