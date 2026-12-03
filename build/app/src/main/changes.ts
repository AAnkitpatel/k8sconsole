// Records changes of tracked kinds while connected, by watching them. History is kept in memory.
import { createHash } from 'node:crypto';
import type { ApiResourceInfo, KubeObject, WatchEvent } from '../shared/types';
import { computeChange, isNoise, matchesQuery, trackedView, TRACKED_KINDS, type ChangeQuery, type ChangeRecord, type ChangeTrackerStatus } from '../shared/changes';
import { refFor } from './kube/inventory';
import { ResourceWatch } from './kube/watch';
import type { KubeRest } from './kube/rest';

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);
const keyOf = (o: KubeObject) => `${o.kind}/${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;

export class ChangeTracker {
  private readonly records: ChangeRecord[] = [];
  private readonly baseline = new Map<string, Record<string, unknown>>();
  private readonly watches: ResourceWatch[] = [];
  private readonly kindState = new Map<string, { state: 'connecting' | 'live' | 'error'; error?: string; seeded: boolean }>();
  private nextId = 1;
  private startedAt?: number;

  constructor(
    private readonly rest: KubeRest,
    private readonly discovery: ApiResourceInfo[],
    private readonly opts: { namespace?: string; max?: number; now?: () => number } = {},
  ) {}

  start(): this {
    this.startedAt = this.now();
    for (const [group, kind] of TRACKED_KINDS) {
      const ref = refFor(this.discovery, group, kind);
      const info = this.discovery.find((d) => d.group === group && d.kind === kind);
      if (!ref || !info?.verbs.includes('watch')) continue;
      // Cluster-scoped kinds cannot be watched when only one namespace is visible.
      if (!ref.namespaced && this.opts.namespace) continue;
      this.kindState.set(kind, { state: 'connecting', seeded: false });
      const w = new ResourceWatch(this.rest, { resource: ref, namespace: ref.namespaced ? this.opts.namespace : undefined }, (e) => this.onEvent(kind, e), { timeoutSeconds: 290 });
      this.watches.push(w.start());
    }
    return this;
  }

  stop(): void {
    for (const w of this.watches) w.stop();
    this.watches.length = 0;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private push(r: ChangeRecord | null): void {
    if (!r) return;
    this.records.push(r);
    const max = this.opts.max ?? 5000;
    if (this.records.length > max) this.records.splice(0, this.records.length - max);
  }

  /** Feeds one watch event (exposed for tests). */
  onEvent(kind: string, e: WatchEvent): void {
    const st = this.kindState.get(kind) ?? { state: 'connecting', seeded: false };
    this.kindState.set(kind, st);
    if (e.type === 'STATUS') {
      st.state = e.status === 'live' ? 'live' : e.status === 'error' ? 'error' : 'connecting';
      st.error = e.error;
      return;
    }
    if (e.type === 'SNAPSHOT') {
      const items = (e.items ?? []).map((o) => ({ ...o, kind: o.kind ?? kind })).filter((o) => !isNoise(o));
      const seen = new Set<string>();
      for (const o of items) {
        const k = keyOf(o);
        seen.add(k);
        const view = trackedView(o, hash);
        // After a relist (reconnect), report what changed while the watch was down.
        if (st.seeded) {
          const prev = this.baseline.get(k);
          this.push(computeChange(prev ? 'MODIFIED' : 'ADDED', prev, view, o, this.nextId++, this.now()));
        }
        this.baseline.set(k, view);
      }
      if (st.seeded) {
        for (const k of [...this.baseline.keys()].filter((x) => x.startsWith(`${kind}/`) && !seen.has(x))) {
          const [, ns, name] = k.split('/');
          this.push(computeChange('DELETED', this.baseline.get(k), undefined, { apiVersion: '', kind, metadata: { namespace: ns || undefined, name } }, this.nextId++, this.now()));
          this.baseline.delete(k);
        }
      }
      st.seeded = true;
      return;
    }
    const o = e.object;
    if (!o?.metadata || isNoise(o)) return;
    const k = keyOf({ ...o, kind: o.kind ?? kind });
    if (e.type === 'DELETED') {
      this.push(computeChange('DELETED', this.baseline.get(k), undefined, o, this.nextId++, this.now()));
      this.baseline.delete(k);
      return;
    }
    const view = trackedView(o, hash);
    const prev = this.baseline.get(k);
    this.push(computeChange(prev ? 'MODIFIED' : 'ADDED', prev, view, o, this.nextId++, this.now()));
    this.baseline.set(k, view);
  }

  list(q: ChangeQuery = {}): ChangeRecord[] {
    const limit = Math.min(Math.max(1, q.limit ?? 500), 5000);
    const out: ChangeRecord[] = [];
    for (let i = this.records.length - 1; i >= 0 && out.length < limit; i--) if (matchesQuery(this.records[i], q)) out.push(this.records[i]);
    return out;
  }

  status(): ChangeTrackerStatus {
    return {
      enabled: true,
      startedAt: this.startedAt,
      count: this.records.length,
      kinds: [...this.kindState.entries()].map(([kind, s]) => ({ kind, state: s.state, error: s.error })),
      scope: this.opts.namespace ? 'namespace' : 'cluster',
      namespace: this.opts.namespace,
    };
  }
}
