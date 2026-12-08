import { describe, expect, it } from 'vitest';
import { canaryWeight, condition, emptyAddonContext, imageTag, issuerType, refSet, rolloutPhase, summarizeAddonObject, type AddonContext } from '../../build/app/src/shared/addons';
import { buildTrafficEdges, edgeHealth, formatRate, hubbleQueries, istioQueries, layerNodes, type TrafficEdge } from '../../build/app/src/shared/traffic';
import { runAssistantTool, validateToolInput, READ_ONLY_TOOLS, type AssistantToolHost } from '../../build/app/src/main/assistant';
import type { PromSeries } from '../../build/app/src/shared/integrations';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const meta = (name: string, namespace?: string, extra: Record<string, unknown> = {}) => ({ name, namespace, creationTimestamp: '2026-12-03T11:00:00Z', ...extra });
const ctx = (over: Partial<AddonContext> = {}): AddonContext => ({ ...emptyAddonContext(NOW), ...over });
const ready = (status: 'True' | 'False', reason = '', message = '') => [{ type: 'Ready', status, reason, message }];

describe('add-ons: cert-manager', () => {
  it('reports a ready certificate with expiry and renewal', () => {
    const it0 = summarizeAddonObject(
      { apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: meta('web', 'shop'), spec: { secretName: 'web-tls', dnsNames: ['a.example.com', 'b.example.com'], issuerRef: { name: 'le', kind: 'ClusterIssuer' } }, status: { conditions: ready('True'), notAfter: '2027-02-01T00:00:00Z', renewalTime: '2027-01-02T00:00:00Z' } },
      ctx({ clusterIssuers: refSet([{ metadata: { name: 'le' } }], 'all') }),
    )!;
    expect(it0.health).toBe('ok');
    expect(it0.status).toBe('Ready');
    expect(it0.columns.issuer).toBe('ClusterIssuer/le');
    expect(it0.columns.expires).toBe('59d');
    expect(it0.columns.renews).toBe('2027-01-02');
    expect(it0.related).toEqual(expect.arrayContaining([{ kind: 'Secret', apiVersion: 'v1', namespace: 'shop', name: 'web-tls' }]));
    expect(it0.problems).toEqual([]);
  });

  it('flags a missing issuer, a failed issuance and near expiry', () => {
    const missing = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: meta('a', 'ns'), spec: { secretName: 's', issuerRef: { name: 'gone' } }, status: {} }, ctx({ issuers: refSet([], 'all') }))!;
    expect(missing.health).toBe('error');
    expect(missing.status).toBe('Issuer missing');
    expect(missing.problems.join()).toMatch(/Issuer gone does not exist/);
    // Unknown coverage (namespace not listed) must not produce a false "does not exist".
    const unknown = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: meta('a', 'other'), spec: { secretName: 's', issuerRef: { name: 'gone' } }, status: {} }, ctx({ issuers: refSet([], 'ns') }))!;
    expect(unknown.problems).toEqual([]);
    const failed = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: meta('b', 'ns'), spec: { secretName: 's' }, status: { conditions: [...ready('False', 'Failed', 'order failed'), { type: 'Issuing', status: 'False', reason: 'Failed', message: 'ACME rejected' }] } }, ctx())!;
    expect(failed.health).toBe('error');
    expect(failed.problems.join('\n')).toMatch(/order failed/);
    expect(failed.problems.join('\n')).toMatch(/ACME rejected/);
    const soon = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: meta('c', 'ns'), spec: {}, status: { conditions: ready('True'), notAfter: '2026-12-06T00:00:00Z' } }, ctx())!;
    expect(soon.health).toBe('warn');
    const expired = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: meta('d', 'ns'), spec: {}, status: { conditions: ready('True'), notAfter: '2026-11-30T00:00:00Z' } }, ctx())!;
    expect(expired.health).toBe('error');
    expect(expired.columns.expires).toMatch(/expired/);
  });

  it('shows issuing as progress', () => {
    const r = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: meta('e', 'ns'), spec: {}, status: { conditions: [{ type: 'Ready', status: 'False', reason: 'DoesNotExist' }, { type: 'Issuing', status: 'True' }] } }, ctx())!;
    // Ready=False while issuing the first time is an error state in cert-manager terms, but the row still says Issuing.
    expect(r.status).toBe('Issuing');
  });

  it('describes issuers and warns about the staging ACME server', () => {
    expect(issuerType({ acme: {} })).toBe('acme');
    expect(issuerType({ selfSigned: {} })).toBe('selfSigned');
    const st = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'ClusterIssuer', metadata: meta('staging'), spec: { acme: { server: 'https://acme-staging-v02.api.letsencrypt.org/directory', email: 'x@y', solvers: [{ http01: {} }, { dns01: { route53: {} } }] } }, status: { conditions: ready('True') } }, ctx())!;
    expect(st.health).toBe('warn');
    expect(st.columns.type).toBe('acme');
    expect(st.details.find(([k]) => k === 'Solvers')?.[1]).toBe('http-01, dns-01 (route53)');
    // The ACME account email itself is not shown.
    expect(JSON.stringify(st.details)).not.toContain('x@y');
  });

  it('handles requests, orders and challenges', () => {
    const denied = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'CertificateRequest', metadata: meta('r', 'ns'), spec: { issuerRef: { name: 'i' } }, status: { conditions: [{ type: 'Denied', status: 'True', reason: 'Policy', message: 'no' }] } }, ctx())!;
    expect(denied.health).toBe('error');
    expect(denied.columns.approved).toBe('denied');
    const stuck = summarizeAddonObject({ apiVersion: 'cert-manager.io/v1', kind: 'CertificateRequest', metadata: meta('r2', 'ns'), spec: {}, status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Pending' }] } }, ctx())!;
    expect(stuck.health).toBe('warn');
    expect(stuck.problems[0]).toMatch(/Pending for 60 minutes and not approved/);
    const order = summarizeAddonObject({ apiVersion: 'acme.cert-manager.io/v1', kind: 'Order', metadata: meta('o', 'ns'), spec: { dnsNames: ['a'] }, status: { state: 'invalid', reason: 'rate limited' } }, ctx())!;
    expect(order.health).toBe('error');
    const ch = summarizeAddonObject({ apiVersion: 'acme.cert-manager.io/v1', kind: 'Challenge', metadata: meta('c', 'ns'), spec: { type: 'HTTP-01', dnsName: 'a.example.com' }, status: { state: 'pending', reason: 'Waiting for HTTP-01 challenge propagation' } }, ctx())!;
    expect(ch.health).toBe('warn');
    expect(ch.problems[0]).toMatch(/propagation/);
  });
});

describe('add-ons: Argo Rollouts', () => {
  const ro = (status: any, spec: any = {}) => ({
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Rollout',
    metadata: meta('web', 'shop'),
    spec: { replicas: 4, template: { spec: { containers: [{ image: 'web:2' }] } }, strategy: { canary: { canaryService: 'web-canary', stableService: 'web-stable', steps: [{ setWeight: 20 }, { pause: {} }, { setWeight: 60 }, { pause: { duration: '5m' } }] } }, ...spec },
    status,
  });
  it('derives phase and weight from steps', () => {
    expect(rolloutPhase(ro({ phase: 'Healthy' })).health).toBe('ok');
    expect(rolloutPhase(ro({ abort: true, message: 'metric failed' }))).toMatchObject({ phase: 'Degraded', health: 'error', message: 'metric failed' });
    expect(rolloutPhase(ro({ pauseConditions: [{ reason: 'CanaryPauseStep' }] })).phase).toBe('Paused');
    expect(canaryWeight(ro({ currentStepIndex: 2 }))).toBe(20);
    expect(canaryWeight(ro({ currentStepIndex: 3 }))).toBe(60);
    expect(canaryWeight(ro({ currentStepIndex: 4 }))).toBe(100);
    expect(canaryWeight(ro({ currentStepIndex: 0 }))).toBe(0);
    expect(canaryWeight(ro({ canary: { weights: { canary: { weight: 35 } } } }))).toBe(35);
  });
  it('reports manual promotion and missing services', () => {
    const r = summarizeAddonObject(ro({ phase: 'Paused', currentStepIndex: 1, pauseConditions: [{ reason: 'CanaryPauseStep' }], readyReplicas: 4, replicas: 5 }), ctx({ services: refSet([{ metadata: { namespace: 'shop', name: 'web-stable' } }], 'all') }))!;
    expect(r.columns).toMatchObject({ strategy: 'canary', step: '1/4', weight: '20%', replicas: '4 / 4', images: 'web:2' });
    expect(r.problems.join('\n')).toMatch(/manual promotion/);
    expect(r.problems.join('\n')).toMatch(/canary Service web-canary does not exist/);
    expect(r.health).toBe('error');
    expect(r.details.find(([k]) => k === 'Steps')?.[1]).toContain('▶ pause');
  });
  it('summarises analysis runs', () => {
    const a = summarizeAddonObject({ apiVersion: 'argoproj.io/v1alpha1', kind: 'AnalysisRun', metadata: meta('web-abc', 'shop', { ownerReferences: [{ kind: 'Rollout', name: 'web' }] }), status: { phase: 'Failed', metricResults: [{ name: 'success-rate', phase: 'Failed', failed: 3, successful: 1 }] } }, ctx())!;
    expect(a.health).toBe('error');
    expect(a.columns.rollout).toBe('web');
    expect(a.problems[0]).toMatch(/success-rate/);
  });
});

describe('add-ons: Gateway API', () => {
  const gwSet = refSet([{ metadata: { namespace: 'infra', name: 'public' } }], 'all');
  const svcSet = refSet([{ metadata: { namespace: 'shop', name: 'web' } }], 'all');
  it('reports gateway listeners, attached routes and a missing class', () => {
    const g = summarizeAddonObject(
      {
        apiVersion: 'gateway.networking.k8s.io/v1',
        kind: 'Gateway',
        metadata: meta('public', 'infra'),
        spec: { gatewayClassName: 'cilium', listeners: [{ name: 'https', protocol: 'HTTPS', port: 443, hostname: '*.example.com' }, { name: 'http', protocol: 'HTTP', port: 80 }] },
        status: { addresses: [{ value: '203.0.113.9' }], conditions: [{ type: 'Accepted', status: 'True' }, { type: 'Programmed', status: 'True' }], listeners: [{ name: 'https', attachedRoutes: 2, conditions: [{ type: 'ResolvedRefs', status: 'False', reason: 'InvalidCertificateRef', message: 'secret missing' }] }, { name: 'http', attachedRoutes: 1, conditions: [] }] },
      },
      ctx(),
      { gatewayClasses: new Set(['istio']) },
    )!;
    expect(g.columns.routes).toBe('3');
    expect(g.columns.addresses).toBe('203.0.113.9');
    expect(g.problems.join('\n')).toMatch(/Listener https: references not resolved/);
    expect(g.problems.join('\n')).toMatch(/GatewayClass cilium does not exist/);
    expect(g.health).toBe('error');
  });
  it('checks route parents and backends', () => {
    const route = (status: any, spec: any = {}) =>
      summarizeAddonObject({ apiVersion: 'gateway.networking.k8s.io/v1', kind: 'HTTPRoute', metadata: meta('web', 'shop'), spec: { parentRefs: [{ name: 'public', namespace: 'infra' }], hostnames: ['shop.example.com'], rules: [{ backendRefs: [{ name: 'web', port: 80 }, { name: 'api', port: 8080 }] }], ...spec }, status }, ctx({ gateways: gwSet, services: svcSet }))!;
    const ok = route({ parents: [{ parentRef: { name: 'public', namespace: 'infra' }, conditions: [{ type: 'Accepted', status: 'True' }, { type: 'ResolvedRefs', status: 'True' }] }] });
    expect(ok.problems).toEqual(['Backend Service shop/api does not exist.']);
    expect(ok.health).toBe('error');
    expect(ok.columns.backends).toBe('web:80, api:8080');
    const pending = route(undefined, { rules: [{ backendRefs: [{ name: 'web', port: 80 }] }] });
    expect(pending.health).toBe('warn');
    expect(pending.problems[0]).toMatch(/has not accepted/);
    const rejected = route({ parents: [{ parentRef: { name: 'public', namespace: 'infra' }, conditions: [{ type: 'Accepted', status: 'False', reason: 'NotAllowedByListeners' }] }] }, { rules: [{ backendRefs: [{ name: 'web', port: 80 }] }] });
    expect(rejected.health).toBe('error');
    expect(rejected.problems[0]).toMatch(/NotAllowedByListeners/);
    const noGw = route(undefined, { parentRefs: [{ name: 'nope' }], rules: [] });
    expect(noGw.problems[0]).toBe('Gateway shop/nope does not exist.');
  });
});

describe('add-ons: KEDA', () => {
  it('reports scaled objects with target checks, fallback and pause', () => {
    const deps = refSet([{ metadata: { namespace: 'jobs', name: 'worker' } }], 'all');
    const so = (o: any) => summarizeAddonObject({ apiVersion: 'keda.sh/v1alpha1', kind: 'ScaledObject', metadata: meta('worker', 'jobs', o.meta ?? {}), spec: { scaleTargetRef: { name: o.target ?? 'worker' }, minReplicaCount: 1, maxReplicaCount: 20, triggers: [{ type: 'rabbitmq', authenticationRef: { name: 'rmq' } }, { type: 'cron' }] }, status: { conditions: o.conds } }, ctx({ deployments: deps }))!;
    const active = so({ conds: [{ type: 'Ready', status: 'True' }, { type: 'Active', status: 'True' }] });
    expect(active).toMatchObject({ health: 'ok', status: 'Active' });
    expect(active.columns).toMatchObject({ target: 'Deployment/worker', replicas: '1 / 20', triggers: 'rabbitmq, cron', active: 'yes' });
    expect(active.related).toEqual(expect.arrayContaining([{ kind: 'TriggerAuthentication', apiVersion: 'keda.sh/v1alpha1', namespace: 'jobs', name: 'rmq' }]));
    const gone = so({ target: 'missing', conds: [{ type: 'Ready', status: 'False', reason: 'ScaleTargetNotFound', message: 'not found' }] });
    expect(gone.health).toBe('error');
    expect(gone.problems.join('\n')).toMatch(/Deployment\/missing does not exist/);
    const fb = so({ conds: [{ type: 'Ready', status: 'True' }, { type: 'Fallback', status: 'True', reason: 'FallbackExists' }] });
    expect(fb.health).toBe('warn');
    const paused = so({ meta: { annotations: { 'autoscaling.keda.sh/paused-replicas': '0' } }, conds: [{ type: 'Ready', status: 'True' }] });
    expect(paused.status).toBe('Paused');
  });
  it('shows trigger authentication sources without values and checks secrets', () => {
    const t = summarizeAddonObject({ apiVersion: 'keda.sh/v1alpha1', kind: 'TriggerAuthentication', metadata: meta('rmq', 'jobs'), spec: { secretTargetRef: [{ parameter: 'host', name: 'rmq-conn', key: 'url' }], podIdentity: { provider: 'aws' } } }, ctx({ secrets: refSet([], 'all') }))!;
    expect(t.columns.sources).toBe('secrets (rmq-conn), pod identity (aws)');
    expect(t.details).toEqual([['host', 'Secret rmq-conn, key url']]);
    expect(t.health).toBe('error');
    expect(t.problems[0]).toBe('Secret rmq-conn does not exist.');
  });
});

describe('add-ons: helpers', () => {
  it('reads image tags and conditions', () => {
    expect(imageTag('quay.io/jetstack/cert-manager-controller:v1.16.2')).toBe('v1.16.2');
    expect(imageTag('localhost:5000/keda')).toBeUndefined();
    expect(imageTag('ghcr.io/kedacore/keda:2.16.0@sha256:abc')).toBe('2.16.0');
    expect(condition([{ type: 'Ready', status: 'True' }], 'Ready')?.status).toBe('True');
    expect(condition(undefined, 'Ready')).toBeUndefined();
    expect(summarizeAddonObject({ kind: 'ConfigMap', metadata: meta('x') }, ctx())).toBeNull();
  });
});

const series = (labels: Record<string, string>, v: number): PromSeries => ({ labels, points: [[1, v]] });

describe('traffic', () => {
  it('builds Istio and Hubble queries with a namespace filter on either side', () => {
    const q = istioQueries('shop', '5m');
    expect(q.total).toContain('source_workload_namespace="shop"');
    expect(q.total).toContain(' or ');
    expect(q.total).toContain('destination_workload_namespace="shop"');
    expect(q.errors).toContain('response_code=~"5.."');
    expect(q.p95).toContain('histogram_quantile(0.95');
    expect(istioQueries(undefined, '1m').total).not.toContain(' or ');
    // Invalid namespace text is never put into PromQL.
    expect(istioQueries('a"b', '5m').total).not.toContain('a"b');
    const h = hubbleQueries('shop', '5m');
    expect(h.flows).toContain('source_namespace="shop"');
    expect(h.flows).toContain('source_namespace=""');
  });

  it('merges Istio totals, errors and latency per edge', () => {
    const l = (sw: string, dw: string) => ({ source_workload: sw, source_workload_namespace: 'shop', destination_workload: dw, destination_workload_namespace: 'shop' });
    const edges = buildTrafficEdges({
      istio: {
        total: [series(l('web', 'api'), 10), series(l('api', 'db'), 4), series({ ...l('unknown', 'web'), source_workload_namespace: 'unknown' }, 2)],
        errors: [series(l('web', 'api'), 1)],
        p95: [series(l('web', 'api'), 120)],
      },
    });
    expect(edges.map((e) => `${e.source.name}>${e.destination.name}`)).toEqual(['web>api', 'api>db', 'unknown>web']);
    expect(edges[0]).toMatchObject({ rps: 10, errorRate: 0.1, p95Ms: 120, unit: 'req/s', mesh: 'istio' });
    expect(edges[2].source).toEqual({ namespace: '', name: 'unknown' });
    expect(edgeHealth(edges[0])).toBe('error');
    expect(edgeHealth(edges[1])).toBe('ok');
  });

  it('reads Hubble flows with both label styles, drops and HTTP', () => {
    const edges = buildTrafficEdges({
      hubble: {
        flows: [
          series({ source_namespace: 'shop', source_workload: 'web', destination_namespace: 'shop', destination_workload: 'api', verdict: 'FORWARDED' }, 7),
          series({ source: 'shop/web', destination: 'kube-system/coredns', verdict: 'FORWARDED' }, 3),
          series({ source: 'shop/web', destination: 'reserved:world', verdict: 'DROPPED' }, 0.5),
        ],
        http: [series({ source_namespace: 'shop', source_workload: 'web', destination_namespace: 'shop', destination_workload: 'api', status: '200' }, 5), series({ source_namespace: 'shop', source_workload: 'web', destination_namespace: 'shop', destination_workload: 'api', status: '503' }, 0.1)],
        p95: [series({ source_namespace: 'shop', source_workload: 'web', destination_namespace: 'shop', destination_workload: 'api' }, 0.25)],
      },
      namespace: 'shop',
    });
    const api = edges.find((e) => e.destination.name === 'api')!;
    expect(api).toMatchObject({ unit: 'req/s', p95Ms: 250 });
    expect(api.rps).toBeCloseTo(5.1);
    expect(api.errorRate).toBeCloseTo(0.1 / 5.1);
    const dns = edges.find((e) => e.destination.name === 'coredns')!;
    expect(dns).toMatchObject({ unit: 'flows/s', rps: 3, destination: { namespace: 'kube-system', name: 'coredns' } });
    const world = edges.find((e) => e.destination.name === 'reserved:world')!;
    expect(world).toMatchObject({ rps: 0, dropped: 0.5 });
    expect(edgeHealth(world)).toBe('error');
  });

  it('filters by namespace and drops idle edges', () => {
    const edges = buildTrafficEdges({ istio: { total: [series({ source_workload: 'a', source_workload_namespace: 'x', destination_workload: 'b', destination_workload_namespace: 'x' }, 1), series({ source_workload: 'c', source_workload_namespace: 'y', destination_workload: 'd', destination_workload_namespace: 'y' }, 0)], errors: [], p95: [] }, namespace: 'x' });
    expect(edges).toHaveLength(1);
  });

  it('lays out callers left of callees and survives cycles', () => {
    const e = (s: string, d: string): TrafficEdge => ({ id: `${s}${d}`, mesh: 'istio', source: { namespace: 'n', name: s }, destination: { namespace: 'n', name: d }, rps: 1, unit: 'req/s' });
    const l = layerNodes([e('web', 'api'), e('api', 'db'), e('web', 'db')]);
    expect([l.get('n/web'), l.get('n/api'), l.get('n/db')]).toEqual([0, 1, 2]);
    const cyc = layerNodes([e('a', 'b'), e('b', 'a'), e('a', 'a')]);
    expect(cyc.size).toBe(2);
    expect(formatRate(0)).toBe('0');
    expect(formatRate(0.001)).toBe('<0.01');
    expect(formatRate(1234.4)).toBe('1234');
  });
});

describe('assistant tools for v1.7', () => {
  it('validates and runs addons_status and service_traffic', async () => {
    expect(READ_ONLY_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['addons_status', 'service_traffic']));
    expect(validateToolInput('addons_status', { addon: 'nginx' })).toMatch(/addon is/);
    expect(validateToolInput('addons_status', {})).toBeNull();
    expect(validateToolInput('service_traffic', { window: '2d' })).toMatch(/window/);
    expect(validateToolInput('service_traffic', { namespace: 'shop', window: '15m' })).toBeNull();
    const host = {
      platform: {
        addons: async () => ({
          notes: [],
          addons: [
            { id: 'keda', installed: true, counts: { ok: 1, error: 1 }, items: [{ kind: 'ScaledObject', namespace: 'a', name: 'x', health: 'error', status: 'Not ready', columns: { target: 'Deployment/x' }, problems: ['broken'] }, { kind: 'ScaledObject', namespace: 'a', name: 'y', health: 'ok', status: 'Active', columns: {}, problems: [] }] },
            { id: 'gateway-api', installed: false, counts: {}, items: [] },
          ],
        }),
        traffic: async (ns: string | undefined, w: string) => ({ ns, w, edges: [] }),
      },
    } as unknown as AssistantToolHost;
    const a = JSON.parse(await runAssistantTool(host, 'addons_status', { addon: 'keda' }));
    expect(a.addons).toHaveLength(1);
    expect(a.addons[0].problems).toEqual([{ kind: 'ScaledObject', namespace: 'a', name: 'x', status: 'Not ready', problems: ['broken'] }]);
    expect(a.addons[0].objects[0].target).toBe('Deployment/x');
    expect(JSON.parse(await runAssistantTool(host, 'service_traffic', { namespace: 'shop' }))).toEqual({ ns: 'shop', w: '5m', edges: [] });
  });
});
