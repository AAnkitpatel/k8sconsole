/**
 * v1.6 features against a DISPOSABLE cluster: network path check (compared with what the CNI really enforces),
 * upgrade impact, Prometheus and OpenCost through the service proxy (small busybox stand-ins), the MCP write
 * endpoint with in-app confirmation, and (optionally, K8SC_TEST_CLAUDE_CODE=1) the Claude Code provider.
 * Requires K8SC_TEST_KUBECONFIG. Everything is created in k8sc-demo with a v16- prefix and removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppController } from '../../build/app/src/main/controller';
import type { EventApi, EventName } from '../../build/app/src/shared/api';
import type { ResourceRef } from '../../build/app/src/shared/types';
import { findExecutable } from '../../build/app/src/main/executables';
import { findClaudeCode } from '../../build/app/src/main/executables';

const KUBECONFIG = process.env.K8SC_TEST_KUBECONFIG;
const NS = 'k8sc-demo';
const d = KUBECONFIG ? describe : describe.skip;
type Ev = { [E in EventName]: { event: E; payload: EventApi[E] } }[EventName];

const DEP: ResourceRef = { apiVersion: 'apps/v1', kind: 'Deployment', plural: 'deployments', namespaced: true };
const POD: ResourceRef = { apiVersion: 'v1', kind: 'Pod', plural: 'pods', namespaced: true };
const SVC: ResourceRef = { apiVersion: 'v1', kind: 'Service', plural: 'services', namespaced: true };
const CM: ResourceRef = { apiVersion: 'v1', kind: 'ConfigMap', plural: 'configmaps', namespaced: true };
const SECRET: ResourceRef = { apiVersion: 'v1', kind: 'Secret', plural: 'secrets', namespaced: true };
const NP: ResourceRef = { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', plural: 'networkpolicies', namespaced: true };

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

const promRange = JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { namespace: NS }, values: [[1764000000, '0.25'], [1764000060, '0.5']] }] } });
const promInstant = JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [{ metric: { job: 'v16' }, value: [1764000000, '1'] }] } });
const opencost = JSON.stringify({ code: 200, data: [{ [NS]: { name: NS, cpuCost: 1.5, ramCost: 0.5, pvCost: 0, networkCost: 0, totalCost: 2, totalEfficiency: 0.3 } }] });
const indent = (s: string) => s.replace(/^/gm, '    ');

const helmRelease = (() => {
  const rel = { name: 'v16-legacy', namespace: NS, version: 1, chart: { metadata: { name: 'legacy', version: '0.1.0' } }, manifest: '---\napiVersion: policy/v1beta1\nkind: PodDisruptionBudget\nmetadata:\n  name: v16-legacy\n' };
  return Buffer.from(gzipSync(Buffer.from(JSON.stringify(rel))).toString('base64')).toString('base64');
})();

const MANIFESTS = `
apiVersion: v1
kind: ConfigMap
metadata: { name: v16-fake-metrics, namespace: ${NS} }
data:
  query_range: |
${indent(promRange)}
  query: |
${indent(promInstant)}
  compute: |
${indent(opencost)}
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: v16-prometheus, namespace: ${NS} }
spec:
  replicas: 1
  selector: { matchLabels: { app: v16-prometheus } }
  template:
    metadata: { labels: { app: v16-prometheus, app.kubernetes.io/name: prometheus } }
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: httpd
          image: busybox:1.36
          command: ["httpd", "-f", "-p", "9090", "-h", "/www"]
          ports: [{ containerPort: 9090, name: web }]
          volumeMounts: [{ name: www, mountPath: /www }]
        - name: opencost
          image: busybox:1.36
          command: ["httpd", "-f", "-p", "9003", "-h", "/oc"]
          ports: [{ containerPort: 9003, name: http }]
          volumeMounts: [{ name: oc, mountPath: /oc }]
      volumes:
        - name: www
          configMap: { name: v16-fake-metrics, items: [{ key: query_range, path: api/v1/query_range }, { key: query, path: api/v1/query }] }
        - name: oc
          configMap: { name: v16-fake-metrics, items: [{ key: compute, path: allocation/compute }] }
---
apiVersion: v1
kind: Service
metadata: { name: v16-prom, namespace: ${NS}, labels: { app.kubernetes.io/name: prometheus } }
spec:
  selector: { app: v16-prometheus }
  ports: [{ name: web, port: 9090, targetPort: web }]
---
apiVersion: v1
kind: Service
metadata: { name: v16-opencost, namespace: ${NS} }
spec:
  selector: { app: v16-prometheus }
  ports: [{ name: http, port: 9003, targetPort: 9003 }]
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: v16-server, namespace: ${NS} }
spec:
  replicas: 1
  selector: { matchLabels: { app: v16-server } }
  template:
    metadata: { labels: { app: v16-server } }
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: httpd
          image: busybox:1.36
          command: ["sh", "-c", "mkdir -p /w && echo ok > /w/index.html && httpd -f -p 8080 -h /w"]
          ports: [{ containerPort: 8080, name: http }]
---
apiVersion: v1
kind: Service
metadata: { name: v16-server, namespace: ${NS} }
spec:
  selector: { app: v16-server }
  ports: [{ port: 80, targetPort: http }]
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: v16-client
  namespace: ${NS}
  annotations:
    kubectl.kubernetes.io/last-applied-configuration: '{"apiVersion":"extensions/v1beta1","kind":"Deployment","metadata":{"name":"v16-client"}}'
spec:
  replicas: 1
  selector: { matchLabels: { app: v16-client } }
  template:
    metadata: { labels: { app: v16-client, role: frontend } }
    spec:
      terminationGracePeriodSeconds: 1
      containers: [{ name: app, image: "busybox:1.36", command: ["sh", "-c", "sleep 3600"] }]
---
apiVersion: v1
kind: Secret
metadata:
  name: sh.helm.release.v1.v16-legacy.v1
  namespace: ${NS}
  labels: { owner: helm, name: v16-legacy, status: deployed, version: "1" }
type: helm.sh/release.v1
data:
  release: ${helmRelease}
`;

const DENY = `
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: v16-deny-server, namespace: ${NS} }
spec:
  podSelector: { matchLabels: { app: v16-server } }
  policyTypes: [Ingress]
`;
const ALLOW = `
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: v16-allow-frontend, namespace: ${NS} }
spec:
  podSelector: { matchLabels: { app: v16-server } }
  ingress:
    - from: [{ podSelector: { matchLabels: { role: frontend } } }]
      ports: [{ port: http }]
`;

d('v1.6 against a disposable cluster', () => {
  let dir = '';
  let ctrl: AppController;
  const events: Ev[] = [];
  const h = () => ctrl.handlers;
  const kubectl = findExecutable('kubectl', undefined);

  const cleanupObjects = async () => {
    for (const [ref, name] of [
      [DEP, 'v16-prometheus'], [DEP, 'v16-server'], [DEP, 'v16-client'], [SVC, 'v16-prom'], [SVC, 'v16-opencost'], [SVC, 'v16-server'],
      [CM, 'v16-fake-metrics'], [SECRET, 'sh.helm.release.v1.v16-legacy.v1'], [NP, 'v16-deny-server'], [NP, 'v16-allow-frontend'],
    ] as const) {
      await Promise.resolve(h()['resource:delete'](ref, NS, name)).catch(() => undefined);
    }
  };
  const podOf = async (app: string) => (await h()['resource:list']({ resource: POD, namespace: NS, labelSelector: `app=${app}` })).find((p) => p.status?.phase === 'Running' && !p.metadata.deletionTimestamp);
  /** Real connectivity, measured from inside the client pod. */
  const reaches = (clientPod: string) => {
    try {
      execFileSync(kubectl!, ['--kubeconfig', KUBECONFIG!, '-n', NS, 'exec', clientPod, '--', 'wget', '-q', '-T', '3', '-O', '-', `http://v16-server.${NS}.svc`], { stdio: 'pipe', timeout: 15000 });
      return true;
    } catch {
      return false;
    }
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'k8sc-v16-'));
    ctrl = new AppController({
      userDataDir: join(dir, 'ud'),
      home: join(dir, 'home'),
      envKubeconfig: KUBECONFIG,
      autosuggestPlugin: resolve(__dirname, '../../build/app/resources/shell/zsh-autosuggestions.zsh'),
      emit: (event, payload) => events.push({ event, payload } as Ev),
      appInfo: () => ({ version: 't', electron: '-', chrome: '-', node: '-', platform: '-' }),
      dialogs: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => null, openExternal: async () => undefined },
    });
    const { contexts } = await h()['kubeconfig:list']();
    expect((await h()['cluster:connect'](contexts[0].id)).state).toBe('connected');
    await cleanupObjects();
    await waitFor(async () => !(await h()['resource:list']({ resource: POD, namespace: NS })).some((x) => /^v16-/.test(x.metadata.name)), 90000);
    const r = await h()['resource:apply'](MANIFESTS, { dryRun: false, mode: 'apply' });
    expect(r.filter((x) => !x.ok)).toEqual([]);
    await waitFor(async () => (await podOf('v16-prometheus')) && (await podOf('v16-server')) && (await podOf('v16-client')), 120000);
  }, 240000);

  afterAll(async () => {
    if (ctrl) {
      await Promise.resolve(h()['mcp:setEnabled'](false)).catch(() => undefined);
      await cleanupObjects();
    }
    ctrl?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }, 90000);

  it('network path: static analysis matches what the cluster enforces', async () => {
    const client = (await podOf('v16-client'))!.metadata.name;
    const req = { srcNamespace: NS, srcPod: client, dstKind: 'Service' as const, dstNamespace: NS, dstName: 'v16-server', port: 80 };
    const open = await h()['netpath:check'](req);
    expect(open.allowed).toBe(true);
    expect(open.results[0].port).toBe(8080);
    expect(open.results[0].ingress.isolated).toBe(false);
    if (kubectl) expect(await waitFor(() => reaches(client), 30000, 2000)).toBe(true);

    expect((await h()['resource:apply'](DENY, { dryRun: false, mode: 'apply' }))[0].ok).toBe(true);
    const denied = await h()['netpath:check'](req);
    expect(denied.allowed).toBe(false);
    expect(denied.results[0].ingress.policies).toEqual(['v16-deny-server']);
    expect(denied.results[0].summary).toMatch(/ingress policy on the destination/);
    if (kubectl) expect(await waitFor(() => !reaches(client), 60000, 2000)).toBe(true);

    expect((await h()['resource:apply'](ALLOW, { dryRun: false, mode: 'apply' }))[0].ok).toBe(true);
    const allowed = await h()['netpath:check'](req);
    expect(allowed.allowed).toBe(true);
    expect(allowed.results[0].ingress.matches[0]).toMatchObject({ policy: 'v16-allow-frontend', rule: 0 });
    if (kubectl) expect(await waitFor(() => reaches(client), 60000, 2000)).toBe(true);
    // A pod without the frontend label is still blocked (checked statically from the Prometheus stand-in).
    const other = (await podOf('v16-prometheus'))!.metadata.name;
    expect((await h()['netpath:check']({ ...req, srcPod: other })).allowed).toBe(false);
    // A port the policy does not open.
    expect((await h()['netpath:check']({ ...req, dstKind: 'Pod', dstName: (await podOf('v16-server'))!.metadata.name, port: 9999 })).allowed).toBe(false);
    await expect(Promise.resolve(h()['netpath:check']({ ...req, dstKind: 'Node' as never }))).rejects.toThrow(/Pod or a Service/);
  }, 200000);

  it('upgrade impact: Helm manifests, deprecated API calls, old manifests and kubelet skew', async () => {
    // Make a real request to an API version removed in 1.32, so the API server counts it.
    const rest = (ctrl as unknown as { session: { rest: { get: (p: string) => Promise<unknown> } } }).session.rest;
    await rest.get('/apis/flowcontrol.apiserver.k8s.io/v1beta3/flowschemas').catch(() => undefined);
    const r = await h()['upgrade:impact']('1.32');
    expect(r.from).toBe('1.31');
    expect(r.steps).toEqual(['1.32']);
    const ids = r.findings.map((f) => f.id);
    expect(ids).toContain(`helm:${NS}/v16-legacy`);
    expect(ids).toContain('api-calls:flowcontrol.apiserver.k8s.io/v1beta3/flowschemas');
    expect(ids.some((i) => i.startsWith(`removed-api:Deployment/${NS}/v16-client:extensions/v1beta1`))).toBe(true);
    expect(r.counts.blocker).toBeGreaterThanOrEqual(2);
    expect(r.helmReleases).toBeGreaterThanOrEqual(1);
    expect(r.nodes).toBeGreaterThanOrEqual(1);
    expect(r.findings.some((f) => f.category === 'kubelet')).toBe(false);
    // Four minors ahead: the 1.31 kubelet would be too old.
    const far = await h()['upgrade:impact']('1.35');
    expect(far.steps).toEqual(['1.32', '1.33', '1.34', '1.35']);
    expect(far.findings.some((f) => f.category === 'kubelet' && f.severity === 'blocker')).toBe(true);
    await expect(Promise.resolve(h()['upgrade:impact']('latest'))).rejects.toThrow(/Kubernetes version/);
  }, 120000);

  it('Prometheus and OpenCost through the API server service proxy', async () => {
    await h()['settings:update']({ prometheusService: `${NS}/v16-prom:9090`, openCostService: `${NS}/v16-opencost:9003` });
    const st = await h()['metrics:integrations']();
    expect(st).toMatchObject({ enabled: true, prometheus: { service: `${NS}/v16-prom:9090`, detected: false }, openCost: { service: `${NS}/v16-opencost:9003` } });
    const hist = await waitFor(async () => {
      const x = await h()['metrics:history'](NS, '1h');
      return x.charts[0].series.length ? x : null;
    }, 60000, 2000);
    expect(hist.charts[0].series[0].values).toEqual([0.25, 0.5]);
    const oc = await h()['opencost:allocation']('7d', 'namespace');
    expect(oc.lines[0]).toMatchObject({ name: NS, totalCost: 2 });
    // Detection: the stand-in carries the Prometheus app label.
    await h()['settings:update']({ prometheusService: '', openCostService: '' });
    const detected = await h()['metrics:integrations']();
    expect(detected.prometheus?.detected).toBe(true);
    await h()['settings:update']({ metricsIntegrations: false });
    expect((await h()['metrics:integrations']()).enabled).toBe(false);
    await h()['settings:update']({ metricsIntegrations: true });
  }, 120000);

  it('MCP write endpoint: dry run, then the change waits for approval in the app', async () => {
    const port = 38291;
    await h()['mcp:setEnabled'](true, port);
    const st = await h()['mcp:setWriteEnabled'](true);
    expect(st.running).toBe(true);
    expect(st.writeUrl).toBe(`http://127.0.0.1:${port}/mcp/write`);
    expect(st.writeToken).toBeTruthy();
    expect(st.writeToken).not.toBe(st.token);
    const call = (url: string, token: string, name: string, args: unknown) =>
      fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }).then((r) => r.json());
    const scale = (n: number) => call(st.writeUrl, st.writeToken!, 'scale_workload', { kind: 'Deployment', namespace: NS, name: 'v16-client', replicas: n, reason: 'integration test' });
    const replicas = async () => (await h()['resource:get'](DEP, NS, 'v16-client')).spec.replicas;

    // The read endpoint does not know write tools.
    expect((await call(st.url, st.token, 'scale_workload', {})).error.message).toMatch(/Unknown tool/);

    // Deny.
    const before = events.length;
    const denied = scale(2);
    const pending = await waitFor(() => events.slice(before).find((e) => e.event === 'mcp:confirm' && e.payload.state === 'pending'));
    const req = (pending.payload as { request: { id: string; summary: string; details: string; reason?: string } }).request;
    expect(req.summary).toBe(`Scale Deployment ${NS}/v16-client to 2 replicas`);
    expect(req.details).toBe('replicas: 1 → 2');
    expect(req.reason).toBe('integration test');
    expect((await h()['mcp:pending']()).map((x) => x.id)).toEqual([req.id]);
    expect(await h()['mcp:answer'](req.id, false)).toBe(true);
    const d1 = await denied;
    expect(d1.result.isError).toBe(true);
    expect(d1.result.content[0].text).toMatch(/did not approve/);
    expect(await replicas()).toBe(1);

    // Approve.
    const mark = events.length;
    const approved = scale(2);
    const p2 = await waitFor(() => events.slice(mark).find((e) => e.event === 'mcp:confirm' && e.payload.state === 'pending'));
    await h()['mcp:answer']((p2.payload as { request: { id: string } }).request.id, true);
    const a1 = await approved;
    expect(a1.result.isError).toBeFalsy();
    expect(await replicas()).toBe(2);

    // A change the server rejects fails at the dry run and never asks.
    const mark2 = events.length;
    const bad = await call(st.writeUrl, st.writeToken!, 'set_image', { kind: 'Deployment', namespace: NS, name: 'v16-client', container: 'nope', image: 'busybox:1.37' });
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content[0].text).toMatch(/no container named nope/);
    expect(events.slice(mark2).some((e) => e.event === 'mcp:confirm')).toBe(false);

    // Back to one replica, through the same path.
    const mark3 = events.length;
    const back = scale(1);
    const p3 = await waitFor(() => events.slice(mark3).find((e) => e.event === 'mcp:confirm' && e.payload.state === 'pending'));
    await h()['mcp:answer']((p3.payload as { request: { id: string } }).request.id, true);
    await back;
    expect(await replicas()).toBe(1);

    // Turning the write endpoint off removes it.
    await h()['mcp:setWriteEnabled'](false);
    // The restart closed pooled keep-alive sockets; a fresh connection sees the new server.
    const status = async () => {
      try {
        return (await fetch(st.writeUrl, { method: 'POST', headers: { authorization: `Bearer ${st.writeToken}` }, body: '{}' })).status;
      } catch {
        return (await fetch(st.writeUrl, { method: 'POST', headers: { authorization: `Bearer ${st.writeToken}` }, body: '{}' })).status;
      }
    };
    expect(await status()).toBe(404);
    await h()['mcp:setEnabled'](false);
  }, 120000);

  const cc = process.env.K8SC_TEST_CLAUDE_CODE === '1' && findClaudeCode(process.env.HOME ?? '') ? it : it.skip;
  cc('Claude Code provider answers with K8sConsole tools (real claude, small model)', async () => {
    await h()['settings:update']({ assistantProvider: 'claude-code', assistantModel: 'claude-haiku-5-5', assistantEffort: 'low' });
    const st = await h()['assistant:status']();
    expect(st).toMatchObject({ provider: 'claude-code', configured: true });
    const id = 'v16-cc';
    const mark = events.length;
    await h()['assistant:send'](id, `Use the list_resources tool to list Deployments in namespace ${NS}, then reply with only the names that start with v16-, comma separated.`);
    const done = await waitFor(() => events.slice(mark).find((e) => e.event === 'assistant:event' && e.payload.conversationId === id && e.payload.type === 'done'), 180000, 1000);
    expect(done).toBeTruthy();
    const mine = events.slice(mark).filter((e) => e.event === 'assistant:event' && e.payload.conversationId === id).map((e) => e.payload as EventApi['assistant:event']);
    expect(mine.filter((e) => e.type === 'error')).toEqual([]);
    expect(mine.some((e) => e.type === 'tool' && e.tool?.name === 'list_resources')).toBe(true);
    const text = mine.filter((e) => e.type === 'text').map((e) => e.text).join('');
    expect(text).toContain('v16-client');
    await h()['assistant:reset'](id);
    await h()['settings:update']({ assistantProvider: 'api', assistantModel: 'claude-opus-5-5', assistantEffort: 'medium' });
  }, 240000);
});
