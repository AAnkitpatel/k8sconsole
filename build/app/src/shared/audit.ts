// Cluster audit checks beyond the core security scan: more security rules, reliability and efficiency,
// removed API versions, framework labels and per-object opt-outs.
import type { KubeObject } from './types';
import type { Finding, Severity } from './security';
import { podSpecOf } from './security';
import { compareMinor, deprecatedUses } from './deprecations';

/** Opt-out annotation on an object or its namespace: a comma-separated list of rule ids, or "*". */
export const IGNORE_ANNOTATION = 'k8sconsole.io/ignore-checks';

const SYSTEM_NS = /^(kube-system|kube-public|kube-node-lease|local-path-storage)$/;
const RUNTIME_SOCKET = /(docker|containerd|crio|cri-dockerd)\.sock$|^\/var\/run\/docker$|^\/run\/containerd$/;
const SAFE_SYSCTLS = new Set(['kernel.shm_rmid_forced', 'net.ipv4.ip_local_port_range', 'net.ipv4.tcp_syncookies', 'net.ipv4.ping_group_range', 'net.ipv4.ip_unprivileged_port_start', 'net.ipv4.ip_local_reserved_ports', 'net.ipv4.tcp_keepalive_time', 'net.ipv4.tcp_fin_timeout', 'net.ipv4.tcp_keepalive_intvl', 'net.ipv4.tcp_keepalive_probes']);
const SECRETISH_KEY = /(password|passwd|secret|token|api[_-]?key|private[_-]?key|credential)/i;
const SECRETISH_VALUE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}/;
const HOUR = 3_600_000;

/** CIS Kubernetes Benchmark (v1.9 numbering) and NSA/CISA hardening guide references per rule. */
export const RULE_FRAMEWORKS: Record<string, string[]> = {
  'cluster-admin-binding': ['CIS 5.1.1', 'NSA/CISA'],
  'secret-read': ['CIS 5.1.2'],
  'wildcard-rbac': ['CIS 5.1.3', 'NSA/CISA'],
  'rbac-create-pods': ['CIS 5.1.4'],
  'default-sa-bound': ['CIS 5.1.5'],
  'sa-token-automount': ['CIS 5.1.6', 'NSA/CISA'],
  'rbac-escalate': ['CIS 5.1.8'],
  'rbac-nodes-proxy': ['CIS 5.1.10'],
  'anonymous-binding': ['CIS 5.1.1', 'NSA/CISA'],
  'no-pod-security-level': ['CIS 5.2.1'],
  privileged: ['CIS 5.2.2', 'NSA/CISA'],
  'host-pid': ['CIS 5.2.3', 'NSA/CISA'],
  'host-ipc': ['CIS 5.2.4', 'NSA/CISA'],
  'host-network': ['CIS 5.2.5', 'NSA/CISA'],
  'privilege-escalation': ['CIS 5.2.6', 'NSA/CISA'],
  'run-as-root': ['CIS 5.2.7', 'NSA/CISA'],
  'run-as-uid-0': ['CIS 5.2.7', 'NSA/CISA'],
  'dangerous-capabilities': ['CIS 5.2.8', 'CIS 5.2.9', 'NSA/CISA'],
  'capabilities-not-dropped': ['CIS 5.2.10', 'NSA/CISA'],
  'windows-host-process': ['CIS 5.2.11'],
  'host-path': ['CIS 5.2.12', 'NSA/CISA'],
  'runtime-socket-mount': ['CIS 5.2.12', 'NSA/CISA'],
  'host-port': ['CIS 5.2.13'],
  'no-network-policy': ['CIS 5.3.2', 'NSA/CISA'],
  'secret-in-env': ['CIS 5.4.1', 'NSA/CISA'],
  'secret-in-configmap': ['CIS 5.4.1', 'NSA/CISA'],
  seccomp: ['CIS 5.7.2', 'NSA/CISA'],
  'writable-root-fs': ['CIS 5.7.3', 'NSA/CISA'],
  'proc-mount': ['CIS 5.7.3'],
  'apparmor-unconfined': ['CIS 5.7.3', 'NSA/CISA'],
  'unsafe-sysctls': ['CIS 5.7.3'],
  'default-namespace': ['CIS 5.7.4'],
  'no-memory-limit': ['NSA/CISA'],
  'no-requests': ['NSA/CISA'],
  'exposed-service': ['NSA/CISA'],
  'lb-open-source-ranges': ['NSA/CISA'],
  'ingress-no-tls': ['NSA/CISA'],
};

export interface AuditInput {
  workloads: KubeObject[];
  roles: KubeObject[];
  bindings: KubeObject[];
  services: KubeObject[];
  configMaps?: KubeObject[];
  /** Metadata and type only: Secret data is never needed. */
  secrets?: KubeObject[];
  pvcs?: KubeObject[];
  pvs?: KubeObject[];
  pdbs?: KubeObject[];
  hpas?: KubeObject[];
  ingresses?: KubeObject[];
  serverVersion?: string;
}

type Mk = (rule: string, severity: Severity, category: Finding['category'], title: string, detail: string, remediation: string, extra?: Partial<Finding>) => void;

const tgt = (o: KubeObject, apiVersion = 'v1') => ({ apiVersion: o.apiVersion ?? apiVersion, kind: o.kind!, namespace: o.metadata.namespace, name: o.metadata.name });
const ageMs = (o: KubeObject, now: number) => now - Date.parse(o.metadata.creationTimestamp ?? '');

/** Extra security rules for one workload (Pod, template-based workload or CronJob). */
export function auditWorkload(o: KubeObject, add: Mk): void {
  const ps = podSpecOf(o);
  if (!ps?.spec) return;
  const spec = ps.spec;
  const ns = o.metadata.namespace;
  const sockets = (spec.volumes ?? []).filter((v: any) => v.hostPath && RUNTIME_SOCKET.test(String(v.hostPath.path ?? ''))).map((v: any) => v.hostPath.path);
  if (sockets.length) add('runtime-socket-mount', 'critical', 'workload', 'Mounts the container runtime socket', `hostPath: ${sockets.join(', ')}. Access to the runtime socket is root on the node.`, 'Remove the socket mount; use the Kubernetes API or a dedicated build service instead.');
  if (spec.securityContext?.runAsUser === 0) add('run-as-uid-0', 'high', 'workload', 'Pod runs as UID 0', 'securityContext.runAsUser is 0 (root).', 'Run as a non-zero UID and set runAsNonRoot: true.');
  if (spec.securityContext?.windowsOptions?.hostProcess) add('windows-host-process', 'high', 'workload', 'Windows HostProcess pod', 'windowsOptions.hostProcess: true runs with host-level access.', 'Avoid HostProcess containers unless they are node agents.');
  const unsafe = (spec.securityContext?.sysctls ?? []).map((s: any) => s.name).filter((n: string) => !SAFE_SYSCTLS.has(n));
  if (unsafe.length) add('unsafe-sysctls', 'medium', 'workload', 'Sets unsafe sysctls', `sysctls: ${unsafe.join(', ')}`, 'Use only the safe sysctl set, or apply node-level tuning instead.');
  if (ns === 'default' && o.kind !== 'Pod') add('default-namespace', 'low', 'workload', `${o.kind} runs in the default namespace`, 'Workloads in "default" are hard to isolate with RBAC and policies.', 'Move it to a dedicated namespace.');
  if (spec.securityContext?.appArmorProfile?.type === 'Unconfined') add('apparmor-unconfined', 'medium', 'workload', 'AppArmor is disabled for the pod', 'appArmorProfile.type: Unconfined', 'Use RuntimeDefault or a Localhost profile.');
  const ann = (o.kind === 'Pod' ? o.metadata.annotations : (o as any).spec?.template?.metadata?.annotations ?? (o as any).spec?.jobTemplate?.spec?.template?.metadata?.annotations) ?? {};
  for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
    const ex = { container: c.name };
    const sc = c.securityContext ?? {};
    const hostPorts = (c.ports ?? []).filter((p: any) => p.hostPort).map((p: any) => p.hostPort);
    if (hostPorts.length) add('host-port', 'medium', 'workload', `Container ${c.name} binds host ports`, `hostPort: ${hostPorts.join(', ')}`, 'Expose the port through a Service instead.', ex);
    if (sc.procMount === 'Unmasked') add('proc-mount', 'high', 'workload', `Container ${c.name} unmasks /proc`, 'procMount: Unmasked exposes kernel interfaces.', 'Use the default procMount.', ex);
    if (sc.runAsUser === 0) add('run-as-uid-0', 'high', 'workload', `Container ${c.name} runs as UID 0`, 'securityContext.runAsUser is 0 (root).', 'Run as a non-zero UID.', ex);
    if (sc.appArmorProfile?.type === 'Unconfined' || ann[`container.apparmor.security.beta.kubernetes.io/${c.name}`] === 'unconfined') add('apparmor-unconfined', 'medium', 'workload', `AppArmor is disabled for ${c.name}`, 'The container runs without an AppArmor profile.', 'Use RuntimeDefault or a Localhost profile.', ex);
  }
}

const selects = (sel: any, labels: Record<string, string> | undefined): boolean => {
  if (!sel) return false;
  const ml: Record<string, string> = sel.matchLabels ?? {};
  const ok = Object.entries(ml).every(([k, v]) => labels?.[k] === v);
  const exprs: any[] = sel.matchExpressions ?? [];
  const exOk = exprs.every((e) => {
    const v = labels?.[e.key];
    if (e.operator === 'In') return v !== undefined && (e.values ?? []).includes(v);
    if (e.operator === 'NotIn') return v === undefined || !(e.values ?? []).includes(v);
    if (e.operator === 'Exists') return v !== undefined;
    if (e.operator === 'DoesNotExist') return v === undefined;
    return false;
  });
  return (Object.keys(ml).length > 0 || exprs.length > 0) && ok && exOk;
};

const templateLabels = (o: KubeObject): Record<string, string> | undefined => (o as any).spec?.template?.metadata?.labels;

/** Reliability rules for replicated workloads, disruption budgets and autoscalers. */
export function auditReliability(input: AuditInput, add: (o: KubeObject, ...a: Parameters<Mk>) => void, now = Date.now()): void {
  const pdbs = input.pdbs ?? [];
  const replicated = input.workloads.filter((w) => (w.kind === 'Deployment' || w.kind === 'StatefulSet') && !SYSTEM_NS.test(w.metadata.namespace ?? ''));
  for (const w of replicated) {
    const replicas = (w as any).spec?.replicas ?? 1;
    const labels = templateLabels(w);
    const ps = (w as any).spec?.template?.spec ?? {};
    if (replicas === 1) add(w, 'single-replica', 'low', 'reliability', `${w.kind} has a single replica`, 'One pod means downtime on every restart, node drain or crash.', 'Run at least 2 replicas for anything that serves traffic.');
    if (replicas >= 2) {
      const covering = pdbs.filter((p) => p.metadata.namespace === w.metadata.namespace && selects(p.spec?.selector, labels));
      if (!covering.length) add(w, 'no-pdb', 'low', 'reliability', `${w.kind} has no PodDisruptionBudget`, 'Node drains and upgrades can evict all replicas at once.', 'Add a PodDisruptionBudget, for example maxUnavailable: 1.');
      for (const p of covering) {
        const maxU = p.spec?.maxUnavailable;
        const minA = p.spec?.minAvailable;
        if (maxU === 0 || maxU === '0%' || (typeof minA === 'number' && minA >= replicas) || minA === '100%') {
          add(p, 'pdb-blocks-drain', 'medium', 'reliability', `PodDisruptionBudget ${p.metadata.name} blocks node drains`, `${maxU !== undefined ? `maxUnavailable: ${maxU}` : `minAvailable: ${minA}`} with ${replicas} replicas of ${w.kind} ${w.metadata.name} allows no eviction.`, 'Allow at least one disruption (maxUnavailable: 1) so nodes can be drained and upgraded.');
        }
      }
      const spread = (ps.topologySpreadConstraints ?? []).length > 0 || !!ps.affinity?.podAntiAffinity;
      if (!spread) add(w, 'no-spread', 'low', 'reliability', `${w.kind} replicas may land on one node`, 'No topologySpreadConstraints or podAntiAffinity.', 'Spread replicas across nodes (and zones) with topologySpreadConstraints.');
    }
  }
  for (const h of input.hpas ?? []) {
    const ref = h.spec?.scaleTargetRef;
    const usesResource = (h.spec?.metrics ?? [{ type: 'Resource' }]).some((m: any) => m.type === 'Resource' || m.type === 'ContainerResource') || h.spec?.targetCPUUtilizationPercentage !== undefined;
    const target = input.workloads.find((w) => w.kind === ref?.kind && w.metadata.name === ref?.name && w.metadata.namespace === h.metadata.namespace);
    if (!target) continue;
    const containers = podSpecOf(target)?.spec?.containers ?? [];
    const missing = containers.filter((c: any) => !c.resources?.requests?.cpu && !c.resources?.requests?.memory).map((c: any) => c.name);
    if (usesResource && missing.length) add(h, 'hpa-no-requests', 'medium', 'reliability', `Autoscaler ${h.metadata.name} cannot compute utilization`, `${ref.kind} ${ref.name} containers without requests: ${missing.join(', ')}`, 'Set resources.requests on every container of the target.');
  }
  for (const pvc of input.pvcs ?? []) {
    if (pvc.status?.phase === 'Pending' && ageMs(pvc, now) > 15 * 60_000) add(pvc, 'pvc-pending', 'medium', 'reliability', `PersistentVolumeClaim ${pvc.metadata.name} is pending`, `Unbound since ${pvc.metadata.creationTimestamp}.`, 'Check the StorageClass and its provisioner.');
  }
}

/** Unused objects that cost money or clutter: orphan ConfigMaps/Secrets, unused PVCs, released PVs, finished Jobs without TTL. */
export function auditEfficiency(input: AuditInput, add: (o: KubeObject, ...a: Parameters<Mk>) => void, now = Date.now()): void {
  const cms = new Set<string>();
  const secrets = new Set<string>();
  const claims = new Set<string>();
  for (const w of input.workloads) {
    const spec = podSpecOf(w)?.spec;
    if (!spec) continue;
    const ns = w.metadata.namespace ?? '';
    if (w.kind === 'Pod' && (w.status?.phase === 'Succeeded' || w.status?.phase === 'Failed')) {
      // Finished pods still reference config, but not volumes in use.
    } else for (const v of spec.volumes ?? []) if (v.persistentVolumeClaim?.claimName) claims.add(`${ns}/${v.persistentVolumeClaim.claimName}`);
    for (const v of spec.volumes ?? []) {
      if (v.configMap?.name) cms.add(`${ns}/${v.configMap.name}`);
      if (v.secret?.secretName) secrets.add(`${ns}/${v.secret.secretName}`);
      for (const s of v.projected?.sources ?? []) {
        if (s.configMap?.name) cms.add(`${ns}/${s.configMap.name}`);
        if (s.secret?.name) secrets.add(`${ns}/${s.secret.name}`);
      }
    }
    for (const r of spec.imagePullSecrets ?? []) if (r.name) secrets.add(`${ns}/${r.name}`);
    for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? []), ...(spec.ephemeralContainers ?? [])]) {
      for (const e of c.env ?? []) {
        if (e.valueFrom?.configMapKeyRef?.name) cms.add(`${ns}/${e.valueFrom.configMapKeyRef.name}`);
        if (e.valueFrom?.secretKeyRef?.name) secrets.add(`${ns}/${e.valueFrom.secretKeyRef.name}`);
      }
      for (const f of c.envFrom ?? []) {
        if (f.configMapRef?.name) cms.add(`${ns}/${f.configMapRef.name}`);
        if (f.secretRef?.name) secrets.add(`${ns}/${f.secretRef.name}`);
      }
    }
  }
  for (const ing of input.ingresses ?? []) for (const t of ing.spec?.tls ?? []) if (t.secretName) secrets.add(`${ing.metadata.namespace}/${t.secretName}`);
  const quiet = (o: KubeObject) => SYSTEM_NS.test(o.metadata.namespace ?? '') || (o.metadata.ownerReferences ?? []).length > 0 || ageMs(o, now) < HOUR;
  for (const cm of input.configMaps ?? []) {
    if (quiet(cm) || cm.metadata.name === 'kube-root-ca.crt' || cm.metadata.name.endsWith('-ca-root-cert') || cm.metadata.annotations?.['control-plane.alpha.kubernetes.io/leader'] || cm.metadata.labels?.['owner'] === 'helm') continue;
    if (!cms.has(`${cm.metadata.namespace}/${cm.metadata.name}`)) add(cm, 'orphan-configmap', 'low', 'efficiency', `ConfigMap ${cm.metadata.name} is not used by any workload`, 'No pod or workload in the namespace mounts or references it.', 'Delete it if nothing outside Kubernetes reads it.');
  }
  for (const s of input.secrets ?? []) {
    const type = (s as any).type ?? 'Opaque';
    if (quiet(s) || type === 'kubernetes.io/service-account-token' || type === 'helm.sh/release.v1' || type === 'bootstrap.kubernetes.io/token' || type === 'kubernetes.io/tls' || type === 'kubernetes.io/dockerconfigjson' || type === 'kubernetes.io/dockercfg') continue;
    if (s.metadata.annotations?.['cert-manager.io/certificate-name'] || s.metadata.labels?.['owner'] === 'helm' || s.metadata.labels?.['sealedsecrets.bitnami.com/sealed-secrets-key']) continue;
    if (!secrets.has(`${s.metadata.namespace}/${s.metadata.name}`)) add(s, 'orphan-secret', 'low', 'efficiency', `Secret ${s.metadata.name} is not used by any workload`, 'No pod, workload or Ingress in the namespace references it.', 'Delete it if nothing outside the cluster workloads reads it; unused credentials are a liability.');
  }
  for (const pvc of input.pvcs ?? []) {
    if (pvc.status?.phase !== 'Bound' || ageMs(pvc, now) < HOUR) continue;
    if (!claims.has(`${pvc.metadata.namespace}/${pvc.metadata.name}`)) add(pvc, 'unused-pvc', 'low', 'efficiency', `PersistentVolumeClaim ${pvc.metadata.name} is not mounted`, `${pvc.spec?.resources?.requests?.storage ?? 'Its'} storage is paid for but no running pod uses it.`, 'Delete the claim (after backing up) or scale its workload back up.');
  }
  for (const pv of input.pvs ?? []) {
    const phase = pv.status?.phase;
    if (phase === 'Released' || phase === 'Failed') add(pv, 'released-pv', 'low', 'efficiency', `PersistentVolume ${pv.metadata.name} is ${phase}`, `Reclaim policy ${pv.spec?.persistentVolumeReclaimPolicy ?? 'Retain'}; the disk still exists.`, 'Delete the volume and its disk once the data is no longer needed.');
  }
  for (const j of input.workloads) {
    if (j.kind !== 'Job' || (j.metadata.ownerReferences ?? []).length || SYSTEM_NS.test(j.metadata.namespace ?? '')) continue;
    const done = (j.status?.conditions ?? []).some((c: any) => (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True');
    if (done && j.spec?.ttlSecondsAfterFinished === undefined && ageMs(j, now) > 24 * HOUR) add(j, 'job-no-ttl', 'low', 'efficiency', `Finished Job ${j.metadata.name} is never cleaned up`, 'No ttlSecondsAfterFinished: the Job and its pods stay forever.', 'Set ttlSecondsAfterFinished, for example 86400.');
  }
}

/** RBAC rules beyond wildcards and cluster-admin. */
export function auditRbac(roles: KubeObject[], bindings: KubeObject[], add: (o: KubeObject, ...a: Parameters<Mk>) => void): void {
  for (const r of roles) {
    if (/^system:/.test(r.metadata.name) || ['cluster-admin', 'admin', 'edit', 'view'].includes(r.metadata.name)) continue;
    const rules: any[] = r.rules ?? [];
    const has = (res: string[], verbs: string[]) => rules.some((x) => (x.resources ?? []).some((y: string) => res.includes(y) || y === '*') && (x.verbs ?? []).some((v: string) => verbs.includes(v) || v === '*'));
    const verbsAnywhere = (verbs: string[]) => rules.some((x) => (x.verbs ?? []).some((v: string) => verbs.includes(v)));
    if (verbsAnywhere(['escalate', 'bind', 'impersonate'])) add(r, 'rbac-escalate', 'high', 'access', `${r.kind} ${r.metadata.name} can escalate privileges`, 'Grants escalate, bind or impersonate.', 'Remove these verbs unless the subject manages RBAC itself.');
    if (has(['pods', 'deployments', 'daemonsets', 'statefulsets', 'jobs', 'cronjobs', 'replicasets'], ['create'])) add(r, 'rbac-create-pods', 'medium', 'access', `${r.kind} ${r.metadata.name} can create workloads`, 'Creating pods lets a subject run any image with any ServiceAccount in scope.', 'Limit create on workloads to deployment tooling.');
    if (has(['pods/exec', 'pods/attach'], ['create', 'get'])) add(r, 'rbac-pod-exec', 'medium', 'access', `${r.kind} ${r.metadata.name} can exec into pods`, 'pods/exec gives a shell in running containers, with their credentials.', 'Grant exec only to on-call or debugging roles.');
    if (has(['nodes/proxy'], ['get', 'create'])) add(r, 'rbac-nodes-proxy', 'high', 'access', `${r.kind} ${r.metadata.name} can reach the kubelet API`, 'nodes/proxy reaches every kubelet, including exec into any pod on the node.', 'Remove nodes/proxy access.');
  }
  for (const b of bindings) {
    if (/^system:/.test(b.metadata.name)) continue;
    const anon = (b.subjects ?? []).filter((s: any) => s.name === 'system:anonymous' || s.name === 'system:unauthenticated');
    if (anon.length) add(b, 'anonymous-binding', 'critical', 'access', `${b.kind} ${b.metadata.name} grants access to anonymous users`, `Subjects: ${anon.map((s: any) => s.name).join(', ')} get ${b.roleRef?.kind} ${b.roleRef?.name}.`, 'Remove anonymous and unauthenticated subjects.');
  }
}

/** Network exposure and secret placement. */
export function auditNetwork(input: AuditInput, add: (o: KubeObject, ...a: Parameters<Mk>) => void): void {
  for (const s of input.services) {
    if (s.spec?.type === 'LoadBalancer' && !(s.spec?.loadBalancerSourceRanges ?? []).length && s.metadata.annotations?.['service.beta.kubernetes.io/aws-load-balancer-internal'] !== 'true' && s.metadata.annotations?.['networking.gke.io/load-balancer-type'] !== 'Internal') {
      add(s, 'lb-open-source-ranges', 'medium', 'network', `LoadBalancer ${s.metadata.name} accepts traffic from anywhere`, 'No loadBalancerSourceRanges are set.', 'Restrict loadBalancerSourceRanges, or make the load balancer internal.');
    }
  }
  for (const ing of input.ingresses ?? []) {
    if (!(ing.spec?.tls ?? []).length) add(ing, 'ingress-no-tls', 'low', 'network', `Ingress ${ing.metadata.name} serves plain HTTP`, 'The Ingress has no tls section.', 'Add TLS (for example with cert-manager).');
  }
  for (const cm of input.configMaps ?? []) {
    if (SYSTEM_NS.test(cm.metadata.namespace ?? '')) continue;
    const data: Record<string, string> = (cm as any).data ?? {};
    const keys = Object.entries(data).filter(([k, v]) => (SECRETISH_KEY.test(k) && typeof v === 'string' && v.length > 0 && v.length < 512 && !/\s/.test(v.trim())) || (typeof v === 'string' && SECRETISH_VALUE.test(v))).map(([k]) => k);
    if (keys.length) add(cm, 'secret-in-configmap', 'medium', 'access', `ConfigMap ${cm.metadata.name} appears to hold credentials`, `Keys: ${keys.join(', ')}`, 'Move the values into a Secret (or an external secret store).');
  }
}

/** Removed API versions still used by manifests or tools that manage objects. */
export function auditDeprecated(objects: KubeObject[], serverVersion: string | undefined, add: (o: KubeObject, ...a: Parameters<Mk>) => void): void {
  const byObj = new Map(objects.map((o) => [`${o.kind}/${o.metadata?.namespace ?? ''}/${o.metadata?.name}`, o]));
  for (const u of deprecatedUses(objects)) {
    const o = byObj.get(`${u.target.kind}/${u.target.namespace ?? ''}/${u.target.name}`);
    if (!o) continue;
    const already = serverVersion ? compareMinor(serverVersion, u.removed.removedIn) >= 0 : false;
    add(o, 'deprecated-api', already ? 'high' : 'medium', 'reliability', `${u.target.kind} ${u.target.name} was last written with ${u.declared}`, `${u.declared} ${already ? 'is no longer served by this cluster' : `is removed in Kubernetes ${u.removed.removedIn}`} (found in ${u.source === 'last-applied' ? 'kubectl last-applied configuration' : `managed fields${u.manager ? ` of ${u.manager}` : ''}`}).`, `Update the manifest or tool to ${u.removed.replacement}.`);
  }
}

/** Runs every extra check and returns findings with stable ids. */
export function runAudit(input: AuditInput, now = Date.now()): Finding[] {
  const out: Finding[] = [];
  const forObj = (o: KubeObject, apiVersion?: string) => (rule: string, severity: Severity, category: Finding['category'], title: string, detail: string, remediation: string, extra: Partial<Finding> = {}) => {
    const target = tgt(o, apiVersion);
    out.push({ id: `${rule}:${target.kind}/${target.namespace ?? ''}/${target.name}${extra.container ? ':' + extra.container : ''}`, rule, title, severity, category, target, detail, remediation, ...extra });
  };
  const addObj = (o: KubeObject, ...a: Parameters<Mk>) => forObj(o)(...a);
  const controlled = (o: KubeObject) => (o.metadata.ownerReferences ?? []).some((r) => r.controller);
  for (const w of input.workloads) {
    if ((w.kind === 'Pod' || w.kind === 'ReplicaSet' || w.kind === 'Job') && controlled(w)) continue;
    auditWorkload(w, forObj(w));
  }
  auditReliability(input, addObj, now);
  auditEfficiency(input, addObj, now);
  auditRbac(input.roles, input.bindings, addObj);
  auditNetwork(input, addObj);
  auditDeprecated([...input.workloads.filter((w) => !controlled(w)), ...input.services, ...(input.ingresses ?? []), ...(input.hpas ?? []), ...(input.pdbs ?? []), ...input.roles, ...input.bindings], input.serverVersion, addObj);
  // The same rule on the same object can be produced at pod and container level: keep one.
  return [...new Map(out.map((f) => [f.id, f])).values()];
}

/** Applies framework labels and drops findings opted out with the ignore annotation on the object or its namespace. */
export function finalizeFindings(findings: Finding[], objects: KubeObject[], namespaces: KubeObject[]): Finding[] {
  const parse = (v?: string) => new Set((v ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const objIgnore = new Map<string, Set<string>>();
  for (const o of objects) {
    const v = o.metadata?.annotations?.[IGNORE_ANNOTATION];
    if (v) objIgnore.set(`${o.kind}/${o.metadata.namespace ?? ''}/${o.metadata.name}`, parse(v));
  }
  const nsIgnore = new Map(namespaces.filter((n) => n.metadata.annotations?.[IGNORE_ANNOTATION]).map((n) => [n.metadata.name, parse(n.metadata.annotations![IGNORE_ANNOTATION])]));
  const ignored = (set: Set<string> | undefined, rule: string) => !!set && (set.has('*') || set.has(rule));
  return findings
    .filter((f) => !ignored(objIgnore.get(`${f.target.kind}/${f.target.namespace ?? ''}/${f.target.name}`), f.rule) && !ignored(nsIgnore.get(f.target.namespace ?? (f.target.kind === 'Namespace' ? f.target.name : '')), f.rule))
    .map((f) => (RULE_FRAMEWORKS[f.rule] ? { ...f, framework: RULE_FRAMEWORKS[f.rule] } : f));
}

/** Number of distinct rules the audit can report. */
export const AUDIT_RULE_COUNT = 52;
