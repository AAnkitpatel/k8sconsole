/**
 * v1.5 diagnosis features against a DISPOSABLE cluster: Issues, certificates, change history, compare inputs,
 * set image, debug containers, object search and the expanded audit.
 * Requires K8SC_TEST_KUBECONFIG. Every object created here lives in k8sc-demo and is removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppController } from '../../build/app/src/main/controller';
import type { EventApi, EventName } from '../../build/app/src/shared/api';
import type { ResourceRef } from '../../build/app/src/shared/types';

const KUBECONFIG = process.env.K8SC_TEST_KUBECONFIG;
const NS = 'k8sc-demo';
const d = KUBECONFIG ? describe : describe.skip;
type Ev = { [E in EventName]: { event: E; payload: EventApi[E] } }[EventName];

const DEP: ResourceRef = { apiVersion: 'apps/v1', kind: 'Deployment', plural: 'deployments', namespaced: true };
const POD: ResourceRef = { apiVersion: 'v1', kind: 'Pod', plural: 'pods', namespaced: true };
const SVC: ResourceRef = { apiVersion: 'v1', kind: 'Service', plural: 'services', namespaced: true };
const SECRET: ResourceRef = { apiVersion: 'v1', kind: 'Secret', plural: 'secrets', namespaced: true };
const ING: ResourceRef = { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', plural: 'ingresses', namespaced: true };
const CM: ResourceRef = { apiVersion: 'v1', kind: 'ConfigMap', plural: 'configmaps', namespaced: true };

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

const b64 = (s: string) => Buffer.from(s).toString('base64');
const leaf = readFileSync(resolve(__dirname, '../fixtures/certs/leaf.pem'), 'utf8');

const MANIFESTS = `
apiVersion: apps/v1
kind: Deployment
metadata: { name: v15-bad-image, namespace: ${NS} }
spec:
  replicas: 1
  selector: { matchLabels: { app: v15-bad-image } }
  template:
    metadata: { labels: { app: v15-bad-image } }
    spec:
      containers: [{ name: app, image: "registry.invalid/k8sc/nope:0" }]
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: v15-target, namespace: ${NS} }
spec:
  replicas: 1
  selector: { matchLabels: { app: v15-target } }
  template:
    metadata: { labels: { app: v15-target } }
    spec:
      terminationGracePeriodSeconds: 1
      containers: [{ name: app, image: "busybox:1.36", command: ["sh", "-c", "sleep 3600"] }]
---
apiVersion: v1
kind: Service
metadata: { name: v15-orphan, namespace: ${NS} }
spec:
  selector: { app: v15-nothing-has-this-label }
  ports: [{ port: 80 }]
---
apiVersion: v1
kind: Secret
metadata: { name: v15-tls, namespace: ${NS} }
type: kubernetes.io/tls
data:
  tls.crt: ${b64(leaf)}
  tls.key: ${b64('placeholder: the API server only checks that the key exists')}
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: v15-tls, namespace: ${NS} }
spec:
  tls: [{ hosts: [shop.example.com], secretName: v15-tls }]
  rules:
    - host: shop.example.com
      http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: web, port: { number: 80 } } } }] }
`;

d('v1.5 diagnosis features (disposable cluster)', () => {
  let dir: string;
  let ctrl: AppController;
  const events: Ev[] = [];
  const h = () => ctrl.handlers;
  const changes = async (q: Parameters<AppController['handlers']['changes:list']>[0]) => await h()['changes:list'](q);
  const changeStatus = async () => await h()['changes:status']();

  const cleanupObjects = async () => {
    for (const [ref, name] of [[DEP, 'v15-bad-image'], [DEP, 'v15-target'], [SVC, 'v15-orphan'], [ING, 'v15-tls'], [SECRET, 'v15-tls'], [CM, 'v15-history']] as const) {
      await Promise.resolve(h()['resource:delete'](ref, NS, name)).catch(() => undefined);
    }
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'k8sc-v15-'));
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
    await waitFor(async () => !(await h()['resource:list']({ resource: DEP, namespace: NS })).some((x) => x.metadata.name.startsWith('v15-')), 60000);
    const r = await h()['resource:apply'](MANIFESTS, { dryRun: false, mode: 'apply' });
    expect(r.every((x) => x.ok)).toBe(true);
  }, 120000);

  afterAll(async () => {
    if (ctrl) await cleanupObjects();
    ctrl?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it('records changes made after connecting, with field diffs, hashed Secret values and the field manager', async () => {
    const st = await waitFor(async () => {
      const s = await changeStatus();
      return s.enabled && s.kinds.length && s.kinds.every((k) => k.state === 'live') ? s : null;
    }, 30000);
    expect(st.scope).toBe('cluster');
    await h()['resource:apply'](`apiVersion: v1\nkind: ConfigMap\nmetadata: { name: v15-history, namespace: ${NS} }\ndata: { mode: blue }\n`, { dryRun: false, mode: 'apply' });
    await h()['resource:apply'](`apiVersion: v1\nkind: ConfigMap\nmetadata: { name: v15-history, namespace: ${NS} }\ndata: { mode: green, extra: x }\n`, { dryRun: false, mode: 'apply' });
    const mod = await waitFor(async () => (await changes({ kind: 'ConfigMap', name: 'v15-history' })).find((c) => c.type === 'MODIFIED'), 30000);
    expect(mod.changes).toEqual(expect.arrayContaining([{ path: 'data.mode', before: 'blue', after: 'green' }, { path: 'data.extra', before: undefined, after: 'x' }]));
    expect(mod.actor).toBe('k8sconsole');
    expect((await changes({ kind: 'ConfigMap', name: 'v15-history' })).some((c) => c.type === 'ADDED')).toBe(true);
    // The TLS Secret was created after connecting: its values only ever appear as hashes.
    expect(JSON.stringify(await changes({ kind: 'Secret' }))).not.toContain(b64(leaf).slice(0, 40));
  });

  it('lists current issues: crash loop, bad image and a Service without pods, and ranks critical first', async () => {
    const r = await waitFor(async () => {
      const x = await h()['issues:list'](NS);
      const reasons = x.issues.map((i) => `${i.reason}:${i.target.name}`);
      return reasons.includes('NoEndpoints:v15-orphan') && reasons.some((s) => /^(ImagePullBackOff|ErrImagePull):v15-bad-image$/.test(s)) && x.issues.some((i) => i.target.name === 'crasher') ? x : null;
    }, 120000, 2000);
    const bad = r.issues.find((i) => i.target.name === 'v15-bad-image')!;
    expect(bad).toMatchObject({ severity: 'critical', target: { kind: 'Deployment', namespace: NS } });
    expect(bad.pods?.[0]).toMatch(/^v15-bad-image-/);
    const sev = r.issues.map((i) => i.severity);
    expect(sev.indexOf('warning') === -1 || sev.lastIndexOf('critical') < sev.indexOf('warning')).toBe(true);
  });

  it('reads TLS certificates (metadata only) and links them to the Ingress', async () => {
    const r = await h()['certs:list'](NS);
    const c = r.certificates.find((x) => x.secret === 'v15-tls')!;
    expect(c).toMatchObject({ subject: 'shop.example.com', sans: ['shop.example.com', 'www.shop.example.com'], usedBy: [`${NS}/v15-tls`], isCA: false });
    expect(c.daysLeft).toBeGreaterThan(3000);
    expect(JSON.stringify(r)).not.toContain('BEGIN CERTIFICATE');
    expect(JSON.stringify(r)).not.toContain('placeholder');
  });

  it('sets an image with a dry run first, then for real, and the change is recorded', async () => {
    await h()['action:setImage'](DEP, NS, 'v15-target', [{ container: 'app', image: 'busybox:1.36.1' }], true);
    expect((await h()['resource:get'](DEP, NS, 'v15-target')).spec.template.spec.containers[0].image).toBe('busybox:1.36');
    await h()['action:setImage'](DEP, NS, 'v15-target', [{ container: 'app', image: 'busybox:1.36.1' }], false);
    expect((await h()['resource:get'](DEP, NS, 'v15-target')).spec.template.spec.containers[0].image).toBe('busybox:1.36.1');
    const rec = await waitFor(async () => (await changes({ kind: 'Deployment', name: 'v15-target' })).find((c) => c.summary.some((s) => s.startsWith('image app'))), 30000);
    expect(rec.summary[0]).toBe('image app: busybox:1.36 → busybox:1.36.1');
    await expect(Promise.resolve().then(() => h()['action:setImage'](DEP, NS, 'v15-target', [{ container: 'app', image: 'bad image' }], true))).rejects.toThrow(/Invalid image/);
  }, 60000);

  it('adds an ephemeral debug container and opens a shell in it', async () => {
    const pod = await waitFor(async () => {
      const pods = await h()['resource:list']({ resource: POD, namespace: NS, labelSelector: 'app=v15-target' });
      return pods.find((p) => p.status?.phase === 'Running' && !p.metadata.deletionTimestamp && p.spec.containers[0].image === 'busybox:1.36.1' && p.status?.containerStatuses?.[0]?.ready);
    }, 120000, 1000);
    const { container } = await h()['action:debugPod'](NS, pod.metadata.name, 'app', 'busybox:1.36');
    expect(container).toMatch(/^debugger-[0-9a-f]{6}$/);
    const live = await h()['resource:get'](POD, NS, pod.metadata.name);
    expect(live.spec.ephemeralContainers.map((c: any) => c.name)).toContain(container);
    const { sessionId } = await h()['exec:start']({ namespace: NS, pod: pod.metadata.name, container, cols: 100, rows: 30 });
    await new Promise((r) => setTimeout(r, 1000));
    // The debug container shares the target's process namespace, so it sees the target's sleep.
    await h()['exec:input'](sessionId, 'echo K8SC_$((40+2)); ps | grep -c "sleep 3600"\n');
    const out = await waitFor(() => {
      const t = events.filter((e) => e.event === 'exec:data' && e.payload.sessionId === sessionId).map((e) => (e.payload as any).data ?? '').join('');
      return t.includes('K8SC_42') ? t : null;
    }, 20000);
    expect(out).toContain('K8SC_42');
    await h()['exec:input'](sessionId, 'exit\n');
  }, 180000);

  it('finds objects by name for the command palette', async () => {
    const hits = await h()['search:objects']('v15-tar', NS);
    expect(hits.some((x) => x.kind === 'Deployment' && x.name === 'v15-target')).toBe(true);
    expect(await h()['search:objects']('', NS)).toEqual([]);
  });

  it('runs the expanded audit with reliability and efficiency checks and framework labels', async () => {
    const r = await h()['security:scan'](NS);
    const rules = new Set(r.findings.map((f) => f.rule));
    expect(rules.has('single-replica')).toBe(true);
    expect(rules.has('ingress-no-tls') || rules.has('no-pdb') || rules.has('no-spread')).toBe(true);
    expect(r.categories?.reliability).toBeGreaterThan(0);
    expect(r.findings.some((f) => f.framework?.length)).toBe(true);
  });
});
