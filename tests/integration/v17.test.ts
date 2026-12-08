/**
 * v1.7 features against a DISPOSABLE cluster: the Add-ons view over cert-manager, Argo Rollouts, Gateway API and KEDA
 * custom resources (minimal test CRDs with the real groups and kinds; status is written through the status subresource
 * as a controller would), and Traffic from Istio metrics served by a busybox Prometheus stand-in through the service proxy.
 * Requires K8SC_TEST_KUBECONFIG. Objects use a v17- prefix in k8sc-demo; the test CRDs are removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppController } from '../../build/app/src/main/controller';
import type { ResourceRef } from '../../build/app/src/shared/types';
import type { AddonReport } from '../../build/app/src/shared/addons';

const KUBECONFIG = process.env.K8SC_TEST_KUBECONFIG;
const NS = 'k8sc-demo';
const d = KUBECONFIG ? describe : describe.skip;

const DEP: ResourceRef = { apiVersion: 'apps/v1', kind: 'Deployment', plural: 'deployments', namespaced: true };
const POD: ResourceRef = { apiVersion: 'v1', kind: 'Pod', plural: 'pods', namespaced: true };
const SVC: ResourceRef = { apiVersion: 'v1', kind: 'Service', plural: 'services', namespaced: true };
const CM: ResourceRef = { apiVersion: 'v1', kind: 'ConfigMap', plural: 'configmaps', namespaced: true };
const SECRET: ResourceRef = { apiVersion: 'v1', kind: 'Secret', plural: 'secrets', namespaced: true };
const CRD: ResourceRef = { apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', plural: 'customresourcedefinitions', namespaced: false };

function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeout = 90000, interval = 500): Promise<T> {
  return new Promise((res, rej) => {
    const start = Date.now();
    const tick = async () => {
      try {
        const v = await fn();
        if (v) return res(v as T);
      } catch {
        // retry
      }
      if (Date.now() - start > timeout) return rej(new Error('waitFor timeout'));
      setTimeout(tick, interval);
    };
    void tick();
  });
}

const CRDS: Array<{ group: string; version: string; kind: string; plural: string; scope: 'Namespaced' | 'Cluster'; annotations?: Record<string, string> }> = [
  { group: 'cert-manager.io', version: 'v1', kind: 'Certificate', plural: 'certificates', scope: 'Namespaced' },
  { group: 'cert-manager.io', version: 'v1', kind: 'Issuer', plural: 'issuers', scope: 'Namespaced' },
  { group: 'cert-manager.io', version: 'v1', kind: 'ClusterIssuer', plural: 'clusterissuers', scope: 'Cluster' },
  { group: 'argoproj.io', version: 'v1alpha1', kind: 'Rollout', plural: 'rollouts', scope: 'Namespaced' },
  { group: 'gateway.networking.k8s.io', version: 'v1', kind: 'GatewayClass', plural: 'gatewayclasses', scope: 'Cluster' },
  { group: 'gateway.networking.k8s.io', version: 'v1', kind: 'Gateway', plural: 'gateways', scope: 'Namespaced', annotations: { 'gateway.networking.k8s.io/bundle-version': 'v1.2.1', 'gateway.networking.k8s.io/channel': 'standard' } },
  { group: 'gateway.networking.k8s.io', version: 'v1', kind: 'HTTPRoute', plural: 'httproutes', scope: 'Namespaced' },
  { group: 'keda.sh', version: 'v1alpha1', kind: 'ScaledObject', plural: 'scaledobjects', scope: 'Namespaced' },
  { group: 'keda.sh', version: 'v1alpha1', kind: 'TriggerAuthentication', plural: 'triggerauthentications', scope: 'Namespaced' },
];
const crdYaml = CRDS.map(
  (c) => `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: ${c.plural}.${c.group}
  labels: { k8sc-test: v17 }
${c.group.endsWith('.k8s.io') ? `  annotations: ${JSON.stringify({ 'api-approved.kubernetes.io': 'https://github.com/kubernetes-sigs/gateway-api/pull/2466', ...c.annotations })}\n` : ''}spec:
  group: ${c.group}
  scope: ${c.scope}
  names: { kind: ${c.kind}, plural: ${c.plural}, singular: ${c.kind.toLowerCase()}, listKind: ${c.kind}List }
  versions:
    - name: ${c.version}
      served: true
      storage: true
      subresources: { status: {} }
      schema: { openAPIV3Schema: { type: object, x-kubernetes-preserve-unknown-fields: true } }
`,
).join('---\n');

const istioResult = JSON.stringify({
  status: 'success',
  data: {
    resultType: 'vector',
    result: [{ metric: { __name__: 'istio_requests_total', source_workload: 'v17-web', source_workload_namespace: NS, destination_workload: 'v17-api', destination_workload_namespace: NS }, value: [1764000000, '4.5'] }],
  },
});

const OBJECTS = `
apiVersion: v1
kind: ConfigMap
metadata: { name: v17-fake-prom, namespace: ${NS} }
data:
  query: '${istioResult}'
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: v17-prometheus, namespace: ${NS} }
spec:
  replicas: 1
  selector: { matchLabels: { app: v17-prometheus } }
  template:
    metadata: { labels: { app: v17-prometheus } }
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: httpd
          image: busybox:1.36
          command: ["httpd", "-f", "-p", "9090", "-h", "/www"]
          ports: [{ containerPort: 9090, name: web }]
          volumeMounts: [{ name: www, mountPath: /www }]
      volumes:
        - name: www
          configMap: { name: v17-fake-prom, items: [{ key: query, path: api/v1/query }] }
---
apiVersion: v1
kind: Service
metadata: { name: v17-prom, namespace: ${NS} }
spec:
  selector: { app: v17-prometheus }
  ports: [{ name: web, port: 9090, targetPort: web }]
---
apiVersion: v1
kind: Service
metadata: { name: v17-web, namespace: ${NS} }
spec:
  selector: { app: v17-web }
  ports: [{ port: 80 }]
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: v17-worker, namespace: ${NS} }
spec:
  replicas: 0
  selector: { matchLabels: { app: v17-worker } }
  template:
    metadata: { labels: { app: v17-worker } }
    spec: { containers: [{ name: app, image: "busybox:1.36", command: ["sleep", "3600"] }] }
---
apiVersion: v1
kind: Secret
metadata: { name: v17-rmq, namespace: ${NS} }
stringData: { url: "amqp://example" }
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata: { name: v17-selfsigned }
spec: { selfSigned: {} }
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: { name: v17-good, namespace: ${NS} }
spec: { secretName: v17-good-tls, dnsNames: [good.example.test], issuerRef: { name: v17-selfsigned, kind: ClusterIssuer } }
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: { name: v17-orphan, namespace: ${NS} }
spec: { secretName: v17-orphan-tls, dnsNames: [orphan.example.test], issuerRef: { name: v17-missing-issuer, kind: Issuer } }
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata: { name: v17-rollout, namespace: ${NS} }
spec:
  replicas: 2
  template: { spec: { containers: [{ name: app, image: "v17/web:2" }] } }
  strategy: { canary: { canaryService: v17-web-canary, stableService: v17-web, steps: [{ setWeight: 25 }, { pause: {} }, { setWeight: 75 }] } }
---
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata: { name: v17-class }
spec: { controllerName: example.test/v17 }
---
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: { name: v17-gw, namespace: ${NS} }
spec: { gatewayClassName: v17-class, listeners: [{ name: http, protocol: HTTP, port: 80 }] }
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: v17-route, namespace: ${NS} }
spec:
  parentRefs: [{ name: v17-gw }]
  hostnames: [shop.example.test]
  rules: [{ backendRefs: [{ name: v17-web, port: 80 }, { name: v17-gone, port: 80 }] }]
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: v17-lost-route, namespace: ${NS} }
spec: { parentRefs: [{ name: v17-no-gateway }], rules: [{ backendRefs: [{ name: v17-web, port: 80 }] }] }
---
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata: { name: v17-scaler, namespace: ${NS} }
spec: { scaleTargetRef: { name: v17-worker }, minReplicaCount: 0, maxReplicaCount: 5, triggers: [{ type: rabbitmq, authenticationRef: { name: v17-auth } }] }
---
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata: { name: v17-orphan-scaler, namespace: ${NS} }
spec: { scaleTargetRef: { name: v17-no-such-deployment }, triggers: [{ type: cron }] }
---
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata: { name: v17-auth, namespace: ${NS} }
spec: { secretTargetRef: [{ parameter: host, name: v17-rmq, key: url }, { parameter: password, name: v17-missing-secret, key: pw }] }
`;

d('v1.7 against a disposable cluster', () => {
  let dir = '';
  let ctrl: AppController;
  let contextId = '';
  const h = () => ctrl.handlers;
  const rest = () => (ctrl as unknown as { session: { rest: { request: (m: string, p: string, o?: unknown) => Promise<any> } } }).session.rest;

  const cleanup = async () => {
    for (const [ref, name] of [[DEP, 'v17-prometheus'], [DEP, 'v17-worker'], [SVC, 'v17-prom'], [SVC, 'v17-web'], [CM, 'v17-fake-prom'], [SECRET, 'v17-rmq']] as const) {
      await Promise.resolve(h()['resource:delete'](ref, NS, name)).catch(() => undefined);
    }
    // Deleting the test CRDs removes every custom object created from them.
    for (const c of CRDS) await Promise.resolve(h()['resource:delete'](CRD, '', `${c.plural}.${c.group}`)).catch(() => undefined);
  };
  const setStatus = (path: string, status: unknown) => rest().request('PATCH', `${path}/status`, { body: { status }, contentType: 'application/merge-patch+json' });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'k8sc-v17-'));
    ctrl = new AppController({
      userDataDir: join(dir, 'ud'),
      home: join(dir, 'home'),
      envKubeconfig: KUBECONFIG,
      autosuggestPlugin: resolve(__dirname, '../../build/app/resources/shell/zsh-autosuggestions.zsh'),
      emit: () => undefined,
      appInfo: () => ({ version: 't', electron: '-', chrome: '-', node: '-', platform: '-' }),
      dialogs: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => null, openExternal: async () => undefined },
    });
    const { contexts } = await h()['kubeconfig:list']();
    contextId = contexts[0].id;
    expect((await h()['cluster:connect'](contextId)).state).toBe('connected');
    await cleanup();
    await waitFor(async () => !(await h()['resource:list']({ resource: CRD })).some((c) => c.metadata.labels?.['k8sc-test'] === 'v17'), 90000);
    const before = await h()['addons:list']();
    expect(before.addons.every((a) => !a.installed)).toBe(true);
    const r = await h()['resource:apply'](crdYaml, { dryRun: false, mode: 'apply' });
    expect(r.filter((x) => !x.ok)).toEqual([]);
    await waitFor(async () => (await h()['resource:list']({ resource: CRD })).filter((c) => c.metadata.labels?.['k8sc-test'] === 'v17' && c.status?.conditions?.some((x: any) => x.type === 'Established' && x.status === 'True')).length === CRDS.length, 60000);
    // Reconnect so discovery includes the new kinds.
    expect((await h()['cluster:connect'](contextId)).state).toBe('connected');
    const applied = await waitFor(async () => {
      const a = await h()['resource:apply'](OBJECTS, { dryRun: false, mode: 'apply' });
      return a.every((x) => x.ok) ? a : null;
    }, 60000, 2000);
    expect(applied.length).toBeGreaterThan(10);
    // Status as the controllers would write it.
    await setStatus(`/apis/cert-manager.io/v1/clusterissuers/v17-selfsigned`, { conditions: [{ type: 'Ready', status: 'True', reason: 'IsReady', message: '', lastTransitionTime: '2026-12-01T00:00:00Z' }] });
    await setStatus(`/apis/cert-manager.io/v1/namespaces/${NS}/certificates/v17-good`, { conditions: [{ type: 'Ready', status: 'True', reason: 'Ready' }], notAfter: new Date(Date.now() + 60 * 86400_000).toISOString() });
    await setStatus(`/apis/argoproj.io/v1alpha1/namespaces/${NS}/rollouts/v17-rollout`, { phase: 'Paused', currentStepIndex: 1, pauseConditions: [{ reason: 'CanaryPauseStep' }], replicas: 2, readyReplicas: 2 });
    await setStatus(`/apis/gateway.networking.k8s.io/v1/gatewayclasses/v17-class`, { conditions: [{ type: 'Accepted', status: 'True', reason: 'Accepted' }] });
    await setStatus(`/apis/gateway.networking.k8s.io/v1/namespaces/${NS}/gateways/v17-gw`, { conditions: [{ type: 'Accepted', status: 'True' }, { type: 'Programmed', status: 'True' }], listeners: [{ name: 'http', attachedRoutes: 1, conditions: [] }] });
    await setStatus(`/apis/gateway.networking.k8s.io/v1/namespaces/${NS}/httproutes/v17-route`, { parents: [{ parentRef: { name: 'v17-gw' }, controllerName: 'example.test/v17', conditions: [{ type: 'Accepted', status: 'True' }, { type: 'ResolvedRefs', status: 'False', reason: 'BackendNotFound', message: 'v17-gone' }] }] });
    await setStatus(`/apis/keda.sh/v1alpha1/namespaces/${NS}/scaledobjects/v17-scaler`, { conditions: [{ type: 'Ready', status: 'True' }, { type: 'Active', status: 'False' }], hpaName: 'keda-hpa-v17-scaler' });
  }, 240000);

  afterAll(async () => {
    if (ctrl) await cleanup();
    ctrl?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }, 120000);

  const byName = (a: AddonReport | undefined, name: string) => a?.items.find((i) => i.name === name);

  it('add-ons: detection, health, cross-checks and versions', async () => {
    const { addons, notes } = await h()['addons:list']();
    expect(notes).toEqual([]);
    const get = (id: string) => addons.find((a) => a.id === id);
    for (const id of ['cert-manager', 'argo-rollouts', 'gateway-api', 'keda']) expect(get(id)?.installed).toBe(true);

    const cm = get('cert-manager');
    expect(byName(cm, 'v17-selfsigned')).toMatchObject({ health: 'ok', columns: { type: 'selfSigned' } });
    expect(byName(cm, 'v17-good')).toMatchObject({ health: 'ok', status: 'Ready', columns: { issuer: 'ClusterIssuer/v17-selfsigned' } });
    expect(byName(cm, 'v17-orphan')?.health).toBe('error');
    expect(byName(cm, 'v17-orphan')?.problems).toContain('Issuer v17-missing-issuer does not exist.');

    const ro = byName(get('argo-rollouts'), 'v17-rollout')!;
    expect(ro.columns).toMatchObject({ strategy: 'canary', step: '1/3', weight: '25%' });
    expect(ro.problems.join('\n')).toMatch(/canary Service v17-web-canary does not exist/);
    expect(ro.problems.join('\n')).toMatch(/manual promotion/);
    expect(ro.problems.join('\n')).not.toMatch(/stable Service/);

    const gw = get('gateway-api')!;
    expect(gw.version).toBe('v1.2.1 (standard)');
    expect(byName(gw, 'v17-class')?.health).toBe('ok');
    expect(byName(gw, 'v17-gw')).toMatchObject({ health: 'ok', columns: { class: 'v17-class', routes: '1' } });
    const route = byName(gw, 'v17-route')!;
    expect(route.health).toBe('error');
    expect(route.problems).toEqual(expect.arrayContaining([`Backend Service ${NS}/v17-gone does not exist.`]));
    expect(route.problems.join('\n')).toMatch(/BackendNotFound/);
    expect(byName(gw, 'v17-lost-route')?.problems[0]).toBe(`Gateway ${NS}/v17-no-gateway does not exist.`);

    const keda = get('keda')!;
    expect(byName(keda, 'v17-scaler')).toMatchObject({ health: 'ok', status: 'Idle', columns: { target: 'Deployment/v17-worker', replicas: '0 / 5' } });
    expect(byName(keda, 'v17-orphan-scaler')?.problems.join()).toMatch(/Deployment\/v17-no-such-deployment does not exist/);
    const auth = byName(keda, 'v17-auth')!;
    expect(auth.problems).toEqual(['Secret v17-missing-secret does not exist.']);
    // Secret values never appear, only names and keys.
    expect(JSON.stringify(auth)).not.toContain('amqp://');

    // Namespace filter keeps the cross-namespace lookups working.
    const scoped = await h()['addons:list'](NS);
    expect(byName(scoped.addons.find((a) => a.id === 'gateway-api'), 'v17-route')?.problems).toEqual(route.problems);
    expect(scoped.addons.find((a) => a.id === 'cert-manager')?.items.some((i) => i.kind === 'ClusterIssuer')).toBe(true);
  }, 120000);

  it('traffic: Istio metrics through the service proxy', async () => {
    await waitFor(async () => (await h()['resource:list']({ resource: POD, namespace: NS, labelSelector: 'app=v17-prometheus' })).some((p) => p.status?.phase === 'Running' && p.status?.containerStatuses?.every((c: any) => c.ready)), 120000);
    await h()['settings:update']({ prometheusService: `${NS}/v17-prom:9090` });
    const t = await waitFor(async () => {
      const r = await h()['traffic:edges'](NS, '5m');
      return r.edges.length ? r : null;
    }, 60000, 2000);
    expect(t.meshes).toEqual({ istio: true, hubble: false });
    expect(t.service).toBe(`${NS}/v17-prom:9090`);
    expect(t.edges[0]).toMatchObject({ mesh: 'istio', source: { namespace: NS, name: 'v17-web' }, destination: { namespace: NS, name: 'v17-api' }, rps: 4.5 });
    // The stand-in answers every query with the same series, so errors and p95 equal the rate.
    expect(t.edges[0].errorRate).toBe(1);
    expect(t.edges[0].p95Ms).toBe(4.5);
    expect((await h()['traffic:edges']('other-ns', '1m')).edges).toEqual([]);
  }, 200000);
});
