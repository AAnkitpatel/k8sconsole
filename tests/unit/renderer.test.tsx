// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GraphView } from '../../build/app/src/renderer/components/GraphView';
import { ErrorBoundary } from '../../build/app/src/renderer/components/ErrorBoundary';
import { ResourceTable, matchesFilter } from '../../build/app/src/renderer/components/ResourceTable';
import { ConfirmDialog } from '../../build/app/src/renderer/components/Dialogs';
import { applyWatchEvent } from '../../build/app/src/renderer/lib/useWatch';
import { trimLogBuffer } from '../../build/app/src/renderer/components/LogViewer';
import { columnsFor } from '../../build/app/src/renderer/lib/columns';
import { crdToRef } from '../../build/app/src/renderer/lib/crd';
import type { KubeObject } from '../../build/app/src/shared/types';

afterEach(cleanup);

const mk = (name: string, ns: string, extra: Partial<KubeObject> = {}): KubeObject => ({
  kind: 'Deployment',
  metadata: { name, namespace: ns, uid: `${ns}-${name}`, creationTimestamp: '2026-01-01T00:00:00Z', labels: { app: name } },
  spec: { replicas: 2 },
  status: { readyReplicas: 2 },
  ...extra,
});

describe('ResourceTable', () => {
  const items = [mk('zeta', 'b'), mk('alpha', 'a'), mk('mid', 'c', { status: { readyReplicas: 0 } })];
  const ctx = { now: Date.parse('2026-01-02T00:00:00Z'), metrics: null };

  it('renders rows sorted by name and toggles sort direction', () => {
    render(<ResourceTable items={items} columns={columnsFor('Deployment', true)} ctx={ctx} filter="" selectedKey={null} onSelect={() => undefined} emptyText="none" />);
    const names = () => screen.getAllByTestId('resource-row').map((r) => r.querySelector('td')!.textContent);
    expect(names()).toEqual(['alpha', 'mid', 'zeta']);
    fireEvent.click(screen.getByText('Name'));
    expect(names()).toEqual(['zeta', 'mid', 'alpha']);
    expect(screen.getByText('0/2').className).toContain('badge-error');
  });

  it('filters by text and label selector and calls onSelect', () => {
    const onSelect = vi.fn();
    const { rerender } = render(<ResourceTable items={items} columns={columnsFor('Deployment', true)} ctx={ctx} filter="app=zeta" selectedKey={null} onSelect={onSelect} emptyText="none" />);
    expect(screen.getAllByTestId('resource-row')).toHaveLength(1);
    fireEvent.click(screen.getByText('zeta'));
    expect(onSelect).toHaveBeenCalledWith(items[0]);
    rerender(<ResourceTable items={items} columns={columnsFor('Deployment', true)} ctx={ctx} filter="nomatch" selectedKey={null} onSelect={onSelect} emptyText="Nothing here" />);
    expect(screen.getByText('Nothing here')).toBeTruthy();
  });

  it('matchesFilter supports multiple terms and namespaces', () => {
    expect(matchesFilter(items[0], 'zet b')).toBe(true);
    expect(matchesFilter(items[0], 'zet c')).toBe(false);
    expect(matchesFilter(items[0], '')).toBe(true);
  });
});

describe('ConfirmDialog', () => {
  it('requires typing the resource name for dangerous actions', () => {
    const onResult = vi.fn();
    render(<ConfirmDialog opts={{ title: 'Delete', message: 'Delete it?', danger: true, confirmLabel: 'Delete', typeToConfirm: 'prod-db' }} onResult={onResult} />);
    const btn = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Confirmation text'), { target: { value: 'prod-d' } });
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Confirmation text'), { target: { value: 'prod-db' } });
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    expect(onResult).toHaveBeenCalledWith(true);
  });
  it('cancels on Escape', () => {
    const onResult = vi.fn();
    render(<ConfirmDialog opts={{ title: 'Restart', message: 'Sure?' }} onResult={onResult} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onResult).toHaveBeenCalledWith(false);
  });
});

describe('renderer helpers', () => {
  it('applies watch events to the keyed map', () => {
    let m = applyWatchEvent(new Map(), { subscriptionId: 's', type: 'SNAPSHOT', items: [mk('a', 'x'), mk('b', 'x')] });
    expect(m.size).toBe(2);
    m = applyWatchEvent(m, { subscriptionId: 's', type: 'MODIFIED', object: mk('a', 'x', { spec: { replicas: 5 } }) });
    expect(m.get('x-a')?.spec.replicas).toBe(5);
    m = applyWatchEvent(m, { subscriptionId: 's', type: 'ADDED', object: mk('c', 'x') });
    m = applyWatchEvent(m, { subscriptionId: 's', type: 'DELETED', object: mk('b', 'x') });
    expect([...m.keys()].sort()).toEqual(['x-a', 'x-c']);
  });
  it('trims the log buffer on a line boundary', () => {
    const t = trimLogBuffer('line1\nline2\nline3\n', 10);
    expect(t).toBe('line3\n');
    expect(trimLogBuffer('short', 10)).toBe('short');
  });
  it('maps a CRD to its storage version', () => {
    const crd: KubeObject = {
      metadata: { name: 'applications.argoproj.io' },
      spec: { group: 'argoproj.io', scope: 'Namespaced', names: { kind: 'Application', plural: 'applications' }, versions: [{ name: 'v1beta1', served: true }, { name: 'v1alpha1', served: true, storage: true }] },
    };
    expect(crdToRef(crd)).toEqual({ apiVersion: 'argoproj.io/v1alpha1', kind: 'Application', plural: 'applications', namespaced: true });
  });
  it('provides kind-specific columns and hides namespace for cluster-scoped kinds', () => {
    expect(columnsFor('Pod', true).map((c) => c.key)).toContain('restarts');
    expect(columnsFor('ClusterRole', false).map((c) => c.key)).toEqual(['name', 'age']);
    expect(columnsFor('Service', true).map((c) => c.key)).toEqual(['name', 'namespace', 'type', 'clusterIP', 'ports', 'age']);
  });
});

describe('GraphView', () => {
  const graph = {
    nodes: [
      { id: 'EcsService//web', kind: 'EcsService', apiVersion: 'ecs', name: 'web', status: 'ok' as const },
      { id: 'Task//t1', kind: 'Task', apiVersion: 'ecs', name: 't1', status: 'ok' as const },
    ],
    edges: [{ from: 'EcsService//web', to: 'Task//t1', type: 'owns' as const }],
  };

  it('survives a pan that ends before React applies the move (regression: blank window)', () => {
    const onError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <ErrorBoundary label="test">
        <GraphView graph={graph} emptyText="none" />
      </ErrorBoundary>,
    );
    const canvas = screen.getByTestId('graph-canvas');
    const pos = () => canvas.querySelector('g[transform]')!.getAttribute('transform')!.match(/translate\(([-\d.]+),([-\d.]+)\)/)!.slice(1).map(Number);
    const [x0, y0] = pos();
    // One batch: the state update runs after mouseup has already ended the drag.
    act(() => {
      fireEvent.mouseDown(canvas, { clientX: 100, clientY: 100 });
      fireEvent.mouseMove(canvas, { clientX: 140, clientY: 120 });
      fireEvent.mouseUp(canvas);
    });
    expect(screen.queryByTestId('error-boundary')).toBeNull();
    expect(screen.getAllByTestId('graph-node')).toHaveLength(2);
    expect(pos()).toEqual([x0 + 40, y0 + 20]);
    onError.mockRestore();
  });
});

describe('ErrorBoundary', () => {
  it('shows the error instead of a blank window and recovers on retry', () => {
    const onError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail = true;
    const Boom = () => {
      if (fail) throw new Error('kaboom');
      return <div>recovered</div>;
    };
    render(
      <ErrorBoundary label="the map">
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByTestId('error-boundary').textContent).toContain('Something went wrong in the map');
    expect(screen.getByTestId('error-boundary').textContent).toContain('kaboom');
    fail = false;
    fireEvent.click(screen.getByText('Try again'));
    expect(screen.getByText('recovered')).toBeTruthy();
    onError.mockRestore();
  });
});

describe('v1.5 views', () => {
  const bridge = (values: Record<string, unknown>) => {
    const calls: Array<[string, unknown[]]> = [];
    (window as any).k8sc = {
      invoke: async (m: string, ...args: unknown[]) => {
        calls.push([m, args]);
        return m in values ? { ok: true, value: typeof values[m] === 'function' ? (values[m] as any)(...args) : values[m] } : { ok: false, error: `unexpected ${m}` };
      },
      on: () => () => undefined,
    };
    return calls;
  };

  it('ranks palette commands and ignores keys typed into fields', async () => {
    const { rankCommands, isTyping } = await import('../../build/app/src/renderer/components/CommandPalette');
    const cmds = ['Pods', 'Pod Disruption Budgets', 'Deployments', 'Port Forwards'].map((label) => ({ id: label, label, group: 'g', run: () => undefined }));
    expect(rankCommands(cmds, 'pod').map((c) => c.label)).toEqual(['Pods', 'Pod Disruption Budgets']);
    expect(rankCommands(cmds, 'port fo').map((c) => c.label)).toEqual(['Port Forwards']);
    expect(rankCommands(cmds, '')).toHaveLength(4);
    const input = document.createElement('input');
    expect(isTyping({ target: input } as unknown as KeyboardEvent)).toBe(true);
    expect(isTyping({ target: document.body } as unknown as KeyboardEvent)).toBe(false);
  });

  it('opens the palette list, filters, and runs the chosen command with Enter', async () => {
    const { CommandPalette } = await import('../../build/app/src/renderer/components/CommandPalette');
    bridge({ 'search:objects': [] });
    const run = vi.fn();
    render(<CommandPalette open onClose={() => undefined} commands={[{ id: 'a', label: 'Issues', group: 'Go to', run }, { id: 'b', label: 'Overview', group: 'Go to', run: () => undefined }]} namespace="" connected={false} onOpenObject={() => undefined} />);
    fireEvent.change(screen.getByTestId('palette-input'), { target: { value: 'iss' } });
    expect(screen.getAllByTestId('palette-item')).toHaveLength(1);
    fireEvent.keyDown(screen.getByTestId('palette-input'), { key: 'Enter' });
    expect(run).toHaveBeenCalled();
  });

  it('lists issues and sends the issue to the assistant', async () => {
    const { IssuesView } = await import('../../build/app/src/renderer/views/IssuesView');
    bridge({
      'issues:list': {
        checkedAt: Date.now(),
        notes: [],
        issues: [{ id: 'CrashLoopBackOff:Deployment/shop/web', severity: 'critical', reason: 'CrashLoopBackOff', title: 'Crash loop', message: 'back-off', target: { apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web' }, pods: ['web-1'], hint: 'Read the logs' }],
      },
    });
    const onAsk = vi.fn();
    const onNavigate = vi.fn();
    render(<IssuesView namespace="" onNavigate={onNavigate} onAsk={onAsk} />);
    await screen.findByTestId('issue-row');
    fireEvent.click(screen.getByTestId('issue-ask'));
    expect(onAsk.mock.calls[0][0]).toContain('Crash loop on Deployment shop/web');
    fireEvent.click(screen.getByTestId('issue-open'));
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'Deployment', apiVersion: 'apps/v1', namespace: 'shop', name: 'web' });
  });

  it('shows recorded changes with their field diffs', async () => {
    const { ChangesView } = await import('../../build/app/src/renderer/views/ChangesView');
    const { DEFAULT_SETTINGS } = await import('../../build/app/src/shared/types');
    bridge({
      'changes:status': { enabled: true, startedAt: Date.now() - 60000, count: 1, kinds: [{ kind: 'Deployment', state: 'live' }], scope: 'cluster' },
      'changes:list': [{ id: 1, at: Date.now(), type: 'MODIFIED', apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web', changes: [{ path: 'spec.replicas', before: 2, after: 3 }], summary: ['replicas 2 → 3'], actor: 'kubectl' }],
    });
    render(<ChangesView namespace="" settings={DEFAULT_SETTINGS} onNavigate={() => undefined} onSettings={() => undefined} />);
    await screen.findByText('replicas 2 → 3');
    expect(screen.getByText('by kubectl')).toBeTruthy();
    fireEvent.click(screen.getByText('replicas 2 → 3'));
    expect(screen.getByTestId('field-changes').textContent).toContain('spec.replicas');
  });

  it('compares two objects side by side and ignores server fields', async () => {
    const { CompareDialog } = await import('../../build/app/src/renderer/components/CompareDialog');
    const a = mk('web', 'staging', { spec: { replicas: 2, template: { spec: { containers: [{ name: 'app', image: 'web:1' }] } } } });
    const b = mk('web', 'prod', { spec: { replicas: 5, template: { spec: { containers: [{ name: 'app', image: 'web:1' }] } } } });
    bridge({ 'cluster:status': { namespaces: ['prod', 'staging'] }, 'resource:list': (req: any) => (req.namespace === 'prod' ? [b] : [a]), 'resource:get': b });
    render(<CompareDialog object={a} refInfo={{ apiVersion: 'apps/v1', kind: 'Deployment', plural: 'deployments', namespaced: true }} onClose={() => undefined} />);
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('compare-namespace'), { target: { value: 'prod' } });
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('compare-name'), { target: { value: 'web' } });
    await screen.findByTestId('compare-diff');
    expect(screen.getByTestId('compare-summary').textContent).toBe('1 field differ.');
    expect(document.querySelector('.diff-del')?.textContent).toContain('replicas: 2');
    expect(document.querySelector('.diff-add')?.textContent).toContain('replicas: 5');
  });
});

describe('v1.6 views', () => {
  const bridge = (values: Record<string, unknown>, listeners: Record<string, (p: any) => void> = {}) => {
    const calls: Array<[string, unknown[]]> = [];
    (window as any).k8sc = {
      invoke: async (m: string, ...args: unknown[]) => {
        calls.push([m, args]);
        return m in values ? { ok: true, value: typeof values[m] === 'function' ? (values[m] as any)(...args) : values[m] } : { ok: false, error: `unexpected ${m}` };
      },
      on: (e: string, l: (p: any) => void) => {
        listeners[e] = l;
        return () => undefined;
      },
    };
    return calls;
  };

  it('shows upgrade blockers for the chosen target', async () => {
    const { UpgradeView } = await import('../../build/app/src/renderer/views/UpgradeView');
    const calls = bridge({
      'upgrade:impact': (target: string) => ({
        from: '1.31',
        to: target,
        steps: [target],
        removedOnTheWay: [],
        counts: { blocker: 1, warning: 0, info: 0 },
        notes: [],
        helmReleases: 2,
        nodes: 1,
        crds: 0,
        findings: [{ id: 'helm:a/b', severity: 'blocker', category: 'helm', title: 'Helm release a/b uses removed APIs', detail: 'd', fix: 'Upgrade the chart', target: { kind: 'HelmRelease', namespace: 'a', name: 'b' } }],
      }),
    });
    render(<UpgradeView serverVersion="v1.31.4+k3s1" onNavigate={() => undefined} />);
    await screen.findByText('Helm release a/b uses removed APIs');
    expect(screen.getByTestId('upgrade-blockers').textContent).toBe('1');
    expect(calls[0][0]).toBe('upgrade:impact');
    expect(calls[0][1][0]).toBe('1.32');
    fireEvent.change(screen.getByTestId('upgrade-target'), { target: { value: '1.34' } });
    await waitFor(() => expect(calls.some(([m, a]) => m === 'upgrade:impact' && a[0] === '1.34')).toBe(true));
    fireEvent.click(screen.getByText('Helm release a/b uses removed APIs'));
    expect(screen.getByText(/Upgrade the chart/)).toBeTruthy();
  });

  it('checks a network path and explains the verdict', async () => {
    const { NetworkPathView } = await import('../../build/app/src/renderer/views/NetworkPathView');
    const dir = (allowed: boolean, policies: string[]) => ({ allowed, isolated: policies.length > 0, policies, matches: [] });
    const calls = bridge({
      'resource:list': (req: any) => (req.resource.kind === 'Pod' ? [{ metadata: { name: 'client' } }] : [{ metadata: { name: 'api' } }]),
      'netpath:check': { source: 'shop/client', destination: 'Service shop/api', service: 'api', allowed: false, notes: [], results: [{ backend: 'api-1', allowed: false, port: 8080, protocol: 'TCP', summary: 'Blocked by ingress policy on the destination', egress: dir(true, []), ingress: dir(false, ['deny-all']) }] },
    });
    render(<NetworkPathView namespace="shop" namespaces={['shop']} />);
    await screen.findByRole('option', { name: 'client' });
    fireEvent.change(screen.getByTestId('netpath-src-pod'), { target: { value: 'client' } });
    await screen.findByRole('option', { name: 'api' });
    fireEvent.change(screen.getByTestId('netpath-dst-name'), { target: { value: 'api' } });
    fireEvent.change(screen.getByTestId('netpath-port'), { target: { value: '99999' } });
    expect((screen.getByTestId('netpath-check') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('netpath-port'), { target: { value: '80' } });
    fireEvent.click(screen.getByTestId('netpath-check'));
    await screen.findByText(/Blocked: shop\/client cannot reach Service shop\/api/);
    expect(screen.getByText(/Selected by: deny-all/)).toBeTruthy();
    expect(calls.find(([m]) => m === 'netpath:check')![1][0]).toEqual({ srcNamespace: 'shop', srcPod: 'client', dstKind: 'Service', dstNamespace: 'shop', dstName: 'api', port: 80, protocol: 'TCP' });
  });

  it('asks before an MCP write and sends the answer', async () => {
    const { McpConfirm } = await import('../../build/app/src/renderer/components/McpConfirm');
    const listeners: Record<string, (p: any) => void> = {};
    const calls = bridge({ 'mcp:pending': [], 'mcp:answer': true }, listeners);
    render(<McpConfirm />);
    await waitFor(() => expect(listeners['mcp:confirm']).toBeTruthy());
    act(() => listeners['mcp:confirm']({ state: 'pending', request: { id: 'r1', tool: 'scale_workload', summary: 'Scale Deployment shop/web to 3 replicas', details: 'replicas: 2 → 3', reason: 'load', expiresAt: Date.now() + 60000 } }));
    expect(screen.getByTestId('mcp-confirm-summary').textContent).toBe('Scale Deployment shop/web to 3 replicas');
    expect(screen.getByText('load')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mcp-approve'));
    await waitFor(() => expect(calls.some(([m, a]) => m === 'mcp:answer' && a[0] === 'r1' && a[1] === true)).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('mcp-confirm')).toBeNull());
  });

  it('groups scanned images by vulnerability and by fix', async () => {
    const { ImagesView } = await import('../../build/app/src/renderer/views/ImagesView');
    const scan = { image: 'a:1', source: 'trivy', counts: { CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 }, fixable: 1, vulns: [{ id: 'CVE-9', pkg: 'openssl', installed: '1', fixed: '2', severity: 'CRITICAL' }] };
    bridge({ 'images:list': { images: [{ image: 'a:1', usedBy: ['shop/Deployment/a'], scan }], operator: false, trivyPath: null, notes: [] } });
    render(<ImagesView source="kubernetes" namespace="shop" />);
    await screen.findAllByTestId('image-row');
    fireEvent.click(screen.getByTestId('vuln-pivot-cve'));
    fireEvent.click(await screen.findByTestId('cve-row'));
    expect(screen.getByTestId('cve-details').textContent).toContain('shop/Deployment/a');
    fireEvent.click(screen.getByTestId('vuln-pivot-fix'));
    fireEvent.click(await screen.findByTestId('fix-row'));
    expect(screen.getByTestId('fix-details').textContent).toMatch(/Upgrading openssl from 1 to 2 resolves 1 vulnerability in 1 image/);
  });
});

describe('v1.7 views', () => {
  const bridge = (values: Record<string, unknown>) => {
    const calls: Array<[string, unknown[]]> = [];
    (window as any).k8sc = {
      invoke: async (m: string, ...args: unknown[]) => {
        calls.push([m, args]);
        return m in values ? { ok: true, value: typeof values[m] === 'function' ? (values[m] as any)(...args) : values[m] } : { ok: false, error: `unexpected ${m}` };
      },
      on: () => () => undefined,
    };
    return calls;
  };
  const counts = (o: Partial<Record<string, number>>) => ({ ok: 0, progress: 0, warn: 0, error: 0, unknown: 0, ...o });

  it('shows installed add-ons, filters problems and opens related objects', async () => {
    const { AddonsView } = await import('../../build/app/src/renderer/views/AddonsView');
    bridge({
      'addons:list': () => ({
        notes: [],
        addons: [
          {
            id: 'cert-manager',
            title: 'cert-manager',
            description: 'd',
            docs: '',
            installed: true,
            apis: ['cert-manager.io/v1'],
            version: 'v1.16.2',
            kinds: [{ kind: 'Certificate', title: 'Certificates', count: 2, columns: [{ key: 'issuer', title: 'Issuer' }] }],
            items: [
              { addon: 'cert-manager', kind: 'Certificate', apiVersion: 'cert-manager.io/v1', namespace: 'shop', name: 'web', health: 'ok', status: 'Ready', columns: { issuer: 'ClusterIssuer/le' }, details: [], problems: [], related: [] },
              { addon: 'cert-manager', kind: 'Certificate', apiVersion: 'cert-manager.io/v1', namespace: 'shop', name: 'api', health: 'error', status: 'Not ready', columns: { issuer: 'Issuer/gone' }, details: [['Ready', 'False']], problems: ['Issuer gone does not exist.'], related: [{ kind: 'Secret', apiVersion: 'v1', namespace: 'shop', name: 'api-tls' }] },
            ],
            counts: counts({ ok: 1, error: 1 }),
          },
          { id: 'keda', title: 'KEDA', description: 'k', docs: '', installed: false, apis: [], kinds: [], items: [], counts: counts({}) },
        ],
      }),
    });
    const nav: any[] = [];
    render(<AddonsView namespace="" onNavigate={(t) => nav.push(t)} />);
    await screen.findByText('Issuer gone does not exist.');
    expect(screen.getByTestId('addon-errors').textContent).toBe('1');
    expect((screen.getByTestId('addon-tab-keda') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByTestId('addon-row')).toHaveLength(2);
    fireEvent.click(screen.getByTestId('addons-only-problems'));
    expect(screen.getAllByTestId('addon-row')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('addon-row'));
    expect(screen.getByTestId('addon-details').textContent).toContain('Secret shop/api-tls');
    fireEvent.click(screen.getByText('Secret shop/api-tls'));
    fireEvent.click(screen.getByTestId('addon-open'));
    expect(nav).toEqual([
      { kind: 'Secret', apiVersion: 'v1', namespace: 'shop', name: 'api-tls' },
      { kind: 'Certificate', apiVersion: 'cert-manager.io/v1', namespace: 'shop', name: 'api' },
    ]);
  });

  it('explains when no add-on is installed', async () => {
    const { AddonsView } = await import('../../build/app/src/renderer/views/AddonsView');
    bridge({ 'addons:list': { notes: [], addons: [{ id: 'keda', title: 'KEDA', description: 'autoscaling', docs: '', installed: false, apis: [], kinds: [], items: [], counts: counts({}) }] } });
    render(<AddonsView namespace="" onNavigate={() => undefined} />);
    expect((await screen.findByTestId('addons-none')).textContent).toContain('KEDA');
  });

  it('draws traffic edges and changes the window', async () => {
    const { TrafficView } = await import('../../build/app/src/renderer/views/TrafficView');
    const calls = bridge({
      'metrics:integrations': { enabled: true, prometheus: { service: 'monitoring/prometheus:9090', detected: true }, notes: [] },
      'traffic:edges': (_ns: string, w: string) => ({
        service: 'monitoring/prometheus:9090',
        window: w,
        meshes: { istio: true, hubble: false },
        notes: [],
        edges: [
          { id: 'a', mesh: 'istio', source: { namespace: 'shop', name: 'web' }, destination: { namespace: 'shop', name: 'api' }, rps: 12, unit: 'req/s', errorRate: 0.2, p95Ms: 80 },
          { id: 'b', mesh: 'istio', source: { namespace: 'shop', name: 'api' }, destination: { namespace: 'shop', name: 'db' }, rps: 3, unit: 'req/s', errorRate: 0 },
        ],
      }),
    });
    render(<TrafficView namespace="shop" />);
    await screen.findByTestId('traffic-graph');
    expect(screen.getAllByTestId('traffic-edge-row')).toHaveLength(2);
    expect(screen.getByTestId('traffic-failing').textContent).toBe('1');
    expect(screen.getByTestId('traffic-source').textContent).toContain('Istio');
    fireEvent.click(screen.getByTestId('traffic-window-15m'));
    await waitFor(() => expect(calls.some(([m, a]) => m === 'traffic:edges' && a[0] === 'shop' && a[1] === '15m')).toBe(true));
  });

  it('says when Prometheus has no mesh metrics', async () => {
    const { TrafficView } = await import('../../build/app/src/renderer/views/TrafficView');
    bridge({ 'metrics:integrations': { enabled: true, prometheus: { service: 'm/p:9090', detected: true }, notes: [] }, 'traffic:edges': { service: 'm/p:9090', window: '5m', meshes: { istio: false, hubble: false }, notes: [], edges: [] } });
    render(<TrafficView namespace="" />);
    expect((await screen.findByTestId('traffic-no-mesh')).textContent).toContain('no Istio or Hubble metrics');
  });
});
