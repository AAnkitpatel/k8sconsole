// The Issues queue: what is broken right now, ranked, with one row per root object.
import type { KubeObject } from './types';
import type { GitOpsItem } from './gitops';
import type { CertInfo } from './certs';
import { workloadOf } from './cost';

export type IssueSeverity = 'critical' | 'warning';

export interface IssueTarget {
  apiVersion: string;
  kind: string;
  namespace?: string;
  name: string;
}

export interface Issue {
  id: string;
  severity: IssueSeverity;
  /** Short machine-friendly reason, e.g. CrashLoopBackOff. */
  reason: string;
  title: string;
  message: string;
  target: IssueTarget;
  /** Affected pods when the issue is reported on their controller. */
  pods?: string[];
  since?: string;
  /** What to check or do next, in plain words. */
  hint: string;
}

export interface IssueInput {
  pods: KubeObject[];
  deployments?: KubeObject[];
  statefulSets?: KubeObject[];
  daemonSets?: KubeObject[];
  jobs?: KubeObject[];
  services?: KubeObject[];
  ingresses?: KubeObject[];
  pvcs?: KubeObject[];
  nodes?: KubeObject[];
  hpas?: KubeObject[];
  gitops?: GitOpsItem[];
  certificates?: CertInfo[];
}

const MIN = 60_000;
const WAITING: Record<string, { severity: IssueSeverity; title: string; hint: string }> = {
  CrashLoopBackOff: { severity: 'critical', title: 'Crash loop', hint: 'Open the logs with "previous" on to see why the last container exited, and check recent changes to its image, command, env or config.' },
  ImagePullBackOff: { severity: 'critical', title: 'Image cannot be pulled', hint: 'Check the image name and tag, that it exists in the registry, and the imagePullSecrets for private registries.' },
  ErrImagePull: { severity: 'critical', title: 'Image cannot be pulled', hint: 'Check the image name and tag, that it exists in the registry, and the imagePullSecrets for private registries.' },
  InvalidImageName: { severity: 'critical', title: 'Invalid image name', hint: 'Fix the image reference in the workload spec.' },
  CreateContainerConfigError: { severity: 'critical', title: 'Container config error', hint: 'A ConfigMap, Secret or key the container references is usually missing. The pod events name it.' },
  CreateContainerError: { severity: 'critical', title: 'Container cannot be created', hint: 'Check the pod events for the runtime error (often a bad command, volume or security setting).' },
  RunContainerError: { severity: 'critical', title: 'Container cannot start', hint: 'Check the pod events and the container command and entrypoint.' },
};

const ts = (s?: string) => (s ? Date.parse(s) : NaN);
const condition = (o: KubeObject, type: string) => (o.status?.conditions ?? []).find((c: any) => c.type === type);
const targetOf = (o: KubeObject, apiVersion: string, kind: string): IssueTarget => ({ apiVersion: o.apiVersion ?? apiVersion, kind: o.kind ?? kind, namespace: o.metadata.namespace, name: o.metadata.name });

const WORKLOAD_API: Record<string, string> = { Deployment: 'apps/v1', StatefulSet: 'apps/v1', DaemonSet: 'apps/v1', ReplicaSet: 'apps/v1', Job: 'batch/v1', CronJob: 'batch/v1', Pod: 'v1' };

interface PodProblem {
  severity: IssueSeverity;
  reason: string;
  title: string;
  message: string;
  hint: string;
  since?: string;
}

/** Problems of one pod, worst first. */
export function podProblems(p: KubeObject, now: number): PodProblem[] {
  const out: PodProblem[] = [];
  const phase = p.status?.phase;
  if (phase === 'Succeeded') return out;
  const statuses: Array<{ s: any; init: boolean }> = [
    ...(p.status?.initContainerStatuses ?? []).map((s: any) => ({ s, init: true })),
    ...(p.status?.containerStatuses ?? []).map((s: any) => ({ s, init: false })),
  ];
  for (const { s, init } of statuses) {
    const w = s.state?.waiting;
    const label = `${init ? 'init container' : 'container'} ${s.name}`;
    if (w?.reason && WAITING[w.reason]) {
      const d = WAITING[w.reason];
      out.push({ severity: d.severity, reason: w.reason, title: d.title, message: `${label}: ${w.message || w.reason}${s.restartCount ? ` (${s.restartCount} restarts)` : ''}`, hint: d.hint, since: s.lastState?.terminated?.finishedAt ?? p.status?.startTime });
    } else if (w?.reason === 'ContainerCreating' || w?.reason === 'PodInitializing') {
      const age = now - ts(p.metadata.creationTimestamp);
      if (age > 10 * MIN) out.push({ severity: 'warning', reason: 'StuckCreating', title: 'Stuck creating', message: `${label} has been ${w.reason} for ${Math.round(age / MIN)} minutes`, hint: 'Usually a volume that cannot be mounted or attached, or a missing Secret or ConfigMap volume. Check the pod events.', since: p.metadata.creationTimestamp });
    }
    if (s.lastState?.terminated?.reason === 'OOMKilled' && s.restartCount > 0 && now - ts(s.lastState.terminated.finishedAt) < 60 * MIN) {
      out.push({ severity: 'warning', reason: 'OOMKilled', title: 'Out of memory', message: `${label} was killed for exceeding its memory limit`, hint: 'Raise the memory limit or find the memory growth in the application.', since: s.lastState.terminated.finishedAt });
    }
  }
  if (phase === 'Pending') {
    const sched = condition(p, 'PodScheduled');
    if (sched?.status === 'False' && sched.reason === 'Unschedulable') {
      out.push({ severity: 'critical', reason: 'Unschedulable', title: 'Cannot be scheduled', message: sched.message || 'No node can run this pod', hint: 'Check node capacity against the pod requests, node selectors, affinity, taints and tolerations, and PVC zones.', since: sched.lastTransitionTime });
    } else if (!out.length && now - ts(p.metadata.creationTimestamp) > 5 * MIN) {
      out.push({ severity: 'warning', reason: 'Pending', title: 'Pending', message: `Pending for ${Math.round((now - ts(p.metadata.creationTimestamp)) / MIN)} minutes`, hint: 'Check the pod events for what it is waiting on.', since: p.metadata.creationTimestamp });
    }
  }
  if (phase === 'Failed' && !p.metadata.ownerReferences?.some((o) => o.kind === 'Job')) {
    out.push({ severity: 'warning', reason: p.status?.reason || 'Failed', title: p.status?.reason === 'Evicted' ? 'Evicted' : 'Failed', message: p.status?.message || 'The pod failed', hint: p.status?.reason === 'Evicted' ? 'The node ran short of a resource (often disk or memory). Check node pressure; delete the failed pod once understood.' : 'Check the container exit codes and logs.', since: p.status?.startTime });
  }
  if (phase === 'Running' && !out.length) {
    const ready = condition(p, 'Ready');
    if (ready?.status === 'False' && now - ts(ready.lastTransitionTime) > 5 * MIN && !p.metadata.deletionTimestamp) {
      out.push({ severity: 'warning', reason: 'NotReady', title: 'Not ready', message: `Running but not ready for ${Math.round((now - ts(ready.lastTransitionTime)) / MIN)} minutes${ready.message ? `: ${ready.message}` : ''}`, hint: 'The readiness probe is failing: check the probe settings and the application logs.', since: ready.lastTransitionTime });
    }
  }
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
}

const selectorMatches = (sel: Record<string, string> | undefined, labels: Record<string, string> | undefined) => !!sel && Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => labels?.[k] === v);
const isReady = (p: KubeObject) => condition(p, 'Ready')?.status === 'True';

export function detectIssues(input: IssueInput, now = Date.now()): Issue[] {
  const issues = new Map<string, Issue>();
  const add = (i: Issue) => {
    const prev = issues.get(i.id);
    if (prev) {
      prev.pods = [...new Set([...(prev.pods ?? []), ...(i.pods ?? [])])];
      if (i.severity === 'critical') prev.severity = 'critical';
    } else issues.set(i.id, i);
  };
  const withPodIssues = new Set<string>();

  // Pods, reported on their controller.
  for (const p of input.pods) {
    if (p.metadata.deletionTimestamp) continue;
    const problems = podProblems(p, now);
    if (!problems.length) continue;
    const top = problems[0];
    const owner = workloadOf(p as any);
    const [kind, name] = owner.split('/');
    const target: IssueTarget = { apiVersion: WORKLOAD_API[kind] ?? 'v1', kind, namespace: p.metadata.namespace, name };
    withPodIssues.add(`${kind}/${p.metadata.namespace}/${name}`);
    // Pods of one workload in different stages of the same problem (ErrImagePull, then ImagePullBackOff) are one issue.
    const group = top.reason === 'ErrImagePull' ? 'ImagePullBackOff' : top.reason;
    add({ id: `${group}:${kind}/${p.metadata.namespace}/${name}`, severity: top.severity, reason: top.reason, title: top.title, message: top.message, target, pods: kind === 'Pod' ? undefined : [p.metadata.name], since: top.since, hint: top.hint });
  }

  for (const d of input.deployments ?? []) {
    const prog = condition(d, 'Progressing');
    const key = `Deployment/${d.metadata.namespace}/${d.metadata.name}`;
    if (prog?.status === 'False' && prog.reason === 'ProgressDeadlineExceeded') {
      add({ id: `RolloutStuck:${key}`, severity: 'critical', reason: 'ProgressDeadlineExceeded', title: 'Rollout stuck', message: prog.message || 'The rollout did not finish within its progress deadline', target: targetOf(d, 'apps/v1', 'Deployment'), since: prog.lastTransitionTime, hint: 'Look at the new ReplicaSet\'s pods for why they do not become ready, and compare with the last change. Roll back if needed.' });
    } else if (!withPodIssues.has(key) && (d.spec?.replicas ?? 1) > 0 && condition(d, 'Available')?.status === 'False') {
      const av = condition(d, 'Available');
      add({ id: `Unavailable:${key}`, severity: 'warning', reason: 'MinimumReplicasUnavailable', title: 'Not enough replicas available', message: av?.message || `${d.status?.availableReplicas ?? 0} of ${d.spec?.replicas ?? 1} available`, target: targetOf(d, 'apps/v1', 'Deployment'), since: av?.lastTransitionTime, hint: 'Check the pods of this Deployment and their events.' });
    }
  }
  for (const ds of input.daemonSets ?? []) {
    const key = `DaemonSet/${ds.metadata.namespace}/${ds.metadata.name}`;
    const unavailable = ds.status?.numberUnavailable ?? 0;
    if (unavailable > 0 && !withPodIssues.has(key) && (ds.status?.desiredNumberScheduled ?? 0) > 0) {
      add({ id: `Unavailable:${key}`, severity: 'warning', reason: 'NumberUnavailable', title: 'Pods unavailable on some nodes', message: `${unavailable} of ${ds.status?.desiredNumberScheduled} pods unavailable`, target: targetOf(ds, 'apps/v1', 'DaemonSet'), hint: 'Check the DaemonSet pods on the affected nodes and their tolerations.' });
    }
  }
  for (const st of input.statefulSets ?? []) {
    const key = `StatefulSet/${st.metadata.namespace}/${st.metadata.name}`;
    const want = st.spec?.replicas ?? 1;
    const ready = st.status?.readyReplicas ?? 0;
    if (want > 0 && ready < want && !withPodIssues.has(key) && st.status?.observedGeneration === st.metadata.generation && st.status?.currentRevision === st.status?.updateRevision) {
      add({ id: `Unavailable:${key}`, severity: 'warning', reason: 'ReplicasNotReady', title: 'Replicas not ready', message: `${ready} of ${want} ready`, target: targetOf(st, 'apps/v1', 'StatefulSet'), hint: 'A StatefulSet starts pods in order: find the first pod that is not ready.' });
    }
  }
  // Failed Jobs from the last day; a CronJob reports only its newest failure.
  const seenCron = new Set<string>();
  for (const j of [...(input.jobs ?? [])].sort((a, b) => ts(b.metadata.creationTimestamp) - ts(a.metadata.creationTimestamp))) {
    const failed = condition(j, 'Failed');
    if (failed?.status !== 'True' || now - ts(failed.lastTransitionTime) > 24 * 60 * MIN) continue;
    const cron = j.metadata.ownerReferences?.find((o) => o.kind === 'CronJob')?.name;
    if (cron) {
      if (seenCron.has(`${j.metadata.namespace}/${cron}`)) continue;
      seenCron.add(`${j.metadata.namespace}/${cron}`);
    }
    const target: IssueTarget = cron ? { apiVersion: 'batch/v1', kind: 'CronJob', namespace: j.metadata.namespace, name: cron } : targetOf(j, 'batch/v1', 'Job');
    add({ id: `JobFailed:${target.kind}/${target.namespace}/${target.name}`, severity: 'warning', reason: failed.reason || 'JobFailed', title: cron ? 'Last scheduled run failed' : 'Job failed', message: `${cron ? `Job ${j.metadata.name}: ` : ''}${failed.message || failed.reason || 'failed'}`, target, since: failed.lastTransitionTime, hint: 'Read the logs of the Job\'s last pod; check backoffLimit and activeDeadlineSeconds.' });
  }

  // Services whose selector matches no pods, or no ready pods.
  const podsByNs = new Map<string, KubeObject[]>();
  for (const p of input.pods) podsByNs.set(p.metadata.namespace ?? '', [...(podsByNs.get(p.metadata.namespace ?? '') ?? []), p]);
  const serviceNames = new Set((input.services ?? []).map((s) => `${s.metadata.namespace}/${s.metadata.name}`));
  for (const s of input.services ?? []) {
    const sel = s.spec?.selector as Record<string, string> | undefined;
    if (!sel || !Object.keys(sel).length || s.spec?.type === 'ExternalName') continue;
    const matching = (podsByNs.get(s.metadata.namespace ?? '') ?? []).filter((p) => selectorMatches(sel, p.metadata.labels) && p.status?.phase !== 'Succeeded' && p.status?.phase !== 'Failed');
    const key = `${s.metadata.namespace}/${s.metadata.name}`;
    if (!matching.length) {
      add({ id: `NoEndpoints:Service/${key}`, severity: 'warning', reason: 'NoEndpoints', title: 'Service selects no pods', message: `Selector ${Object.entries(sel).map(([k, v]) => `${k}=${v}`).join(',')} matches no pods`, target: targetOf(s, 'v1', 'Service'), hint: 'Clients of this Service get connection errors. Fix the selector or the pod labels, or remove the Service.' });
    } else if (!matching.some(isReady)) {
      add({ id: `NoReadyEndpoints:Service/${key}`, severity: 'critical', reason: 'NoReadyEndpoints', title: 'Service has no ready pods', message: `${matching.length} matching pod${matching.length === 1 ? '' : 's'}, none ready`, target: targetOf(s, 'v1', 'Service'), pods: matching.map((p) => p.metadata.name), hint: 'Requests to this Service fail. Fix the pods behind it first.' });
    }
  }
  for (const ing of input.ingresses ?? []) {
    const backends: string[] = [];
    const b = ing.spec?.defaultBackend?.service?.name;
    if (b) backends.push(b);
    for (const r of ing.spec?.rules ?? []) for (const p of r.http?.paths ?? []) if (p.backend?.service?.name) backends.push(p.backend.service.name);
    const missing = [...new Set(backends)].filter((n) => !serviceNames.has(`${ing.metadata.namespace}/${n}`));
    if (missing.length && input.services) {
      add({ id: `MissingService:Ingress/${ing.metadata.namespace}/${ing.metadata.name}`, severity: 'warning', reason: 'MissingBackend', title: 'Ingress points to a missing Service', message: `Missing: ${missing.join(', ')}`, target: targetOf(ing, 'networking.k8s.io/v1', 'Ingress'), hint: 'Create the Service or fix the backend name.' });
    }
  }
  for (const pvc of input.pvcs ?? []) {
    const phase = pvc.status?.phase;
    const age = now - ts(pvc.metadata.creationTimestamp);
    if (phase === 'Lost') add({ id: `PVCLost:PersistentVolumeClaim/${pvc.metadata.namespace}/${pvc.metadata.name}`, severity: 'critical', reason: 'Lost', title: 'Volume claim lost its volume', message: `The bound PersistentVolume ${pvc.spec?.volumeName ?? ''} no longer exists`, target: targetOf(pvc, 'v1', 'PersistentVolumeClaim'), hint: 'Data may be gone. Restore the PersistentVolume from backup or recreate the claim.' });
    else if (phase === 'Pending' && age > 5 * MIN) add({ id: `PVCPending:PersistentVolumeClaim/${pvc.metadata.namespace}/${pvc.metadata.name}`, severity: 'warning', reason: 'Pending', title: 'Volume claim pending', message: `Unbound for ${Math.round(age / MIN)} minutes${pvc.spec?.storageClassName ? ` (class ${pvc.spec.storageClassName})` : ''}`, target: targetOf(pvc, 'v1', 'PersistentVolumeClaim'), since: pvc.metadata.creationTimestamp, hint: 'Check the StorageClass and its provisioner, or whether it binds only when a pod uses it (WaitForFirstConsumer).' });
  }
  for (const n of input.nodes ?? []) {
    const ready = condition(n, 'Ready');
    if (ready && ready.status !== 'True') {
      add({ id: `NodeNotReady:Node/${n.metadata.name}`, severity: 'critical', reason: 'NodeNotReady', title: 'Node not ready', message: ready.message || `Ready is ${ready.status}`, target: targetOf(n, 'v1', 'Node'), since: ready.lastTransitionTime, hint: 'Pods on this node may be evicted. Check the kubelet and the node itself.' });
    }
    for (const t of ['MemoryPressure', 'DiskPressure', 'PIDPressure']) {
      const c = condition(n, t);
      if (c?.status === 'True') add({ id: `${t}:Node/${n.metadata.name}`, severity: 'warning', reason: t, title: t.replace('Pressure', ' pressure'), message: c.message || `${t} is True`, target: targetOf(n, 'v1', 'Node'), since: c.lastTransitionTime, hint: 'The kubelet may evict pods. Free resources or add capacity.' });
    }
  }
  for (const h of input.hpas ?? []) {
    const active = condition(h, 'ScalingActive');
    const able = condition(h, 'AbleToScale');
    const bad = active?.status === 'False' ? active : able?.status === 'False' ? able : null;
    if (bad) add({ id: `HPA:HorizontalPodAutoscaler/${h.metadata.namespace}/${h.metadata.name}`, severity: 'warning', reason: bad.reason || 'CannotScale', title: 'Autoscaler cannot scale', message: bad.message || bad.reason, target: targetOf(h, 'autoscaling/v2', 'HorizontalPodAutoscaler'), since: bad.lastTransitionTime, hint: 'Usually missing metrics (metrics-server) or missing resource requests on the target workload.' });
  }
  for (const g of input.gitops ?? []) {
    if (g.status !== 'error') continue;
    add({ id: `GitOps:${g.kind}/${g.namespace}/${g.name}`, severity: 'critical', reason: g.state || 'Failed', title: `${g.engine === 'flux' ? 'Flux' : 'Argo CD'} ${g.kind} failing`, message: g.message || g.state, target: { apiVersion: g.ref.apiVersion, kind: g.kind, namespace: g.namespace, name: g.name }, since: g.lastChange, hint: 'Open GitOps for the full condition, then fix the source or manifests it reports.' });
  }
  for (const c of input.certificates ?? []) {
    if (c.daysLeft > 14 || c.isCA) continue;
    const expired = c.daysLeft < 0;
    add({ id: `Cert:${c.namespace}/${c.secret}/${c.key}/${c.index}`, severity: expired ? 'critical' : 'warning', reason: expired ? 'CertificateExpired' : 'CertificateExpiring', title: expired ? 'Certificate expired' : 'Certificate expires soon', message: `${c.subject || c.sans[0] || 'certificate'} in ${c.secret}/${c.key} ${expired ? `expired ${-c.daysLeft} days ago` : `expires in ${c.daysLeft} days`}${c.usedBy.length ? ` (used by ${c.usedBy.join(', ')})` : ''}`, target: { apiVersion: 'v1', kind: 'Secret', namespace: c.namespace, name: c.secret }, since: c.notAfter, hint: c.managedBy ? `Managed by cert-manager Certificate ${c.managedBy}: check why it is not renewing.` : 'Renew the certificate and update the Secret.' });
  }

  return [...issues.values()].sort(
    (a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1) || (b.pods?.length ?? 0) - (a.pods?.length ?? 0) || (ts(b.since) || 0) - (ts(a.since) || 0) || a.id.localeCompare(b.id),
  );
}

/** A ready-to-send question for the AI Assistant about one issue. */
export function issuePrompt(i: Issue): string {
  const t = `${i.target.kind} ${i.target.namespace ? `${i.target.namespace}/` : ''}${i.target.name}`;
  return `Investigate this issue and tell me the root cause and the fix: ${i.title} on ${t}. Detail: ${i.message}.${i.pods?.length ? ` Affected pods: ${i.pods.slice(0, 5).join(', ')}.` : ''} Check its events, logs, recent changes and related objects before answering.`;
}
