import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanForCompare, collapseRows, diffLines, diffObjects, sideBySide, summarizeChanges } from '../../build/app/src/shared/diff';
import { detectIssues, issuePrompt, podProblems } from '../../build/app/src/shared/issues';
import { certStatus, commonName, daysUntil, fromCertManager, pemBlocks } from '../../build/app/src/shared/certs';
import { compareMinor, deprecatedInManifests, deprecatedUses, findRemoved, parseMinor } from '../../build/app/src/shared/deprecations';
import { AUDIT_RULE_COUNT, IGNORE_ANNOTATION, RULE_FRAMEWORKS, finalizeFindings, runAudit } from '../../build/app/src/shared/audit';
import { runSecurityScan } from '../../build/app/src/shared/security';
import { computeChange, isNoise, matchesQuery, trackedView } from '../../build/app/src/shared/changes';
import { certificateInventory, certsFromSecret } from '../../build/app/src/main/certs';
import { ChangeTracker } from '../../build/app/src/main/changes';
import { addDebugContainer, clusterIssues, listCertificates, ObjectSearch, setImages } from '../../build/app/src/main/insights';
import { KubeRest } from '../../build/app/src/main/kube/rest';
import type { ApiResourceInfo, KubeObject } from '../../build/app/src/shared/types';
import { json, startMockApi, status } from './mock-api';

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup) await c();
  cleanup = [];
});

const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const FIX = join(__dirname, '..', 'fixtures', 'certs');
const pem = (f: string) => readFileSync(join(FIX, f), 'utf8');
const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('line diff', () => {
  it('returns only same lines for equal text', () => {
    expect(diffLines('a\nb', 'a\nb').every((l) => l.op === 'same')).toBe(true);
  });

  it('finds a minimal edit and keeps both line numbers', () => {
    const d = diffLines('a\nb\nc\nd', 'a\nx\nc\nd\ne');
    expect(d.map((l) => `${l.op[0]}${l.text}`)).toEqual(['sa', 'db', 'ax', 'sc', 'sd', 'ae']);
    const del = d.find((l) => l.op === 'del')!;
    const add = d.find((l) => l.op === 'add' && l.text === 'x')!;
    expect(del.a).toBe(2);
    expect(add.b).toBe(2);
  });

  it('applies to any random edit script (round trip)', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let t = 0; t < 50; t++) {
      const a = Array.from({ length: Math.floor(rnd() * 30) }, () => String.fromCharCode(97 + Math.floor(rnd() * 5)));
      const b = Array.from({ length: Math.floor(rnd() * 30) }, () => String.fromCharCode(97 + Math.floor(rnd() * 5)));
      const d = diffLines(a.join('\n'), b.join('\n'));
      expect(d.filter((l) => l.op !== 'add').map((l) => l.text)).toEqual(a);
      expect(d.filter((l) => l.op !== 'del').map((l) => l.text)).toEqual(b);
    }
  });

  it('pairs deletions with additions side by side and collapses unchanged runs', () => {
    const rows = sideBySide(diffLines('1\n2\n3\n4\n5\n6\n7\n8\n9\nold', '1\n2\n3\n4\n5\n6\n7\n8\n9\nnew'));
    const last = rows[rows.length - 1];
    expect(last.left?.text).toBe('old');
    expect(last.right?.text).toBe('new');
    const c = collapseRows(rows, 2);
    expect(c[0]).toBeNull();
    expect(c.filter(Boolean)).toHaveLength(3);
  });
});

describe('object diff', () => {
  it('matches containers by name, not position', () => {
    const a = { spec: { containers: [{ name: 'app', image: 'a:1' }, { name: 'side', image: 's:1' }] } };
    const b = { spec: { containers: [{ name: 'side', image: 's:1' }, { name: 'app', image: 'a:2' }] } };
    expect(diffObjects(a, b)).toEqual([{ path: 'spec.containers[app].image', before: 'a:1', after: 'a:2' }]);
  });

  it('summarises images, replicas, env and data keys first', () => {
    const s = summarizeChanges([
      { path: 'spec.template.spec.containers[app].env[LOG].value', before: 'info', after: 'debug' },
      { path: 'spec.replicas', before: 2, after: 3 },
      { path: 'spec.template.spec.containers[app].image', before: 'a:1', after: 'a:2' },
      { path: 'data.config', before: undefined, after: 'x' },
    ]);
    expect(s).toEqual(['image app: a:1 → a:2', 'env LOG changed', 'replicas 2 → 3', 'added key config']);
  });

  it('removes server bookkeeping before comparing', () => {
    const o: KubeObject = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'x', namespace: 'a', uid: 'u', resourceVersion: '5', managedFields: [{}], creationTimestamp: ago(1) } as any, status: { a: 1 } } as any;
    const c = cleanForCompare(o, { specOnly: true }) as any;
    expect(c.metadata?.uid).toBeUndefined();
    expect(c.metadata?.resourceVersion).toBeUndefined();
    expect(c.metadata?.managedFields).toBeUndefined();
    expect(c.status).toBeUndefined();
  });
});

const owned = (kind: string, name: string) => [{ apiVersion: 'apps/v1', kind, name, uid: `u-${name}`, controller: true }];
const crashPod = (name: string): KubeObject => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name, namespace: 'shop', labels: { app: 'web', 'pod-template-hash': '7d9f8c6b5' }, ownerReferences: owned('ReplicaSet', 'web-7d9f8c6b5'), creationTimestamp: ago(30) },
  spec: { containers: [{ name: 'app', image: 'web:2' }] },
  status: { phase: 'Running', startTime: ago(30), conditions: [{ type: 'Ready', status: 'False' }], containerStatuses: [{ name: 'app', ready: false, restartCount: 7, state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s restarting failed container' } } }] },
});

describe('issues', () => {
  it('groups crash-looping pods under their Deployment and suppresses the duplicate unavailable row', () => {
    const issues = detectIssues(
      {
        pods: [crashPod('web-7d9f8c6b5-a'), crashPod('web-7d9f8c6b5-b')],
        deployments: [{ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' }, spec: { replicas: 2 }, status: { conditions: [{ type: 'Available', status: 'False' }] } }],
        services: [{ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop' }, spec: { selector: { app: 'web' } } }],
      },
      NOW,
    );
    const crash = issues.find((i) => i.reason === 'CrashLoopBackOff')!;
    expect(crash.target).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web' });
    expect(crash.pods).toEqual(['web-7d9f8c6b5-a', 'web-7d9f8c6b5-b']);
    expect(issues.some((i) => i.reason === 'MinimumReplicasUnavailable')).toBe(false);
    expect(issues.find((i) => i.reason === 'NoReadyEndpoints')?.severity).toBe('critical');
    expect(issuePrompt(crash)).toContain('Deployment shop/web');
  });

  it('reports one issue when pods of a workload are in different image pull stages', () => {
    const pull = (name: string, reason: string): KubeObject => ({ ...crashPod(name), status: { phase: 'Pending', containerStatuses: [{ name: 'app', ready: false, restartCount: 0, state: { waiting: { reason, message: 'pull failed' } } }] } });
    const issues = detectIssues({ pods: [pull('web-7d9f8c6b5-a', 'ErrImagePull'), pull('web-7d9f8c6b5-b', 'ImagePullBackOff')] }, NOW);
    const rows = issues.filter((i) => i.title === 'Image cannot be pulled');
    expect(rows).toHaveLength(1);
    expect(rows[0].target.name).toBe('web');
    expect(rows[0].pods).toEqual(['web-7d9f8c6b5-a', 'web-7d9f8c6b5-b']);
  });

  it('reports bad images, unschedulable pods and stuck pending pods but not young ones', () => {
    const p = (name: string, status: any, created = 30): KubeObject => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace: 'a', creationTimestamp: ago(created) }, spec: {}, status });
    expect(podProblems(p('x', { phase: 'Pending', containerStatuses: [{ name: 'c', state: { waiting: { reason: 'ImagePullBackOff' } } }] }), NOW)[0].reason).toBe('ImagePullBackOff');
    expect(podProblems(p('x', { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/3 nodes' }] }), NOW)[0].reason).toBe('Unschedulable');
    expect(podProblems(p('x', { phase: 'Pending' }, 1), NOW)).toEqual([]);
    expect(podProblems(p('x', { phase: 'Succeeded' }), NOW)).toEqual([]);
    expect(podProblems(p('x', { phase: 'Running', containerStatuses: [{ name: 'c', ready: true, restartCount: 1, state: { running: {} }, lastState: { terminated: { reason: 'OOMKilled', finishedAt: ago(5) } } }], conditions: [{ type: 'Ready', status: 'True' }] }), NOW)[0].reason).toBe('OOMKilled');
  });

  it('covers nodes, services without pods, missing ingress backends, PVCs, HPAs and certificates', () => {
    const issues = detectIssues(
      {
        pods: [],
        services: [{ apiVersion: 'v1', kind: 'Service', metadata: { name: 'ghost', namespace: 'a' }, spec: { selector: { app: 'none' } } }],
        ingresses: [{ apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { name: 'i', namespace: 'a' }, spec: { rules: [{ http: { paths: [{ backend: { service: { name: 'missing' } } }] } }] } }],
        pvcs: [{ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'data', namespace: 'a', creationTimestamp: ago(60) }, spec: {}, status: { phase: 'Pending' } }],
        nodes: [{ apiVersion: 'v1', kind: 'Node', metadata: { name: 'n1' }, status: { conditions: [{ type: 'Ready', status: 'Unknown' }, { type: 'DiskPressure', status: 'True' }] } }],
        hpas: [{ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: { name: 'h', namespace: 'a' }, status: { conditions: [{ type: 'ScalingActive', status: 'False', reason: 'FailedGetResourceMetric' }] } }],
        certificates: [
          { namespace: 'a', secret: 'tls', key: 'tls.crt', index: 0, subject: 'shop.example.com', issuer: 'x', sans: [], notBefore: ago(1000), notAfter: ago(-60 * 24 * 3), daysLeft: 3, isCA: false, selfSigned: false, fingerprint: 'f', usedBy: ['a/i'] },
          { namespace: 'a', secret: 'ca', key: 'ca.crt', index: 0, subject: 'ca', issuer: 'ca', sans: [], notBefore: ago(1000), notAfter: ago(-60), daysLeft: 0, isCA: true, selfSigned: true, fingerprint: 'g', usedBy: [] },
        ],
      },
      NOW,
    );
    const reasons = issues.map((i) => i.reason);
    expect(reasons).toEqual(expect.arrayContaining(['NoEndpoints', 'MissingBackend', 'Pending', 'NodeNotReady', 'DiskPressure', 'FailedGetResourceMetric', 'CertificateExpiring']));
    expect(issues.filter((i) => i.reason.startsWith('Certificate'))).toHaveLength(1);
    expect(issues[0].severity).toBe('critical');
  });

  it('reports only the newest failed run of a CronJob', () => {
    const job = (name: string, min: number): KubeObject => ({ apiVersion: 'batch/v1', kind: 'Job', metadata: { name, namespace: 'a', creationTimestamp: ago(min), ownerReferences: [{ apiVersion: 'batch/v1', kind: 'CronJob', name: 'nightly', uid: 'c', controller: true }] }, status: { conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', lastTransitionTime: ago(min - 1) }] } });
    const issues = detectIssues({ pods: [], jobs: [job('nightly-1', 120), job('nightly-2', 30)] }, NOW);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('nightly-2');
    expect(issues[0].target.kind).toBe('CronJob');
  });
});

describe('certificates', () => {
  it('parses leaf and CA certificates from a TLS Secret and never the key', () => {
    const secret: KubeObject = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'shop-tls', namespace: 'shop' }, type: 'kubernetes.io/tls', data: { 'tls.crt': b64(pem('leaf.pem') + pem('ca.pem')), 'tls.key': b64('-----BEGIN CERTIFICATE-----\nnot really\n-----END CERTIFICATE-----') } } as any;
    const certs = certsFromSecret(secret, NOW);
    expect(certs).toHaveLength(2);
    expect(certs[0]).toMatchObject({ subject: 'shop.example.com', sans: ['shop.example.com', 'www.shop.example.com'], isCA: false, key: 'tls.crt', index: 0 });
    expect(certs[1]).toMatchObject({ subject: 'K8sConsole Test CA', isCA: true, selfSigned: true });
    expect(certs.every((c) => c.key === 'tls.crt')).toBe(true);
    expect(certs[0].daysLeft).toBeGreaterThan(3000);
  });

  it('joins Ingress users and cert-manager owners and sorts by expiry', () => {
    const secrets = [
      { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'long', namespace: 'a' }, type: 'kubernetes.io/tls', data: { 'tls.crt': b64(pem('leaf.pem')) } },
      { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'short', namespace: 'a' }, type: 'kubernetes.io/tls', data: { 'tls.crt': b64(pem('short.pem')) } },
      { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'junk', namespace: 'a' }, type: 'Opaque', data: { 'x.crt': b64('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----') } },
    ] as any[];
    const ingresses = [{ apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { name: 'web', namespace: 'a' }, spec: { tls: [{ secretName: 'short' }] } }] as any[];
    const cm = [{ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: 'short-cert', namespace: 'a' }, spec: { secretName: 'short', dnsNames: ['expiring.example.com'], issuerRef: { name: 'le', kind: 'ClusterIssuer' } }, status: { conditions: [{ type: 'Ready', status: 'True' }], notAfter: '2026-12-04T00:00:00Z' } }] as any[];
    const r = certificateInventory(secrets, ingresses, cm, NOW);
    expect(r.certificates.map((c) => c.secret)).toEqual(['short', 'long']);
    expect(r.certificates[0]).toMatchObject({ usedBy: ['a/web'], managedBy: 'short-cert' });
    expect(certStatus(r.certificates[0].daysLeft)).toBe('critical');
    expect(r.certManager[0]).toMatchObject({ name: 'short-cert', secretName: 'short' });
  });

  it('has small helpers that behave', () => {
    expect(certStatus(-1)).toBe('expired');
    expect(certStatus(20)).toBe('warning');
    expect(certStatus(90)).toBe('ok');
    expect(daysUntil(new Date(NOW + 36 * 3600_000).toISOString(), NOW)).toBe(1);
    expect(commonName('C=GB\nO=Acme\nCN=api.acme.test')).toBe('api.acme.test');
    expect(pemBlocks(pem('leaf.pem') + 'garbage' + pem('ca.pem'))).toHaveLength(2);
    expect(fromCertManager({ metadata: { name: 'c', namespace: 'n' }, spec: { secretName: 's' }, status: {} }).name).toBe('c');
  });
});

describe('removed APIs', () => {
  it('knows the removal versions', () => {
    expect(findRemoved('extensions/v1beta1', 'Ingress')?.removedIn).toBe('1.22');
    expect(findRemoved('batch/v1beta1', 'CronJob')?.removedIn).toBe('1.25');
    expect(findRemoved('apps/v1', 'Deployment')).toBeNull();
    expect(parseMinor('v1.29.3+k3s1')).toEqual([1, 29]);
    expect(compareMinor('v1.30.1', '1.25')).toBeGreaterThan(0);
    expect(compareMinor('1.22', '1.25')).toBeLessThan(0);
  });

  it('finds old versions in last-applied config and managed fields', () => {
    const o: KubeObject = {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'Ingress',
      metadata: {
        name: 'web',
        namespace: 'a',
        annotations: { 'kubectl.kubernetes.io/last-applied-configuration': JSON.stringify({ apiVersion: 'networking.k8s.io/v1beta1', kind: 'Ingress' }) },
        managedFields: [{ manager: 'old-tool', apiVersion: 'extensions/v1beta1' }, { manager: 'kubectl', apiVersion: 'networking.k8s.io/v1beta1' }] as any,
      },
    };
    const uses = deprecatedUses([o]);
    expect(uses.map((u) => `${u.source}:${u.declared}`)).toEqual(['last-applied:networking.k8s.io/v1beta1', 'managed-fields:extensions/v1beta1']);
    expect(deprecatedInManifests([{ apiVersion: 'policy/v1beta1', kind: 'PodDisruptionBudget', metadata: { name: 'p' } }], 'helm:shop/web')[0].manager).toBe('helm:shop/web');
  });
});

describe('cluster audit', () => {
  const created = ago(60 * 48);
  const dep = (name: string, replicas: number, extra: any = {}): KubeObject => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace: 'shop', creationTimestamp: created, ...extra.metadata }, spec: { replicas, selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: 'c', image: 'x:1' }], ...extra.podSpec } } } });

  it('reports reliability, efficiency, RBAC, network and removed-API findings with framework labels', () => {
    const findings = runAudit(
      {
        workloads: [dep('one', 1, { podSpec: { volumes: [{ name: 's', hostPath: { path: '/var/run/docker.sock' } }] } }), dep('two', 2, { metadata: { annotations: { 'kubectl.kubernetes.io/last-applied-configuration': JSON.stringify({ apiVersion: 'extensions/v1beta1' }) } } })],
        roles: [{ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'ops', namespace: 'shop' }, rules: [{ apiGroups: [''], resources: ['pods/exec'], verbs: ['create'] }, { apiGroups: ['rbac.authorization.k8s.io'], resources: ['roles'], verbs: ['bind'] }] } as any],
        bindings: [{ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'oops' }, roleRef: { kind: 'ClusterRole', name: 'view' }, subjects: [{ kind: 'Group', name: 'system:unauthenticated' }] } as any],
        services: [{ apiVersion: 'v1', kind: 'Service', metadata: { name: 'lb', namespace: 'shop' }, spec: { type: 'LoadBalancer' } }],
        configMaps: [{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'leftover', namespace: 'shop', creationTimestamp: created }, data: { db_password: 'hunter2hunter2' } } as any],
        pvs: [{ apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'pv1' }, status: { phase: 'Released' } }],
        ingresses: [{ apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { name: 'web', namespace: 'shop' }, spec: {} }],
        serverVersion: 'v1.30.2',
      },
      NOW,
    );
    const rules = new Set(findings.map((f) => f.rule));
    for (const r of ['runtime-socket-mount', 'single-replica', 'no-pdb', 'no-spread', 'rbac-pod-exec', 'rbac-escalate', 'anonymous-binding', 'lb-open-source-ranges', 'ingress-no-tls', 'secret-in-configmap', 'orphan-configmap', 'released-pv', 'deprecated-api']) expect(rules, r).toContain(r);
    const dep2 = findings.find((f) => f.rule === 'deprecated-api')!;
    expect(dep2.severity).toBe('high');
    expect(dep2.detail).toContain('no longer served');
    expect(new Set(findings.map((f) => f.id)).size).toBe(findings.length);
    expect(Object.keys(RULE_FRAMEWORKS).length).toBeGreaterThan(10);
  });

  it('flags a PDB that blocks drains and skips young objects', () => {
    const f = runAudit(
      {
        workloads: [dep('api', 2, { podSpec: { topologySpreadConstraints: [{}] } })],
        roles: [],
        bindings: [],
        services: [],
        pdbs: [{ apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: { name: 'api', namespace: 'shop' }, spec: { minAvailable: 2, selector: { matchLabels: { app: 'api' } } } }],
        configMaps: [{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'fresh', namespace: 'shop', creationTimestamp: ago(5) }, data: {} } as any],
      },
      NOW,
    );
    expect(f.map((x) => x.rule)).toEqual(['pdb-blocks-drain']);
  });

  it('honours the ignore annotation on objects and namespaces', () => {
    const w = dep('one', 1, { metadata: { annotations: { [IGNORE_ANNOTATION]: 'single-replica' } } });
    const raw = runAudit({ workloads: [w], roles: [], bindings: [], services: [] }, NOW);
    expect(raw.some((x) => x.rule === 'single-replica')).toBe(true);
    expect(finalizeFindings(raw, [w], []).some((x) => x.rule === 'single-replica')).toBe(false);
    expect(finalizeFindings(raw, [], [{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop', annotations: { [IGNORE_ANNOTATION]: '*' } } }])).toEqual([]);
  });

  it('keeps the security score about security and counts every category', () => {
    const base = { workloads: [dep('one', 1)], roles: [], bindings: [], namespaces: [], networkPolicies: [], services: [] };
    const withAudit = runSecurityScan(base, NOW);
    const without = runSecurityScan({ ...base, audit: false }, NOW);
    expect(withAudit.findings.some((f) => f.category === 'reliability')).toBe(true);
    expect(without.findings.some((f) => f.category === 'reliability')).toBe(false);
    expect(withAudit.score).toBe(without.score);
    expect(withAudit.categories?.reliability).toBeGreaterThan(0);
    expect(AUDIT_RULE_COUNT).toBeGreaterThanOrEqual(50);
  });
});

describe('change history', () => {
  const hash = (s: string) => `h${s.length}`;
  const deploy = (replicas: number, image = 'web:1', manager = 'kubectl-client-side-apply'): KubeObject => ({
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: 'web', namespace: 'shop', resourceVersion: String(replicas), managedFields: [{ manager, time: ago(1) }] as any, annotations: { 'deployment.kubernetes.io/revision': String(replicas) } },
    spec: { replicas, template: { spec: { containers: [{ name: 'app', image }] } } },
    status: { readyReplicas: replicas },
  });

  it('hashes Secret values and ignores bookkeeping annotations and status', () => {
    const v = trackedView({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 's', namespace: 'a' }, type: 'Opaque', data: { password: 'c2VjcmV0' } } as any, hash) as any;
    expect(v.data.password).toBe('sha256:h8');
    expect(JSON.stringify(v)).not.toContain('c2VjcmV0');
    const d = trackedView(deploy(1), hash) as any;
    expect(d.metadata.annotations).toEqual({});
    expect(d.status).toBeUndefined();
    expect(isNoise({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kube-root-ca.crt', namespace: 'a' } })).toBe(true);
  });

  it('records a scale as one change and ignores status-only updates', () => {
    const t = new ChangeTracker({} as KubeRest, [], { now: () => NOW });
    t.onEvent('Deployment', { type: 'SNAPSHOT', items: [deploy(2)] } as any);
    expect(t.list()).toEqual([]);
    t.onEvent('Deployment', { type: 'MODIFIED', object: { ...deploy(2), status: { readyReplicas: 1 } } } as any);
    expect(t.list()).toEqual([]);
    t.onEvent('Deployment', { type: 'MODIFIED', object: deploy(3, 'web:1', 'k8sconsole') } as any);
    t.onEvent('Deployment', { type: 'MODIFIED', object: deploy(3, 'web:2', 'helm') } as any);
    const list = t.list();
    expect(list.map((r) => r.summary[0])).toEqual(['image app: web:1 → web:2', 'replicas 2 → 3']);
    expect(list[1].actor).toBe('k8sconsole');
    expect(t.list({ search: 'helm' })).toHaveLength(1);
    t.onEvent('Deployment', { type: 'DELETED', object: deploy(3) } as any);
    expect(t.list()[0].type).toBe('DELETED');
  });

  it('reports what changed while a watch was down after a relist', () => {
    const t = new ChangeTracker({} as KubeRest, [], { now: () => NOW });
    const cm = (name: string, v: string): KubeObject => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace: 'a' }, data: { k: v } } as any);
    t.onEvent('ConfigMap', { type: 'SNAPSHOT', items: [cm('one', '1'), cm('two', '1')] } as any);
    t.onEvent('ConfigMap', { type: 'SNAPSHOT', items: [cm('one', '2'), cm('three', '1')] } as any);
    const types = t.list().map((r) => `${r.type}:${r.name}`).sort();
    expect(types).toEqual(['ADDED:three', 'DELETED:two', 'MODIFIED:one']);
    expect(t.status().count).toBe(3);
  });

  it('names the tool that changed the object, not the controller that updated its status', async () => {
    const { lastManager } = await import('../../build/app/src/shared/changes');
    const o = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'w', managedFields: [
      { manager: 'kubectl-client-side-apply', operation: 'Update', time: '2026-12-01T10:00:00Z' },
      { manager: 'k8sconsole', operation: 'Update', subresource: 'scale', time: '2026-12-01T11:00:00Z' },
      { manager: 'kube-controller-manager', operation: 'Update', subresource: 'status', time: '2026-12-01T11:00:01Z' },
    ] } } as any;
    expect(lastManager(o)).toBe('k8sconsole');
  });

  it('caps history and filters queries', () => {
    const t = new ChangeTracker({} as KubeRest, [], { now: () => NOW, max: 3 });
    t.onEvent('Deployment', { type: 'SNAPSHOT', items: [] } as any);
    for (let i = 1; i <= 5; i++) t.onEvent('Deployment', { type: 'MODIFIED', object: deploy(i) } as any);
    expect(t.list()).toHaveLength(3);
    const r = computeChange('ADDED', undefined, {}, deploy(1), 1, NOW)!;
    expect(matchesQuery(r, { namespace: 'shop', kind: 'Deployment' })).toBe(true);
    expect(matchesQuery(r, { namespace: 'other' })).toBe(false);
    expect(matchesQuery(r, { since: NOW + 1 })).toBe(false);
  });
});

const DISCOVERY: ApiResourceInfo[] = [
  { group: '', version: 'v1', apiVersion: 'v1', kind: 'Pod', plural: 'pods', namespaced: true, verbs: ['list', 'get', 'watch'] },
  { group: '', version: 'v1', apiVersion: 'v1', kind: 'Secret', plural: 'secrets', namespaced: true, verbs: ['list', 'get', 'watch'] },
  { group: '', version: 'v1', apiVersion: 'v1', kind: 'Service', plural: 'services', namespaced: true, verbs: ['list', 'watch'] },
  { group: 'apps', version: 'v1', apiVersion: 'apps/v1', kind: 'Deployment', plural: 'deployments', namespaced: true, verbs: ['list', 'watch', 'patch'] },
  { group: 'networking.k8s.io', version: 'v1', apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', plural: 'ingresses', namespaced: true, verbs: ['list'] },
  { group: '', version: 'v1', apiVersion: 'v1', kind: 'Node', plural: 'nodes', namespaced: false, verbs: ['list'] },
];

describe('set image and debug container', () => {
  const DEP = { apiVersion: 'apps/v1', kind: 'Deployment', plural: 'deployments', namespaced: true };

  it('patches only the named containers, with dry run', async () => {
    const api = await startMockApi((_r, res) => json(res, 200, {}));
    cleanup.push(api.close);
    await setImages(new KubeRest(api.kc), DEP, 'shop', 'web', [{ container: 'app', image: 'web:2' }, { container: 'init', image: 'busybox:1.37', init: true }], true);
    const r = api.requests[0];
    expect(r.method).toBe('PATCH');
    expect(r.url.pathname).toBe('/apis/apps/v1/namespaces/shop/deployments/web');
    expect(r.url.searchParams.get('dryRun')).toBe('All');
    expect(r.url.searchParams.get('fieldManager')).toBe('k8sconsole');
    expect(r.headers['content-type']).toBe('application/strategic-merge-patch+json');
    expect(JSON.parse(r.body)).toEqual({ spec: { template: { spec: { containers: [{ name: 'app', image: 'web:2' }], initContainers: [{ name: 'init', image: 'busybox:1.37' }] } } } });
  });

  it('uses the job template for CronJobs and rejects bad input before any request', async () => {
    const api = await startMockApi((_r, res) => json(res, 200, {}));
    cleanup.push(api.close);
    const rest = new KubeRest(api.kc);
    await setImages(rest, { apiVersion: 'batch/v1', kind: 'CronJob', plural: 'cronjobs', namespaced: true }, 'a', 'nightly', [{ container: 'job', image: 'tool:3' }], false);
    expect(JSON.parse(api.requests[0].body).spec.jobTemplate.spec.template.spec.containers[0].image).toBe('tool:3');
    expect(api.requests[0].url.searchParams.has('dryRun')).toBe(false);
    await expect(setImages(rest, DEP, 'a', 'b', [{ container: 'x', image: 'bad image;rm' }], false)).rejects.toThrow(/Invalid image/);
    await expect(setImages(rest, DEP, 'a', 'b', [{ container: 'X_bad', image: 'nginx' }], false)).rejects.toThrow(/container/);
    await expect(setImages(rest, DEP, 'a', 'b', [], false)).rejects.toThrow();
    await expect(setImages(rest, { apiVersion: 'v1', kind: 'Pod', plural: 'pods', namespaced: true }, 'a', 'b', [{ container: 'x', image: 'nginx' }], false)).rejects.toThrow();
    expect(api.requests).toHaveLength(1);
  });

  it('adds an ephemeral container and waits until it runs', async () => {
    let name = '';
    let polls = 0;
    const api = await startMockApi((r, res) => {
      if (r.method === 'PATCH') {
        name = JSON.parse(r.body).spec.ephemeralContainers[0].name;
        return json(res, 200, {});
      }
      polls++;
      json(res, 200, { status: { ephemeralContainerStatuses: [{ name, state: polls < 2 ? { waiting: { reason: 'ContainerCreating' } } : { running: {} } }] } });
    });
    cleanup.push(api.close);
    const r = await addDebugContainer(new KubeRest(api.kc), 'shop', 'web-1', { image: 'busybox:1.37', target: 'app', sleep: async () => {} });
    expect(r.container).toMatch(/^debugger-[0-9a-f]{6}$/);
    const patch = api.requests[0];
    expect(patch.url.pathname).toBe('/api/v1/namespaces/shop/pods/web-1/ephemeralcontainers');
    expect(JSON.parse(patch.body).spec.ephemeralContainers[0]).toMatchObject({ image: 'busybox:1.37', targetContainerName: 'app', stdin: true, tty: true });
    expect(polls).toBe(2);
  });

  it('explains image failures and old clusters', async () => {
    const api = await startMockApi((r, res) => {
      if (r.method === 'PATCH') return json(res, 200, {});
      json(res, 200, { status: { ephemeralContainerStatuses: [{ name: JSON.parse(api.requests[0].body).spec.ephemeralContainers[0].name, state: { waiting: { reason: 'ErrImagePull', message: 'not found' } } }] } });
    });
    cleanup.push(api.close);
    await expect(addDebugContainer(new KubeRest(api.kc), 'a', 'p', { image: 'nope:0', sleep: async () => {} })).rejects.toThrow(/ErrImagePull \(not found\)/);
    const old = await startMockApi((_r, res) => status(res, 404, 'the server could not find the requested resource', 'NotFound'));
    cleanup.push(old.close);
    await expect(addDebugContainer(new KubeRest(old.kc), 'a', 'p', { image: 'busybox' })).rejects.toThrow(/1\.25/);
    await expect(addDebugContainer(new KubeRest(old.kc), 'a', 'p', { image: 'busybox', target: 'Bad Name' })).rejects.toThrow(/target/);
  });
});

describe('cluster reads', () => {
  it('builds the issue list from a cluster and notes forbidden kinds', async () => {
    const api = await startMockApi((r, res) => {
      if (r.url.pathname.endsWith('/pods')) return json(res, 200, { items: [crashPod('web-7d9f8c6b5-a')] });
      if (r.url.pathname.endsWith('/nodes')) return status(res, 403, 'forbidden', 'Forbidden');
      json(res, 200, { items: [] });
    });
    cleanup.push(api.close);
    const r = await clusterIssues(new KubeRest(api.kc), DISCOVERY, undefined, { gitops: async () => { throw new Error('boom'); } });
    expect(r.issues.map((i) => i.reason)).toEqual(['CrashLoopBackOff']);
    expect(r.notes.join(' ')).toMatch(/GitOps: boom/);
    expect(r.notes.some((n) => /Node/.test(n))).toBe(true);
  });

  it('lists certificates without returning Secret data, and copes with forbidden Secrets', async () => {
    const api = await startMockApi((r, res) => {
      if (r.url.pathname.endsWith('/secrets')) return json(res, 200, { items: [{ metadata: { name: 'shop-tls', namespace: 'shop' }, type: 'kubernetes.io/tls', data: { 'tls.crt': b64(pem('leaf.pem')), 'tls.key': b64('PRIVATE-KEY-MATERIAL') } }] });
      json(res, 200, { items: [] });
    });
    cleanup.push(api.close);
    const r = await listCertificates(new KubeRest(api.kc), DISCOVERY, 'shop');
    expect(r.certificates).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain('PRIVATE-KEY-MATERIAL');
    expect(JSON.stringify(r)).not.toContain('BEGIN CERTIFICATE');
    expect(api.requests[0].url.pathname).toBe('/api/v1/namespaces/shop/secrets');

    const denied = await startMockApi((_r, res) => status(res, 403, 'forbidden', 'Forbidden'));
    cleanup.push(denied.close);
    const d = await listCertificates(new KubeRest(denied.kc), DISCOVERY);
    expect(d.certificates).toEqual([]);
    expect(d.notes.join(' ')).toMatch(/not permitted/);
  });

  it('searches object names, best match first, with a short cache', async () => {
    const api = await startMockApi((r, res) => {
      if (r.url.pathname.endsWith('/pods')) return json(res, 200, { items: [{ metadata: { name: 'web-abc', namespace: 'a' } }, { metadata: { name: 'api', namespace: 'a' } }] });
      if (r.url.pathname.endsWith('/deployments')) return json(res, 200, { items: [{ metadata: { name: 'web', namespace: 'a' } }] });
      if (r.url.pathname.endsWith('/services')) return json(res, 200, { items: [{ metadata: { name: 'my-web', namespace: 'a' } }] });
      json(res, 200, { items: [] });
    });
    cleanup.push(api.close);
    const rest = new KubeRest(api.kc);
    const s = new ObjectSearch(() => rest, () => DISCOVERY);
    const hits = await s.search('WEB');
    expect(hits.map((h) => `${h.kind}/${h.name}`)).toEqual(['Deployment/web', 'Pod/web-abc', 'Service/my-web']);
    const n = api.requests.length;
    await s.search('api');
    expect(api.requests.length).toBe(n);
    expect(await s.search('   ')).toEqual([]);
  });
});

describe('settings and assistant tools for v1.5', () => {
  it('sanitizes the change tracking and debug image settings', async () => {
    const { sanitizeSettings } = await import('../../build/app/src/main/settings');
    expect(sanitizeSettings({}).changeTracking).toBe(true);
    expect(sanitizeSettings({}).debugImage).toBe('busybox:1.37');
    expect(sanitizeSettings({ changeTracking: false, debugImage: 'nicolaka/netshoot:v0.13' })).toMatchObject({ changeTracking: false, debugImage: 'nicolaka/netshoot:v0.13' });
    expect(sanitizeSettings({ changeTracking: 'no', debugImage: 'bad image; rm -rf' })).toMatchObject({ changeTracking: true, debugImage: 'busybox:1.37' });
  });

  it('validates and routes the new read-only tools', async () => {
    const { READ_ONLY_TOOLS, runAssistantTool, validateToolInput } = await import('../../build/app/src/main/assistant');
    for (const t of ['cluster_issues', 'recent_changes', 'list_certificates']) expect(READ_ONLY_TOOLS.map((x) => x.name)).toContain(t);
    expect(validateToolInput('cluster_issues', {})).toBeNull();
    expect(validateToolInput('recent_changes', { minutes: -1 })).toMatch(/minutes/);
    expect(validateToolInput('recent_changes', { kind: 5 })).toMatch(/kind/);
    expect(validateToolInput('list_certificates', { namespace: 7 })).toMatch(/namespace/);
    const seen: unknown[] = [];
    const host: any = {
      platform: {
        gitops: async () => ({}),
        cost: async () => ({}),
        images: async () => ({}),
        issues: async (ns?: string) => ({ ns }),
        changes: async (q: unknown) => (seen.push(q), { changes: [] }),
        certificates: async () => ({ certificates: [] }),
      },
    };
    expect(JSON.parse(await runAssistantTool(host, 'cluster_issues', { namespace: 'shop' }))).toEqual({ ns: 'shop' });
    await runAssistantTool(host, 'recent_changes', { kind: 'Deployment', minutes: 10 });
    expect(seen[0]).toMatchObject({ kind: 'Deployment' });
    expect((seen[0] as any).since).toBeGreaterThan(Date.now() - 11 * 60_000);
    await expect(runAssistantTool({} as any, 'list_certificates', {})).rejects.toThrow(/Not available/);
  });
});

describe('assistant redaction of recorded changes', () => {
  it('never passes credential-like env values to the assistant or MCP clients', async () => {
    const { redactChangeForAssistant } = await import('../../build/app/src/main/features');
    expect(redactChangeForAssistant({ path: 'spec.template.spec.containers[app].env[DB_PASSWORD].value', before: 'old-pass', after: 'new-pass' })).toEqual({ path: 'spec.template.spec.containers[app].env[DB_PASSWORD].value', before: '<redacted>', after: '<redacted>' });
    expect(redactChangeForAssistant({ path: 'spec.template.spec.containers[app].env[API_TOKEN]', after: { name: 'API_TOKEN', value: 'tok' } }).after).toEqual({ name: 'API_TOKEN', value: '<redacted>' });
    expect(redactChangeForAssistant({ path: 'spec.template.spec.containers[app].env', after: [{ name: 'SECRET_KEY', value: 'x' }, { name: 'LOG', value: 'debug' }] }).after).toEqual([{ name: 'SECRET_KEY', value: '<redacted>' }, { name: 'LOG', value: 'debug' }]);
    expect(redactChangeForAssistant({ path: 'spec.template.spec.containers[app]', after: { name: 'app', env: [{ name: 'PASSWORD', value: 'p' }] } }).after).toEqual({ name: 'app', env: [{ name: 'PASSWORD', value: '<redacted>' }] });
    expect(redactChangeForAssistant({ path: 'spec.template.spec.containers[app].env[LOG].value', before: 'info', after: 'debug' }).after).toBe('debug');
    expect(redactChangeForAssistant({ path: 'spec.replicas', before: 2, after: 3 })).toEqual({ path: 'spec.replicas', before: 2, after: 3 });
  });
});
