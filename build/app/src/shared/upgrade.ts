// Upgrade impact: what breaks when the cluster moves from its current Kubernetes minor version to a target one.
// Pure functions over objects read from the cluster; nothing here talks to the API.
import type { KubeObject } from './types';
import { compareMinor, parseMinor, REMOVED_APIS, type DeprecatedUse, type RemovedApi } from './deprecations';

export type UpgradeSeverity = 'blocker' | 'warning' | 'info';

export interface UpgradeFinding {
  id: string;
  severity: UpgradeSeverity;
  category: 'removed-api' | 'helm' | 'api-calls' | 'kubelet' | 'crd' | 'path';
  title: string;
  detail: string;
  fix: string;
  target?: { apiVersion?: string; kind: string; namespace?: string; name: string };
}

export interface HelmReleaseManifest {
  release: string;
  namespace: string;
  revision?: number;
  chart?: string;
  docs: Array<{ apiVersion?: string; kind?: string; metadata?: { name?: string; namespace?: string } }>;
}

/** A line of the API server's apiserver_requested_deprecated_apis metric: a client really called this API since the server started. */
export interface DeprecatedApiCall {
  group: string;
  version: string;
  resource: string;
  removedRelease?: string;
}

export interface UpgradeInput {
  serverVersion: string;
  target: string;
  /** Live objects (their last-applied configuration and managed fields are checked). */
  deprecated: DeprecatedUse[];
  helm: HelmReleaseManifest[];
  nodes: KubeObject[];
  crds: KubeObject[];
  apiCalls?: DeprecatedApiCall[];
}

export interface UpgradeReport {
  from: string;
  to: string;
  steps: string[];
  /** Removed APIs that disappear in (from, to]. */
  removedOnTheWay: RemovedApi[];
  findings: UpgradeFinding[];
  counts: Record<UpgradeSeverity, number>;
}

const minorStr = (m: [number, number]) => `${m[0]}.${m[1]}`;

/** Minor versions after the current one, up to `count` (for the target picker). */
export function upgradeTargets(serverVersion: string | undefined, count = 4): string[] {
  const m = parseMinor(serverVersion);
  if (!m) return [];
  return Array.from({ length: count }, (_, i) => minorStr([m[0], m[1] + i + 1]));
}

/** Control planes are upgraded one minor version at a time. */
export function upgradeSteps(from: string, to: string): string[] {
  const a = parseMinor(from);
  const b = parseMinor(to);
  if (!a || !b || a[0] !== b[0] || b[1] <= a[1]) return [];
  return Array.from({ length: b[1] - a[1] }, (_, i) => minorStr([a[0], a[1] + i + 1]));
}

/** Kubelets may be this many minor versions older than the API server (3 since 1.28, 2 before). */
export const kubeletSkew = (apiServer: string) => (compareMinor(apiServer, '1.28') >= 0 ? 3 : 2);

/** Parses the API server's Prometheus text output for apiserver_requested_deprecated_apis samples. */
export function parseDeprecatedApiMetric(text: string): DeprecatedApiCall[] {
  const out = new Map<string, DeprecatedApiCall>();
  for (const line of text.split('\n')) {
    if (!line.startsWith('apiserver_requested_deprecated_apis{')) continue;
    const labels: Record<string, string> = {};
    for (const m of line.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[m[1]] = m[2];
    if (!labels.version || !labels.resource) continue;
    const call = { group: labels.group ?? '', version: labels.version, resource: labels.resource, removedRelease: labels.removed_release || undefined };
    out.set(`${call.group}/${call.version}/${call.resource}`, call);
  }
  return [...out.values()].sort((a, b) => `${a.group}/${a.resource}`.localeCompare(`${b.group}/${b.resource}`));
}

const inRange = (removedIn: string, from: string, to: string) => compareMinor(removedIn, from) > 0 && compareMinor(removedIn, to) <= 0;
const already = (removedIn: string, from: string) => compareMinor(removedIn, from) <= 0;
const tName = (t: { kind: string; namespace?: string; name: string }) => `${t.kind} ${t.namespace ? `${t.namespace}/` : ''}${t.name}`;

export function upgradeImpact(input: UpgradeInput): UpgradeReport {
  const from = minorStr(parseMinor(input.serverVersion) ?? [0, 0]);
  const to = minorStr(parseMinor(input.target) ?? [0, 0]);
  const findings: UpgradeFinding[] = [];
  const steps = upgradeSteps(from, to);
  const removedOnTheWay = REMOVED_APIS.filter((r) => inRange(r.removedIn, from, to));

  if (!steps.length) {
    findings.push({ id: 'path:invalid', severity: 'info', category: 'path', title: `${to} is not newer than ${from}`, detail: 'Pick a newer minor version to see what would change.', fix: '' });
  } else if (steps.length > 1) {
    findings.push({ id: 'path:steps', severity: 'info', category: 'path', title: `Upgrade in ${steps.length} steps: ${[from, ...steps].join(' → ')}`, detail: 'The control plane can only move one minor version at a time; each step must finish (including node upgrades as skew requires) before the next.', fix: 'Plan one maintenance window per step, or use your provider’s sequential upgrade.' });
  }

  // Manifests and tools that still write removed versions.
  for (const u of input.deprecated) {
    const gone = already(u.removed.removedIn, from);
    if (!gone && !inRange(u.removed.removedIn, from, to)) continue;
    const where = u.source === 'last-applied' ? 'its kubectl last-applied configuration' : `managed fields${u.manager ? ` written by ${u.manager}` : ''}`;
    findings.push({
      id: `removed-api:${u.target.kind}/${u.target.namespace ?? ''}/${u.target.name}:${u.declared}`,
      severity: gone ? 'warning' : 'blocker',
      category: 'removed-api',
      title: `${tName(u.target)} is still written as ${u.declared}`,
      detail: `${u.declared} ${gone ? `was already removed in ${u.removed.removedIn}; the next apply of the old manifest fails` : `is removed in ${u.removed.removedIn}`} (seen in ${where}). The stored object is converted automatically, but the manifest or tool that writes it will fail.`,
      fix: `Change the manifest or tool to ${u.removed.replacement}, then re-apply it.`,
      target: u.target,
    });
  }

  // Helm keeps the last release manifest; removed kinds in it break `helm upgrade` and `helm rollback`.
  for (const r of input.helm) {
    const bad = r.docs.filter((d) => d.apiVersion && d.kind && REMOVED_APIS.some((x) => `${x.group ? `${x.group}/` : ''}${x.version}` === d.apiVersion && (!x.kinds || x.kinds.includes(d.kind!)) && (already(x.removedIn, from) || inRange(x.removedIn, from, to))));
    if (!bad.length) continue;
    const list = bad.slice(0, 8).map((d) => `${d.kind} ${d.metadata?.name ?? ''} (${d.apiVersion})`).join(', ');
    findings.push({
      id: `helm:${r.namespace}/${r.release}`,
      severity: 'blocker',
      category: 'helm',
      title: `Helm release ${r.namespace}/${r.release} uses removed APIs`,
      detail: `Its stored manifest${r.chart ? ` (chart ${r.chart})` : ''} contains ${list}${bad.length > 8 ? ` and ${bad.length - 8} more` : ''}. Helm cannot upgrade or roll back a release whose stored manifest uses an API version the cluster no longer serves.`,
      fix: 'Upgrade the chart to a version that uses current APIs before the cluster upgrade. If the cluster is already upgraded, rewrite the stored release with the helm mapkubeapis plugin.',
      target: { kind: 'HelmRelease', namespace: r.namespace, name: r.release },
    });
  }

  // Clients that really called deprecated APIs since the API server started.
  for (const c of input.apiCalls ?? []) {
    if (!c.removedRelease || !(already(c.removedRelease, from) || inRange(c.removedRelease, from, to))) continue;
    const gv = `${c.group ? `${c.group}/` : ''}${c.version}`;
    findings.push({
      id: `api-calls:${gv}/${c.resource}`,
      severity: 'blocker',
      category: 'api-calls',
      title: `A client still calls ${c.resource}.${gv}`,
      detail: `The API server counted requests to ${c.resource} in ${gv}, which is removed in ${c.removedRelease}. Those clients (controllers, CI jobs, scripts, operators) will get "not found" errors after the upgrade.`,
      fix: 'Find the caller in the API server audit log (filter on this resource and version) and update it to the replacement version.',
    });
  }

  // Kubelet version skew against the target control plane.
  const skew = kubeletSkew(to);
  for (const n of input.nodes) {
    const kv = n.status?.nodeInfo?.kubeletVersion as string | undefined;
    const m = parseMinor(kv);
    const t = parseMinor(to);
    if (!m || !t) continue;
    const behind = (t[0] - m[0]) * 100 + (t[1] - m[1]);
    if (behind > skew) {
      findings.push({
        id: `kubelet:${n.metadata.name}`,
        severity: 'blocker',
        category: 'kubelet',
        title: `Node ${n.metadata.name} runs kubelet ${kv}`,
        detail: `Kubelet may be at most ${skew} minor versions older than the API server; ${kv} is ${behind} behind ${to}.`,
        fix: `Upgrade or replace this node (kubelet ${minorStr([t[0], t[1] - skew])} or newer) before the control plane reaches ${to}.`,
        target: { apiVersion: 'v1', kind: 'Node', name: n.metadata.name },
      });
    } else if (behind < 0) {
      findings.push({ id: `kubelet:${n.metadata.name}`, severity: 'warning', category: 'kubelet', title: `Node ${n.metadata.name} runs kubelet ${kv}, newer than ${to}`, detail: 'Kubelets must never be newer than the API server.', fix: 'Check how this node was provisioned.', target: { apiVersion: 'v1', kind: 'Node', name: n.metadata.name } });
    }
  }

  // CRDs whose stored versions are no longer served (storage migration was never completed).
  for (const crd of input.crds) {
    const served = new Set<string>((crd.spec?.versions ?? []).filter((v: any) => v?.served).map((v: any) => v.name));
    const known = new Set<string>((crd.spec?.versions ?? []).map((v: any) => v?.name));
    const stale = ((crd.status?.storedVersions ?? []) as string[]).filter((v) => !served.has(v));
    if (stale.length) {
      findings.push({
        id: `crd:${crd.metadata.name}`,
        severity: 'warning',
        category: 'crd',
        title: `CRD ${crd.metadata.name} still lists ${stale.join(', ')} as stored`,
        detail: `${stale.map((v) => (known.has(v) ? `${v} is not served` : `${v} is no longer defined`)).join('; ')}. Objects stored in that version cannot be read once the operator drops it, and the operator’s next upgrade may refuse to install.`,
        fix: 'Rewrite the objects in the current storage version (for example with kube-storage-version-migrator, or by reading and writing each object), then remove the old version from status.storedVersions.',
        target: { apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', name: crd.metadata.name },
      });
    }
    const deprecated = (crd.spec?.versions ?? []).filter((v: any) => v?.served && v?.deprecated && (crd.status?.storedVersions ?? []).includes(v.name));
    for (const v of deprecated) {
      findings.push({ id: `crd:${crd.metadata.name}:${v.name}`, severity: 'info', category: 'crd', title: `CRD ${crd.metadata.name} stores the deprecated version ${v.name}`, detail: v.deprecationWarning ?? 'The operator marked this version deprecated.', fix: 'Migrate objects to the newest served version before upgrading the operator.', target: { apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', name: crd.metadata.name } });
    }
  }

  const rank: Record<UpgradeSeverity, number> = { blocker: 0, warning: 1, info: 2 };
  const unique = [...new Map(findings.map((f) => [f.id, f])).values()].sort((a, b) => rank[a.severity] - rank[b.severity] || a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
  const counts: Record<UpgradeSeverity, number> = { blocker: 0, warning: 0, info: 0 };
  for (const f of unique) counts[f.severity]++;
  return { from, to, steps, removedOnTheWay, findings: unique, counts };
}
