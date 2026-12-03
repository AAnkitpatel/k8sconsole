import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { vulnsByCve, vulnsByFix, type ImageScan, type ImageUse } from '../../build/app/src/shared/images';
import { kubeletSkew, parseDeprecatedApiMetric, upgradeImpact, upgradeSteps, upgradeTargets } from '../../build/app/src/shared/upgrade';
import { deprecatedUses } from '../../build/app/src/shared/deprecations';
import { checkNetworkPath, cidrContains, matchesSelector, serviceTargetPort } from '../../build/app/src/shared/netpath';
import { decodeHelmRelease } from '../../build/app/src/main/upgrade';
import { validateNetPath } from '../../build/app/src/main/netpath';
import { READ_ONLY_TOOLS, runAssistantTool, validateToolInput, type AssistantToolHost } from '../../build/app/src/main/assistant';
import type { KubeObject } from '../../build/app/src/shared/types';

const scan = (image: string, vulns: ImageScan['vulns']): ImageScan => ({ image, source: 'trivy', counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 }, fixable: 0, vulns });

describe('vulnerabilities by CVE and by fix', () => {
  const rows: Array<ImageUse & { scan?: ImageScan }> = [
    {
      image: 'shop/api:1',
      usedBy: ['shop/Deployment/api'],
      scan: scan('shop/api:1', [
        { id: 'CVE-1', pkg: 'openssl', installed: '3.0.1', fixed: '3.0.9', severity: 'CRITICAL', score: 9.8, title: 'bad ssl' },
        { id: 'CVE-2', pkg: 'openssl', installed: '3.0.1', fixed: '3.0.7, 3.0.9', severity: 'HIGH' },
        { id: 'CVE-3', pkg: 'zlib', installed: '1.2', severity: 'MEDIUM' },
      ]),
    },
    {
      image: 'shop/web:2',
      usedBy: ['shop/Deployment/web', 'shop/Deployment/web-canary'],
      scan: scan('shop/web:2', [
        { id: 'CVE-1', pkg: 'openssl', installed: '3.0.2', fixed: '3.0.9', severity: 'HIGH', score: 7.5 },
        { id: 'CVE-4', pkg: 'curl', installed: '8.0', fixed: '8.5', severity: 'LOW' },
      ]),
    },
    { image: 'unscanned:1', usedBy: ['x/Pod/y'] },
  ];

  it('groups by vulnerability with the worst severity, all images and workloads', () => {
    const c = vulnsByCve(rows);
    expect(c.map((x) => x.id)).toEqual(['CVE-1', 'CVE-2', 'CVE-3', 'CVE-4']);
    const one = c[0];
    expect(one.severity).toBe('CRITICAL');
    expect(one.score).toBe(9.8);
    expect(one.images).toEqual(['shop/api:1', 'shop/web:2']);
    expect(one.usedBy).toEqual(['shop/Deployment/api', 'shop/Deployment/web', 'shop/Deployment/web-canary']);
    expect(one.hits).toHaveLength(2);
    expect(one.fixable).toBe(true);
    expect(c.find((x) => x.id === 'CVE-3')!.fixable).toBe(false);
  });

  it('groups fixable vulnerabilities by package and ranks by impact', () => {
    const f = vulnsByFix(rows);
    expect(f.map((x) => x.pkg)).toEqual(['openssl', 'curl']);
    const ssl = f[0];
    expect(ssl.ids).toEqual(['CVE-1', 'CVE-2']);
    expect(ssl.fixTo).toEqual(['3.0.7', '3.0.9']);
    expect(ssl.installed).toEqual(['3.0.1', '3.0.2']);
    expect(ssl.counts.CRITICAL).toBe(1);
    expect(ssl.counts.HIGH).toBe(1);
    expect(ssl.severity).toBe('CRITICAL');
    expect(ssl.images).toEqual(['shop/api:1', 'shop/web:2']);
    // zlib has no fixed version, so it is not an upgrade.
    expect(f.some((x) => x.pkg === 'zlib')).toBe(false);
  });

  it('handles no scans', () => {
    expect(vulnsByCve([{ image: 'a', usedBy: [] }])).toEqual([]);
    expect(vulnsByFix([])).toEqual([]);
  });
});

describe('upgrade impact', () => {
  const lastApplied = (apiVersion: string, kind: string, name: string, ns = 'shop'): KubeObject => ({
    apiVersion: 'autoscaling/v2',
    kind,
    metadata: { name, namespace: ns, annotations: { 'kubectl.kubernetes.io/last-applied-configuration': JSON.stringify({ apiVersion, kind }) } },
  });
  const node = (name: string, v: string): KubeObject => ({ apiVersion: 'v1', kind: 'Node', metadata: { name }, status: { nodeInfo: { kubeletVersion: v } } });

  it('offers targets and steps one minor at a time', () => {
    expect(upgradeTargets('v1.30.4+k3s1', 3)).toEqual(['1.31', '1.32', '1.33']);
    expect(upgradeTargets(undefined)).toEqual([]);
    expect(upgradeSteps('1.30', '1.33')).toEqual(['1.31', '1.32', '1.33']);
    expect(upgradeSteps('1.30', '1.30')).toEqual([]);
    expect(kubeletSkew('1.27')).toBe(2);
    expect(kubeletSkew('1.31')).toBe(3);
  });

  it('flags removed APIs on the way as blockers and already-removed ones as warnings', () => {
    const objects = [lastApplied('autoscaling/v2beta2', 'HorizontalPodAutoscaler', 'hpa'), lastApplied('flowcontrol.apiserver.k8s.io/v1beta3', 'FlowSchema', 'fs'), lastApplied('autoscaling/v2', 'HorizontalPodAutoscaler', 'fine')];
    const r = upgradeImpact({ serverVersion: 'v1.30.2', target: '1.32', deprecated: deprecatedUses(objects), helm: [], nodes: [], crds: [] });
    const fs = r.findings.find((f) => f.title.includes('FlowSchema'))!;
    expect(fs.severity).toBe('blocker');
    expect(fs.fix).toContain('flowcontrol.apiserver.k8s.io/v1');
    const hpa = r.findings.find((f) => f.title.includes('hpa'))!;
    expect(hpa.severity).toBe('warning');
    expect(r.findings.some((f) => f.title.includes('fine'))).toBe(false);
    expect(r.removedOnTheWay.map((x) => x.version)).toContain('v1beta3');
    expect(r.steps).toEqual(['1.31', '1.32']);
    expect(r.findings.some((f) => f.category === 'path' && f.title.includes('2 steps'))).toBe(true);
    expect(r.counts.blocker).toBe(1);
  });

  it('flags Helm releases, API clients, kubelet skew and stale CRD stored versions', () => {
    const r = upgradeImpact({
      serverVersion: '1.31.0',
      target: '1.32',
      deprecated: [],
      helm: [
        { release: 'old', namespace: 'apps', chart: 'old-1.0.0', docs: [{ apiVersion: 'flowcontrol.apiserver.k8s.io/v1beta3', kind: 'FlowSchema', metadata: { name: 'x' } }, { apiVersion: 'v1', kind: 'Service', metadata: { name: 's' } }] },
        { release: 'new', namespace: 'apps', docs: [{ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'd' } }] },
      ],
      nodes: [node('n-ok', 'v1.30.1'), node('n-old', 'v1.28.9'), node('n-ancient', 'v1.27.0')],
      crds: [
        { apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', metadata: { name: 'widgets.example.com' }, spec: { versions: [{ name: 'v1', served: true, storage: true }, { name: 'v1alpha1', served: false }] }, status: { storedVersions: ['v1alpha1', 'v1'] } },
        { apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', metadata: { name: 'ok.example.com' }, spec: { versions: [{ name: 'v1', served: true, storage: true }] }, status: { storedVersions: ['v1'] } },
      ],
      apiCalls: [{ group: 'flowcontrol.apiserver.k8s.io', version: 'v1beta3', resource: 'flowschemas', removedRelease: '1.32' }, { group: 'x.io', version: 'v1beta1', resource: 'things', removedRelease: '1.40' }],
    });
    const ids = r.findings.map((f) => f.id);
    expect(ids).toContain('helm:apps/old');
    expect(ids).not.toContain('helm:apps/new');
    expect(ids).toContain('api-calls:flowcontrol.apiserver.k8s.io/v1beta3/flowschemas');
    expect(ids).not.toContain('api-calls:x.io/v1beta1/things');
    // 1.32 allows kubelets 3 minors older: 1.29+.
    expect(ids).not.toContain('kubelet:n-ok');
    expect(ids).toContain('kubelet:n-old');
    expect(ids).toContain('kubelet:n-ancient');
    expect(ids).toContain('crd:widgets.example.com');
    expect(ids).not.toContain('crd:ok.example.com');
    expect(r.findings[0].severity).toBe('blocker');
  });

  it('parses the deprecated API metric', () => {
    const text = [
      '# HELP apiserver_requested_deprecated_apis Gauge of deprecated APIs that have been requested',
      'apiserver_requested_deprecated_apis{group="flowcontrol.apiserver.k8s.io",removed_release="1.32",resource="flowschemas",subresource="",version="v1beta3"} 1',
      'apiserver_requested_deprecated_apis{group="flowcontrol.apiserver.k8s.io",removed_release="1.32",resource="flowschemas",subresource="status",version="v1beta3"} 1',
      'apiserver_request_total{code="200"} 5',
    ].join('\n');
    expect(parseDeprecatedApiMetric(text)).toEqual([{ group: 'flowcontrol.apiserver.k8s.io', version: 'v1beta3', resource: 'flowschemas', removedRelease: '1.32' }]);
    expect(parseDeprecatedApiMetric('')).toEqual([]);
  });

  it('decodes Helm release payloads and keeps only document identities', () => {
    const rel = { name: 'web', namespace: 'apps', version: 3, chart: { metadata: { name: 'web', version: '1.2.3' } }, config: { password: 'hunter2' }, manifest: '---\n# Source: web/templates/a.yaml\napiVersion: policy/v1beta1\nkind: PodDisruptionBudget\nmetadata:\n  name: web\n---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: creds\nstringData:\n  token: s3cr3t\n' };
    const gz = gzipSync(Buffer.from(JSON.stringify(rel)));
    const secretPayload = Buffer.from(gz.toString('base64')).toString('base64');
    const r = decodeHelmRelease(secretPayload, true)!;
    expect(r.release).toBe('web');
    expect(r.chart).toBe('web-1.2.3');
    expect(r.revision).toBe(3);
    expect(r.docs).toEqual([
      { apiVersion: 'policy/v1beta1', kind: 'PodDisruptionBudget', metadata: { name: 'web', namespace: undefined } },
      { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'creds', namespace: undefined } },
    ]);
    expect(JSON.stringify(r)).not.toContain('hunter2');
    expect(JSON.stringify(r)).not.toContain('s3cr3t');
    // ConfigMap storage: a single base64 layer.
    expect(decodeHelmRelease(gz.toString('base64'), false)!.release).toBe('web');
    expect(decodeHelmRelease('not base64 at all', true)).toBeNull();
  });
});

describe('network path', () => {
  const ns = (name: string, labels: Record<string, string> = {}) => ({ metadata: { name, labels } });
  const pod = (name: string, namespace: string, labels: Record<string, string>, ip = '10.0.0.1', ports: any[] = []): KubeObject => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace, labels }, spec: { containers: [{ name: 'c', ports }] }, status: { podIP: ip, phase: 'Running' } });
  const np = (name: string, namespace: string, spec: any): KubeObject => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name, namespace }, spec });
  const web = pod('web', 'shop', { app: 'web' }, '10.0.0.5');
  const api = pod('api', 'shop', { app: 'api' }, '10.0.0.9', [{ name: 'http', containerPort: 8080 }]);
  const shop = ns('shop', { team: 'a' });
  const other = ns('other');
  const attacker = pod('x', 'other', { app: 'x' }, '10.0.1.1');

  it('matches label selectors and CIDRs', () => {
    expect(matchesSelector({}, { a: '1' })).toBe(true);
    expect(matchesSelector(undefined, { a: '1' })).toBe(false);
    expect(matchesSelector({ matchLabels: { a: '1' } }, { a: '1', b: '2' })).toBe(true);
    expect(matchesSelector({ matchExpressions: [{ key: 'a', operator: 'In', values: ['1', '2'] }] }, { a: '2' })).toBe(true);
    expect(matchesSelector({ matchExpressions: [{ key: 'a', operator: 'NotIn', values: ['1'] }] }, {})).toBe(true);
    expect(matchesSelector({ matchExpressions: [{ key: 'a', operator: 'Exists' }] }, {})).toBe(false);
    expect(matchesSelector({ matchExpressions: [{ key: 'a', operator: 'DoesNotExist' }] }, {})).toBe(true);
    expect(matchesSelector({ matchExpressions: [{ key: 'a', operator: 'Bogus' }] }, { a: '1' })).toBe(false);
    expect(cidrContains('10.0.0.0/24', '10.0.0.9')).toBe(true);
    expect(cidrContains('10.0.0.0/24', '10.0.1.9')).toBe(false);
    expect(cidrContains('0.0.0.0/0', '192.168.1.1')).toBe(true);
    expect(cidrContains('fd00::/8', '10.0.0.1')).toBe(false);
  });

  it('allows everything without policies', () => {
    const r = checkNetworkPath({ src: { pod: web, namespace: shop }, dst: { pod: api, namespace: shop }, policies: [], port: 8080 });
    expect(r.allowed).toBe(true);
    expect(r.summary).toContain('No NetworkPolicy selects either pod');
  });

  it('denies with default-deny ingress and allows through a matching rule with a named port', () => {
    const deny = np('default-deny', 'shop', { podSelector: {}, policyTypes: ['Ingress'] });
    expect(checkNetworkPath({ src: { pod: web, namespace: shop }, dst: { pod: api, namespace: shop }, policies: [deny], port: 8080 }).allowed).toBe(false);
    const allow = np('web-to-api', 'shop', { podSelector: { matchLabels: { app: 'api' } }, ingress: [{ from: [{ podSelector: { matchLabels: { app: 'web' } } }], ports: [{ port: 'http' }] }] });
    const ok = checkNetworkPath({ src: { pod: web, namespace: shop }, dst: { pod: api, namespace: shop }, policies: [deny, allow], port: 8080 });
    expect(ok.allowed).toBe(true);
    expect(ok.ingress.policies.sort()).toEqual(['default-deny', 'web-to-api']);
    expect(ok.ingress.matches[0]).toMatchObject({ policy: 'web-to-api', rule: 0 });
    // Wrong port.
    expect(checkNetworkPath({ src: { pod: web, namespace: shop }, dst: { pod: api, namespace: shop }, policies: [deny, allow], port: 9090 }).allowed).toBe(false);
    // podSelector-only peers are limited to the policy's namespace.
    expect(checkNetworkPath({ src: { pod: { ...attacker, metadata: { ...attacker.metadata, labels: { app: 'web' } } }, namespace: other }, dst: { pod: api, namespace: shop }, policies: [deny, allow], port: 8080 }).allowed).toBe(false);
  });

  it('evaluates egress on the source, namespace selectors, ipBlocks and port ranges', () => {
    const egressDeny = np('egress-deny', 'other', { podSelector: {}, policyTypes: ['Egress'] });
    const r = checkNetworkPath({ src: { pod: attacker, namespace: other }, dst: { pod: api, namespace: shop }, policies: [egressDeny] });
    expect(r.allowed).toBe(false);
    expect(r.egress.allowed).toBe(false);
    expect(r.ingress.allowed).toBe(true);
    expect(r.summary).toContain('egress');
    const byNs = np('from-team-a', 'shop', { podSelector: {}, ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'other' } } }], ports: [{ protocol: 'TCP', port: 8000, endPort: 8100 }] }] });
    expect(checkNetworkPath({ src: { pod: attacker, namespace: other }, dst: { pod: api, namespace: shop }, policies: [byNs], port: 8080 }).allowed).toBe(true);
    expect(checkNetworkPath({ src: { pod: attacker, namespace: other }, dst: { pod: api, namespace: shop }, policies: [byNs], port: 8080, protocol: 'UDP' }).allowed).toBe(false);
    const ip = np('ip', 'shop', { podSelector: {}, ingress: [{ from: [{ ipBlock: { cidr: '10.0.0.0/16', except: ['10.0.1.0/24'] } }] }] });
    expect(checkNetworkPath({ src: { pod: web, namespace: shop }, dst: { pod: api, namespace: shop }, policies: [ip] }).allowed).toBe(true);
    expect(checkNetworkPath({ src: { pod: attacker, namespace: other }, dst: { pod: api, namespace: shop }, policies: [ip] }).allowed).toBe(false);
    // An ingress rule with no "from" allows every source.
    const any = np('any', 'shop', { podSelector: {}, ingress: [{}] });
    expect(checkNetworkPath({ src: { pod: attacker, namespace: other }, dst: { pod: api, namespace: shop }, policies: [any] }).allowed).toBe(true);
  });

  it('maps Service ports to target ports', () => {
    const svc: KubeObject = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'api', namespace: 'shop' }, spec: { selector: { app: 'api' }, ports: [{ port: 80, targetPort: 'http' }, { port: 53, targetPort: 5353, protocol: 'UDP' }] } };
    expect(serviceTargetPort(svc, api, 80)).toEqual({ port: 8080, protocol: 'TCP' });
    expect(serviceTargetPort(svc, api, undefined)).toEqual({ port: 8080, protocol: 'TCP' });
    expect(serviceTargetPort(svc, api, 53)).toEqual({ port: 5353, protocol: 'UDP' });
  });

  it('validates requests', () => {
    expect(validateNetPath({ srcNamespace: 'a', srcPod: 'b', dstKind: 'Service', dstNamespace: 'c', dstName: 'd', port: '80' })).toMatchObject({ port: 80 });
    expect(() => validateNetPath({ srcNamespace: 'a', srcPod: 'b', dstKind: 'Node', dstNamespace: 'c', dstName: 'd' })).toThrow(/Pod or a Service/);
    expect(() => validateNetPath({ srcNamespace: 'A B', srcPod: 'b', dstKind: 'Pod', dstNamespace: 'c', dstName: 'd' })).toThrow(/source namespace/);
    expect(() => validateNetPath({ srcNamespace: 'a', srcPod: 'b', dstKind: 'Pod', dstNamespace: 'c', dstName: 'd', port: 70000 })).toThrow(/Port/);
    expect(() => validateNetPath({ srcNamespace: 'a', srcPod: 'b', dstKind: 'Pod', dstNamespace: 'c', dstName: 'd', protocol: 'ICMP' })).toThrow(/Protocol/);
  });
});

describe('v1.6 assistant tools', () => {
  it('are exposed read-only and validated', async () => {
    const names = READ_ONLY_TOOLS.map((t) => t.name);
    expect(names).toContain('upgrade_impact');
    expect(names).toContain('network_path');
    expect(validateToolInput('upgrade_impact', { target: '1.33' })).toBeNull();
    expect(validateToolInput('upgrade_impact', { target: 'latest' })).toMatch(/target/);
    expect(validateToolInput('network_path', { source_namespace: 'a', source_pod: 'b', destination_namespace: 'c', destination_name: 'd', port: 80 })).toBeNull();
    expect(validateToolInput('network_path', { source_namespace: 'a', source_pod: 'b', destination_namespace: 'c', destination_name: 'd', port: 0 })).toMatch(/port/);
    expect(validateToolInput('network_path', { source_namespace: 'a' })).toMatch(/required/);
    const seen: unknown[] = [];
    const host = { platform: { gitops: async () => 0, cost: async () => 0, images: async () => 0, upgrade: async (t: string) => ({ t }), networkPath: async (r: unknown) => (seen.push(r), { ok: 1 }) } } as unknown as AssistantToolHost;
    expect(JSON.parse(await runAssistantTool(host, 'upgrade_impact', { target: '1.33' }))).toEqual({ t: '1.33' });
    await runAssistantTool(host, 'network_path', { source_namespace: 'a', source_pod: 'b', destination_namespace: 'c', destination_name: 'd' });
    expect(seen[0]).toMatchObject({ srcNamespace: 'a', srcPod: 'b', dstKind: 'Service', dstNamespace: 'c', dstName: 'd' });
  });
});
