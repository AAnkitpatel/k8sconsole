import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alignSeries, detectOpenCost, detectPrometheus, historyQueries, parseOpenCost, parsePromResponse, parseServiceTarget, serviceProxyPath, stepFor } from '../../build/app/src/shared/integrations';
import { Integrations } from '../../build/app/src/main/integrations';
import { ConfirmBroker, planWrite, runWriteTool, validateWriteInput, WRITE_TOOLS } from '../../build/app/src/main/mcp-write';
import { McpServer } from '../../build/app/src/main/mcp';
import { ClaudeCodeAssistant, claudeCodeArgs, describeClaudeCodeError, mapClaudeCodeLine } from '../../build/app/src/main/claude-code';
import { findClaudeCode } from '../../build/app/src/main/executables';
import { sanitizeSettings } from '../../build/app/src/main/settings';
import { KubeRest } from '../../build/app/src/main/kube/rest';
import { DEFAULT_SETTINGS, type ApiResourceInfo, type AssistantEvent } from '../../build/app/src/shared/types';
import type { AssistantToolHost } from '../../build/app/src/main/assistant';
import { json, startMockApi } from './mock-api';

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup) await c();
  cleanup = [];
});

const DISCOVERY: ApiResourceInfo[] = [
  { group: '', version: 'v1', apiVersion: 'v1', kind: 'Service', plural: 'services', namespaced: true, verbs: ['list', 'get'] },
  { group: '', version: 'v1', apiVersion: 'v1', kind: 'Node', plural: 'nodes', namespaced: false, verbs: ['list', 'get', 'patch'] },
  { group: 'apps', version: 'v1', apiVersion: 'apps/v1', kind: 'Deployment', plural: 'deployments', namespaced: true, verbs: ['list', 'get', 'patch'] },
  { group: 'batch', version: 'v1', apiVersion: 'batch/v1', kind: 'CronJob', plural: 'cronjobs', namespaced: true, verbs: ['list', 'get'] },
  { group: 'batch', version: 'v1', apiVersion: 'batch/v1', kind: 'Job', plural: 'jobs', namespaced: true, verbs: ['list', 'create'] },
];

describe('Prometheus and OpenCost helpers', () => {
  it('parses and formats service targets', () => {
    expect(parseServiceTarget('monitoring/prometheus-server:80')).toEqual({ namespace: 'monitoring', name: 'prometheus-server', port: '80', scheme: 'http' });
    expect(parseServiceTarget('monitoring/https:prom:web')).toEqual({ namespace: 'monitoring', name: 'prom', port: 'web', scheme: 'https' });
    for (const bad of ['', 'prom:80', 'a/b', 'A/b:80', 'a/b:80/../x', 'a/b:80?x=1', 'a/ftp:b:80', 42]) expect(parseServiceTarget(bad)).toBeNull();
    expect(serviceProxyPath({ namespace: 'm', name: 'p', port: '9090', scheme: 'http' }, '/api/v1/query')).toBe('/api/v1/namespaces/m/services/p:9090/proxy/api/v1/query');
    expect(serviceProxyPath({ namespace: 'm', name: 'p', port: '9090', scheme: 'https' }, 'x')).toBe('/api/v1/namespaces/m/services/https:p:9090/proxy/x');
  });

  it('detects Prometheus and OpenCost services', () => {
    const svc = (namespace: string, name: string, ports: Array<{ name?: string; port: number }>, labels?: Record<string, string>) => ({ metadata: { namespace, name, labels }, spec: { ports } });
    const list = [svc('monitoring', 'prometheus-alertmanager', [{ port: 9093 }]), svc('monitoring', 'prometheus-server', [{ name: 'http', port: 80 }]), svc('monitoring', 'prometheus-operated', [{ name: 'web', port: 9090 }]), svc('opencost', 'opencost', [{ name: 'http-ui', port: 9090 }, { name: 'http', port: 9003 }])];
    expect(detectPrometheus(list)).toEqual({ namespace: 'monitoring', name: 'prometheus-operated', port: '9090', scheme: 'http' });
    expect(detectPrometheus([list[0], list[1]])).toEqual({ namespace: 'monitoring', name: 'prometheus-server', port: '80', scheme: 'http' });
    expect(detectPrometheus([svc('obs', 'metrics', [{ port: 9090 }], { 'app.kubernetes.io/name': 'prometheus' })])?.name).toBe('metrics');
    expect(detectPrometheus([list[0]])).toBeNull();
    expect(detectOpenCost(list)).toEqual({ namespace: 'opencost', name: 'opencost', port: '9003', scheme: 'http' });
  });

  it('parses Prometheus responses and aligns series', () => {
    const matrix = parsePromResponse({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { namespace: 'a' }, values: [[100, '1'], [115, '2']] }, { metric: { namespace: 'b' }, values: [[115, 'NaN']] }] } });
    expect(matrix).toHaveLength(2);
    const a = alignSeries(matrix);
    expect(a.t).toEqual([100000, 115000]);
    expect(a.values[0]).toEqual([1, 2]);
    expect(Number.isNaN(a.values[1][0])).toBe(true);
    expect(parsePromResponse({ status: 'success', data: { resultType: 'vector', result: [{ metric: {}, value: [1, '3.5'] }] } })[0].points).toEqual([[1, 3.5]]);
    expect(() => parsePromResponse({ status: 'error', error: 'parse error at char 3' })).toThrow(/parse error/);
    expect(stepFor(3600)).toBe(30);
    expect(stepFor(60)).toBe(15);
  });

  it('builds history queries that only embed validated namespaces', () => {
    expect(historyQueries('')[0].query).toBe('sum(rate(container_cpu_usage_seconds_total{container!="",container!="POD",pod!=""}[5m]))');
    expect(historyQueries('shop')[2]).toMatchObject({ by: 'pod' });
    expect(historyQueries('shop')[0].query).toContain('namespace="shop"');
  });

  it('parses OpenCost allocation', () => {
    const lines = parseOpenCost({ code: 200, data: [{ shop: { name: 'shop', cpuCost: 1, ramCost: 2, pvCost: 0.5, networkCost: 0, totalCost: 3.5, totalEfficiency: 0.4 }, __idle__: { name: '__idle__', totalCost: 9 } }] });
    expect(lines.map((l) => l.name)).toEqual(['__idle__', 'shop']);
    expect(lines[1]).toMatchObject({ cpuCost: 1, ramCost: 2, totalCost: 3.5, totalEfficiency: 0.4 });
    expect(() => parseOpenCost({ code: 500, message: 'boom' })).toThrow(/boom/);
  });

  it('queries Prometheus and OpenCost through the API server service proxy', async () => {
    const api = await startMockApi((r, res) => {
      if (r.url.pathname === '/api/v1/services') return json(res, 200, { items: [{ metadata: { namespace: 'monitoring', name: 'prometheus-operated' }, spec: { ports: [{ port: 9090 }] } }, { metadata: { namespace: 'opencost', name: 'opencost' }, spec: { ports: [{ port: 9003 }] } }] });
      if (r.url.pathname === '/api/v1/namespaces/monitoring/services/prometheus-operated:9090/proxy/api/v1/query_range') return json(res, 200, { status: 'success', data: { resultType: 'matrix', result: [{ metric: { namespace: 'shop' }, values: [[1, '0.5']] }] } });
      if (r.url.pathname === '/api/v1/namespaces/monitoring/services/prometheus-operated:9090/proxy/api/v1/query') return json(res, 200, { status: 'success', data: { resultType: 'vector', result: [] } });
      if (r.url.pathname === '/api/v1/namespaces/opencost/services/opencost:9003/proxy/allocation/compute') return json(res, 200, { code: 200, data: [{ shop: { name: 'shop', totalCost: 4 } }] });
      json(res, 404, { kind: 'Status', code: 404, message: 'not found' });
    });
    cleanup.push(api.close);
    let settings = { ...DEFAULT_SETTINGS };
    const i = new Integrations(new KubeRest(api.kc), DISCOVERY, () => settings);
    expect(await i.status()).toMatchObject({ enabled: true, prometheus: { service: 'monitoring/prometheus-operated:9090', detected: true }, openCost: { service: 'opencost/opencost:9003' } });
    const h = await i.history('shop', '6h');
    expect(h.charts).toHaveLength(4);
    expect(h.charts[0].series[0].values).toEqual([0.5]);
    const qr = api.requests.find((r) => r.url.pathname.endsWith('/query_range'))!;
    expect(qr.method).toBe('GET');
    expect(Number(qr.url.searchParams.get('end')) - Number(qr.url.searchParams.get('start'))).toBe(6 * 3600);
    expect(await i.query('up')).toEqual([]);
    await expect(i.query('x'.repeat(2001))).rejects.toThrow(/1-2000/);
    const oc = await i.openCost('7d', 'namespace');
    expect(oc.lines[0]).toMatchObject({ name: 'shop', totalCost: 4 });
    expect(api.requests.find((r) => r.url.pathname.endsWith('/allocation/compute'))!.url.searchParams.get('window')).toBe('7d');
    // Only GET requests are ever made.
    expect(api.requests.every((r) => r.method === 'GET')).toBe(true);
    // Turned off: nothing is queried.
    settings = { ...settings, metricsIntegrations: false };
    i.invalidate();
    expect(await i.status()).toEqual({ enabled: false, notes: [] });
    await expect(i.query('up')).rejects.toThrow(/turned off/);
  });

  it('sanitizes the new settings', () => {
    const s = sanitizeSettings({ metricsIntegrations: false, prometheusService: 'monitoring/prom:9090', openCostService: 'not valid', assistantProvider: 'claude-code', claudeCodePath: '/usr/bin/claude', mcpWriteEnabled: true });
    expect(s).toMatchObject({ metricsIntegrations: false, prometheusService: 'monitoring/prom:9090', openCostService: '', assistantProvider: 'claude-code', claudeCodePath: '/usr/bin/claude', mcpWriteEnabled: true });
    expect(sanitizeSettings({ assistantProvider: 'other', claudeCodePath: 'x\ny' })).toMatchObject({ assistantProvider: 'api', claudeCodePath: '' });
  });
});

describe('MCP write endpoint', () => {
  const deployment = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' }, spec: { template: { spec: { containers: [{ name: 'app', image: 'web:1' }] } } } };

  it('validates write tool input', () => {
    expect(WRITE_TOOLS.map((t) => t.name)).toEqual(['scale_workload', 'restart_workload', 'set_image', 'cordon_node', 'trigger_cronjob', 'apply_manifest']);
    expect(validateWriteInput('scale_workload', { kind: 'Deployment', namespace: 'a', name: 'b', replicas: 3 })).toBeNull();
    expect(validateWriteInput('scale_workload', { kind: 'DaemonSet', namespace: 'a', name: 'b', replicas: 3 })).toMatch(/kind/);
    expect(validateWriteInput('scale_workload', { kind: 'Deployment', namespace: 'a', name: 'b', replicas: -1 })).toMatch(/replicas/);
    expect(validateWriteInput('set_image', { kind: 'Deployment', namespace: 'a', name: 'b', container: 'app', image: 'x;rm -rf /' })).toMatch(/image/);
    expect(validateWriteInput('cordon_node', { name: 'n1', cordon: 'yes' })).toMatch(/cordon/);
    expect(validateWriteInput('apply_manifest', { yaml: '' })).toMatch(/yaml/);
    expect(validateWriteInput('delete_everything', {})).toMatch(/unknown/);
    expect(validateWriteInput('restart_workload', { kind: 'Deployment', namespace: 'a', name: 'b', reason: 'x'.repeat(501) })).toMatch(/reason/);
  });

  it('dry-runs, asks the user, and only writes after approval', async () => {
    const api = await startMockApi((r, res) => {
      if (r.method === 'GET' && r.url.pathname === '/apis/apps/v1/namespaces/shop/deployments/web/scale') return json(res, 200, { spec: { replicas: 2 } });
      if (r.method === 'GET' && r.url.pathname === '/apis/apps/v1/namespaces/shop/deployments/web') return json(res, 200, deployment);
      json(res, 200, {});
    });
    cleanup.push(api.close);
    const ctx = { rest: new KubeRest(api.kc), discovery: DISCOVERY, defaultNamespace: 'default' };
    const events: any[] = [];
    const broker = new ConfirmBroker((e) => events.push(e), 5000);

    const plan = await planWrite(ctx, 'scale_workload', { kind: 'Deployment', namespace: 'shop', name: 'web', replicas: 5, reason: 'traffic spike' });
    expect(plan.summary).toBe('Scale Deployment shop/web to 5 replicas');
    expect(plan.details).toBe('replicas: 2 → 5');
    const writes = () => api.requests.filter((r) => r.method !== 'GET');
    expect(writes()).toHaveLength(1);
    expect(writes()[0].url.searchParams.get('dryRun')).toBe('All');

    // Denied: nothing beyond the dry run is sent.
    const denied = runWriteTool(ctx, broker, 'scale_workload', { kind: 'Deployment', namespace: 'shop', name: 'web', replicas: 5 });
    await new Promise((r) => setTimeout(r, 50));
    expect(broker.list()).toHaveLength(1);
    broker.answer(broker.list()[0].id, false);
    await expect(denied).rejects.toThrow(/did not approve/);
    expect(writes().filter((r) => !r.url.searchParams.get('dryRun'))).toHaveLength(0);

    // Approved: the real write follows.
    const approved = runWriteTool(ctx, broker, 'set_image', { kind: 'Deployment', namespace: 'shop', name: 'web', container: 'app', image: 'web:2' });
    await new Promise((r) => setTimeout(r, 50));
    const pending = broker.list()[0];
    expect(pending.details).toBe('app: web:1 → web:2');
    broker.answer(pending.id, true);
    expect(await approved).toBe('Set app in Deployment shop/web to web:2.');
    const real = writes().filter((r) => !r.url.searchParams.get('dryRun'));
    expect(real).toHaveLength(1);
    expect(JSON.parse(real[0].body).spec.template.spec.containers[0].image).toBe('web:2');
    expect(events.filter((e) => e.state === 'pending')).toHaveLength(2);
    expect(events.filter((e) => e.state === 'done').map((e) => e.approved)).toEqual([false, true]);
  });

  it('times out as denied and refuses when the dry run fails', async () => {
    const api = await startMockApi((r, res) => {
      if (r.method === 'GET') return json(res, 200, { metadata: { name: 'n1' }, spec: {} });
      json(res, 403, { kind: 'Status', code: 403, reason: 'Forbidden', message: 'nodes "n1" is forbidden' });
    });
    cleanup.push(api.close);
    const ctx = { rest: new KubeRest(api.kc), discovery: DISCOVERY, defaultNamespace: 'default' };
    const broker = new ConfirmBroker(() => undefined, 30);
    await expect(runWriteTool(ctx, broker, 'cordon_node', { name: 'n1', cordon: true })).rejects.toThrow(/Dry run failed/);
    expect(broker.list()).toHaveLength(0);
    const okApi = await startMockApi((r, res) => json(res, 200, r.method === 'GET' ? { metadata: { name: 'n1' }, spec: {} } : {}));
    cleanup.push(okApi.close);
    const t = runWriteTool({ ...ctx, rest: new KubeRest(okApi.kc) }, broker, 'cordon_node', { name: 'n1', cordon: true });
    await expect(t).rejects.toThrow(/did not approve/);
    expect(okApi.requests.filter((r) => r.method === 'PATCH' && !r.url.searchParams.get('dryRun'))).toHaveLength(0);
  });

  it('serves read and write tools on separate paths with separate tokens', async () => {
    const server = new McpServer({
      port: 0,
      token: 'read-token-0123456789abcdef0123456789',
      version: 't',
      tools: () => [{ name: 'cluster_issues', description: '', inputSchema: {} }],
      validate: () => null,
      call: async () => 'read ok',
      write: { token: 'write-token-0123456789abcdef012345678', tools: () => [{ name: 'cluster_issues', description: '', inputSchema: {} }, ...WRITE_TOOLS], validate: () => null, call: async (n) => `write ${n}` },
    });
    await server.start();
    cleanup.push(() => server.stop());
    const post = (path: string, token: string, body: unknown) => fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    // The read token cannot use the write path and vice versa.
    expect((await post('/mcp/write', 'read-token-0123456789abcdef0123456789', list)).status).toBe(401);
    expect((await post('/mcp', 'write-token-0123456789abcdef012345678', list)).status).toBe(401);
    const readTools = (await (await post('/mcp', 'read-token-0123456789abcdef0123456789', list)).json()).result.tools.map((t: any) => t.name);
    expect(readTools).toEqual(['cluster_issues']);
    const writeTools = (await (await post('/mcp/write', 'write-token-0123456789abcdef012345678', list)).json()).result.tools.map((t: any) => t.name);
    expect(writeTools).toContain('scale_workload');
    // A write tool name on the read endpoint is unknown.
    const r = await (await post('/mcp', 'read-token-0123456789abcdef0123456789', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'scale_workload', arguments: {} } })).json();
    expect(r.error.message).toMatch(/Unknown tool/);
    const init = await (await post('/mcp/write', 'write-token-0123456789abcdef012345678', { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} })).json();
    expect(init.result.serverInfo.name).toBe('k8sconsole-write');
    expect(init.result.instructions).toMatch(/approves it/);
  });

  it('has no write path unless enabled', async () => {
    const server = new McpServer({ port: 0, token: 'read-token-0123456789abcdef0123456789', version: 't', tools: () => [], validate: () => null, call: async () => '' });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp/write`, { method: 'POST', headers: { authorization: 'Bearer read-token-0123456789abcdef0123456789' }, body: '{}' });
    expect(res.status).toBe(404);
  });
});

describe('Claude Code provider', () => {
  it('maps stream-json lines to assistant events', () => {
    const s = { wroteText: false, newMessage: true };
    expect(mapClaudeCodeLine({ type: 'system', subtype: 'init' }, s)).toEqual([]);
    expect(mapClaudeCodeLine({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } }, s)).toEqual([{ type: 'text', text: 'Hi' }]);
    expect(mapClaudeCodeLine({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__k8sconsole__cluster_issues', input: { namespace: 'a' } }] } }, s)).toEqual([{ type: 'tool', tool: { name: 'cluster_issues', input: '{"namespace":"a"}' } }]);
    mapClaudeCodeLine({ type: 'stream_event', event: { type: 'message_start' } }, s);
    expect(mapClaudeCodeLine({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'More' } } }, s)).toEqual([{ type: 'text', text: '\n\nMore' }]);
    expect(mapClaudeCodeLine({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'x' } } }, s)).toEqual([]);
    expect(mapClaudeCodeLine({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }, s)).toEqual([{ type: 'done' }]);
    expect(mapClaudeCodeLine({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }, s)).toEqual([{ type: 'error', error: expect.stringMatching(/not signed in/) }, { type: 'done' }]);
    expect(describeClaudeCodeError('')).toMatch(/stopped unexpectedly/);
  });

  it('runs claude with only K8sConsole tools, no hooks and no saved history', () => {
    const args = claudeCodeArgs('{"mcpServers":{}}', 'claude-opus-5-5', 'medium');
    const val = (f: string) => args[args.indexOf(f) + 1];
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--no-session-persistence');
    expect(val('--tools')).toBe('');
    expect(val('--allowedTools')).toBe('mcp__k8sconsole');
    expect(JSON.parse(val('--settings'))).toEqual({ disableAllHooks: true });
    expect(val('--model')).toBe('claude-opus-5-5');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('bypassPermissions');
  });

  it('finds claude in the usual install folders', () => {
    const has = (set: string[]) => (p: string) => set.includes(p);
    expect(findClaudeCode('/home/u', undefined, 'linux', has(['/home/u/.local/bin/claude']))).toBe('/home/u/.local/bin/claude');
    expect(findClaudeCode('/home/u', '/opt/claude', 'linux', has(['/opt/claude']))).toBe('/opt/claude');
    expect(findClaudeCode('/home/u', 'relative/claude', 'linux', () => true)).toBeNull();
    expect(findClaudeCode('/home/u', undefined, 'linux', has([]))).toBeNull();
  });

  it('drives a conversation through a claude process and serves its tools over a private MCP endpoint', async () => {
    const events: AssistantEvent[] = [];
    let spawned: { args: string[]; stdin: PassThrough; stdout: PassThrough; proc: EventEmitter & Record<string, unknown> } | null = null;
    const spawnFn = ((_bin: string, args: string[]) => {
      const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      Object.assign(proc, { stdin, stdout, stderr: new PassThrough(), kill: () => proc.emit('exit', 0) });
      spawned = { args, stdin, stdout, proc };
      return proc;
    }) as never;
    const host = { platform: { gitops: async () => 0, cost: async () => 0, images: async () => 0, issues: async () => ({ issues: [{ title: 'crash' }] }) } } as unknown as AssistantToolHost;
    const cc = new ClaudeCodeAssistant({ binary: () => '/bin/claude', host, emit: (e) => events.push(e), model: () => 'claude-haiku-5-5', effort: () => 'low', workDir: join(tmpdir(), 'k8sc-cc-test'), version: 't', spawnFn });
    cleanup.push(() => cc.shutdown());
    await cc.send('c1', 'What is broken?', 'namespace: shop');
    const sp = spawned!;
    const sent = JSON.parse(String(sp.stdin.read()).trim());
    expect(sent).toEqual({ type: 'user', message: { role: 'user', content: '<context>\nnamespace: shop\n</context>\n\nWhat is broken?' } });
    // The private MCP endpoint answers tool calls with the assistant tools.
    const cfg = JSON.parse(sp.args[sp.args.indexOf('--mcp-config') + 1]).mcpServers.k8sconsole;
    expect(cfg.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const call = await fetch(cfg.url, { method: 'POST', headers: { ...cfg.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cluster_issues', arguments: {} } }) });
    expect((await call.json()).result.content[0].text).toContain('crash');
    const names = (await (await fetch(cfg.url, { method: 'POST', headers: { ...cfg.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })).json()).result.tools.map((t: any) => t.name);
    expect(names).toContain('propose_change');
    expect((await fetch(cfg.url, { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    // Stream output → events.
    sp.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'The pod crashes.' } } }) + '\n');
    sp.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'The pod crashes.' }) + '\n');
    await new Promise((r) => setTimeout(r, 30));
    expect(events.map((e) => e.type)).toEqual(['text', 'done']);
    // Stop sends an interrupt only while a turn runs.
    await cc.send('c1', 'More?');
    sp.stdin.read();
    cc.stop('c1');
    expect(JSON.parse(String(sp.stdin.read()).trim()).request).toEqual({ subtype: 'interrupt' });
    // The process dying mid-turn ends the turn with an error.
    sp.proc.emit('exit', 1);
    await new Promise((r) => setTimeout(r, 10));
    expect(events.slice(-2).map((e) => e.type)).toEqual(['error', 'done']);
    expect(cc.active).toBe(0);
    // Its MCP endpoint is gone with it.
    await expect(fetch(cfg.url, { method: 'POST', headers: cfg.headers, body: '{}' })).rejects.toThrow();
  });

  it('reports a missing installation', async () => {
    const events: AssistantEvent[] = [];
    const cc = new ClaudeCodeAssistant({ binary: () => null, host: {} as AssistantToolHost, emit: (e) => events.push(e), model: () => 'm', effort: () => 'low', workDir: '/tmp/x', version: 't' });
    await cc.send('c', 'hi');
    expect(events.map((e) => e.type)).toEqual(['error', 'done']);
    expect(events[0].error).toMatch(/not found/);
  });
});
