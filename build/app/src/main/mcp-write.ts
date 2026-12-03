// Write tools for the second MCP endpoint (/mcp/write). Every call is first run as a server-side dry run, then shown
// to the user in the app; nothing changes unless the user approves it there. The MCP client cannot approve.
import { randomUUID } from 'node:crypto';
import type { ApiResourceInfo, KubeObject, ResourceRef } from '../shared/types';
import { isValidName, resourcePath } from '../shared/resources';
import { isValidImageRef } from '../shared/images';
import { resolveKind } from './features';
import { setImages } from './insights';
import { applyYaml, describeApiError, FIELD_MANAGER, getResource, jobFromCronJob } from './kube/resources';
import type { KubeRest } from './kube/rest';
import type { McpTool } from './mcp';

export const WRITE_TOOL_NAMES = ['scale_workload', 'restart_workload', 'set_image', 'cordon_node', 'trigger_cronjob', 'apply_manifest'] as const;
export type WriteToolName = (typeof WRITE_TOOL_NAMES)[number];

const confirmNote = ' Runs a server-side dry run first; the change is then shown to the user in K8sConsole and only happens if they approve it there (requests time out as denied).';

export const WRITE_TOOLS: McpTool[] = [
  {
    name: 'scale_workload',
    description: 'Set the replica count of a Deployment, StatefulSet or ReplicaSet.' + confirmNote,
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['Deployment', 'StatefulSet', 'ReplicaSet'] }, namespace: { type: 'string' }, name: { type: 'string' }, replicas: { type: 'integer', minimum: 0, maximum: 1000 }, reason: { type: 'string', description: 'Shown to the user' } }, required: ['kind', 'namespace', 'name', 'replicas'] },
  },
  {
    name: 'restart_workload',
    description: 'Rolling restart of a Deployment, StatefulSet or DaemonSet (like kubectl rollout restart).' + confirmNote,
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['Deployment', 'StatefulSet', 'DaemonSet'] }, namespace: { type: 'string' }, name: { type: 'string' }, reason: { type: 'string' } }, required: ['kind', 'namespace', 'name'] },
  },
  {
    name: 'set_image',
    description: 'Change the image of one container in a Deployment, StatefulSet, DaemonSet or CronJob.' + confirmNote,
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob'] }, namespace: { type: 'string' }, name: { type: 'string' }, container: { type: 'string' }, image: { type: 'string' }, reason: { type: 'string' } }, required: ['kind', 'namespace', 'name', 'container', 'image'] },
  },
  {
    name: 'cordon_node',
    description: 'Mark a node unschedulable (cordon) or schedulable again (uncordon). Running pods are not evicted.' + confirmNote,
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, cordon: { type: 'boolean', description: 'true to cordon, false to uncordon' }, reason: { type: 'string' } }, required: ['name', 'cordon'] },
  },
  {
    name: 'trigger_cronjob',
    description: 'Start a Job now from a CronJob’s template (like kubectl create job --from=cronjob/NAME).' + confirmNote,
    inputSchema: { type: 'object', properties: { namespace: { type: 'string' }, name: { type: 'string' }, reason: { type: 'string' } }, required: ['namespace', 'name'] },
  },
  {
    name: 'apply_manifest',
    description: 'Server-side apply of Kubernetes manifest YAML (one or more documents). Cannot delete objects.' + confirmNote,
    inputSchema: { type: 'object', properties: { yaml: { type: 'string' }, reason: { type: 'string' } }, required: ['yaml'] },
  },
];

const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;

export function validateWriteInput(name: string, input: any): string | null {
  if (!input || typeof input !== 'object') return 'arguments must be an object';
  if (input.reason !== undefined && !(typeof input.reason === 'string' && input.reason.length <= 500)) return 'reason must be a string (at most 500 characters)';
  const nsName = () => (isValidName(input.namespace) && isValidName(input.name) ? null : 'namespace and name must be valid Kubernetes names');
  switch (name) {
    case 'scale_workload':
      if (!['Deployment', 'StatefulSet', 'ReplicaSet'].includes(input.kind)) return 'kind is Deployment, StatefulSet or ReplicaSet';
      if (!(Number.isInteger(input.replicas) && input.replicas >= 0 && input.replicas <= 1000)) return 'replicas must be an integer 0-1000';
      return nsName();
    case 'restart_workload':
      if (!['Deployment', 'StatefulSet', 'DaemonSet'].includes(input.kind)) return 'kind is Deployment, StatefulSet or DaemonSet';
      return nsName();
    case 'set_image':
      if (!['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob'].includes(input.kind)) return 'kind is Deployment, StatefulSet, DaemonSet or CronJob';
      if (!(typeof input.container === 'string' && /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(input.container) && input.container.length <= 63)) return 'container must be a container name';
      if (!isValidImageRef(input.image)) return 'image must be an image reference';
      return nsName();
    case 'cordon_node':
      if (typeof input.cordon !== 'boolean') return 'cordon must be true or false';
      return isValidName(input.name) ? null : 'name must be a node name';
    case 'trigger_cronjob':
      return nsName();
    case 'apply_manifest':
      return str(input.yaml, 200_000) ? null : 'yaml is required (at most 200000 characters)';
    default:
      return `unknown tool ${name}`;
  }
}

export interface WriteContext {
  rest: KubeRest;
  discovery: ApiResourceInfo[];
  defaultNamespace: string;
}

/** A dry-run-checked change waiting for the user's decision. */
export interface WritePlan {
  tool: string;
  summary: string;
  /** What will change, for the confirmation dialog (plain text). */
  details: string;
  reason?: string;
  run: () => Promise<string>;
}

function refOf(discovery: ApiResourceInfo[], kind: string): ResourceRef {
  const d = resolveKind(discovery, kind);
  if (!d) throw new Error(`${kind} is not served by this cluster`);
  return { apiVersion: d.apiVersion, kind: d.kind, plural: d.plural, namespaced: d.namespaced };
}

async function dry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(`Dry run failed, nothing was changed: ${what}: ${describeApiError(err)}`);
  }
}

const MERGE = 'application/merge-patch+json';

/** Validates, reads the current state and runs the server-side dry run. Throws if the change would not be accepted. */
export async function planWrite(ctx: WriteContext, name: string, input: any): Promise<WritePlan> {
  const problem = validateWriteInput(name, input);
  if (problem) throw new Error(problem);
  const { rest, discovery } = ctx;
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : undefined;
  switch (name as WriteToolName) {
    case 'scale_workload': {
      const ref = refOf(discovery, input.kind);
      const path = resourcePath(ref, input.namespace, input.name, 'scale');
      const cur = await dry('read', () => rest.request('GET', path));
      const send = (dryRun: boolean) => rest.request('PATCH', path, { body: { spec: { replicas: input.replicas } }, contentType: MERGE, query: { dryRun: dryRun ? 'All' : undefined, fieldManager: FIELD_MANAGER } });
      await dry('scale', () => send(true));
      const target = `${ref.kind} ${input.namespace}/${input.name}`;
      return { tool: name, reason, summary: `Scale ${target} to ${input.replicas} replicas`, details: `replicas: ${cur?.spec?.replicas ?? '?'} → ${input.replicas}`, run: async () => (await send(false), `Scaled ${target} to ${input.replicas} replicas.`) };
    }
    case 'restart_workload': {
      const ref = refOf(discovery, input.kind);
      const path = resourcePath(ref, input.namespace, input.name);
      const send = (dryRun: boolean) => rest.request('PATCH', path, { body: { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } } } } }, contentType: MERGE, query: { dryRun: dryRun ? 'All' : undefined, fieldManager: FIELD_MANAGER } });
      await dry('restart', () => send(true));
      const target = `${ref.kind} ${input.namespace}/${input.name}`;
      return { tool: name, reason, summary: `Restart ${target}`, details: 'Rolling restart: pods are replaced one batch at a time according to the rollout strategy.', run: async () => (await send(false), `Restarted ${target}.`) };
    }
    case 'set_image': {
      const ref = refOf(discovery, input.kind);
      const obj: KubeObject = await dry('read', () => getResource(rest, ref, input.namespace, input.name));
      const spec = ref.kind === 'CronJob' ? obj.spec?.jobTemplate?.spec?.template?.spec : obj.spec?.template?.spec;
      const init = (spec?.initContainers ?? []).some((c: any) => c.name === input.container) && !(spec?.containers ?? []).some((c: any) => c.name === input.container);
      const before = [...(spec?.containers ?? []), ...(spec?.initContainers ?? [])].find((c: any) => c.name === input.container)?.image;
      if (!before) throw new Error(`${ref.kind} ${input.name} has no container named ${input.container}`);
      const change = [{ container: input.container, image: input.image, init }];
      await dry('set image', () => setImages(rest, ref, input.namespace, input.name, change, true));
      const target = `${ref.kind} ${input.namespace}/${input.name}`;
      return { tool: name, reason, summary: `Set image of ${input.container} in ${target}`, details: `${input.container}: ${before} → ${input.image}`, run: async () => (await setImages(rest, ref, input.namespace, input.name, change, false), `Set ${input.container} in ${target} to ${input.image}.`) };
    }
    case 'cordon_node': {
      const ref: ResourceRef = { apiVersion: 'v1', kind: 'Node', plural: 'nodes', namespaced: false };
      const path = resourcePath(ref, undefined, input.name);
      const cur = await dry('read', () => rest.request('GET', path));
      const send = (dryRun: boolean) => rest.request('PATCH', path, { body: { spec: { unschedulable: input.cordon } }, contentType: MERGE, query: { dryRun: dryRun ? 'All' : undefined, fieldManager: FIELD_MANAGER } });
      await dry(input.cordon ? 'cordon' : 'uncordon', () => send(true));
      const verb = input.cordon ? 'Cordon' : 'Uncordon';
      return { tool: name, reason, summary: `${verb} node ${input.name}`, details: `unschedulable: ${!!cur?.spec?.unschedulable} → ${input.cordon}`, run: async () => (await send(false), `${verb}ed node ${input.name}.`) };
    }
    case 'trigger_cronjob': {
      const cronRef = refOf(discovery, 'CronJob');
      const jobRef = refOf(discovery, 'Job');
      const cron = await dry('read', () => getResource(rest, cronRef, input.namespace, input.name));
      const send = (dryRun: boolean) => rest.request('POST', resourcePath(jobRef, input.namespace), { body: jobFromCronJob(cron), query: { dryRun: dryRun ? 'All' : undefined, fieldManager: FIELD_MANAGER } });
      await dry('create job', () => send(true));
      return { tool: name, reason, summary: `Run CronJob ${input.namespace}/${input.name} now`, details: `Creates a Job from the CronJob’s template (schedule ${cron.spec?.schedule ?? '?'}).`, run: async () => `Created Job ${(await send(false))?.metadata?.name ?? ''} in ${input.namespace}.` };
    }
    case 'apply_manifest': {
      const opts = { mode: 'apply' as const, defaultNamespace: ctx.defaultNamespace };
      const results = await applyYaml(rest, discovery, input.yaml, { ...opts, dryRun: true });
      const failed = results.filter((r) => !r.ok);
      if (failed.length) throw new Error(`Dry run failed, nothing was changed: ${failed.map((r) => r.error).join('; ')}`);
      const list = results.map((r) => `${r.object?.kind} ${r.object?.metadata?.namespace ? `${r.object.metadata.namespace}/` : ''}${r.object?.metadata?.name}`);
      return {
        tool: name,
        reason,
        summary: `Apply ${list.length} object${list.length === 1 ? '' : 's'}: ${list.slice(0, 3).join(', ')}${list.length > 3 ? ', …' : ''}`,
        details: input.yaml.length > 20_000 ? `${input.yaml.slice(0, 20_000)}\n…` : input.yaml,
        run: async () => {
          const r = await applyYaml(rest, discovery, input.yaml, { ...opts, dryRun: false });
          const bad = r.filter((x) => !x.ok);
          if (bad.length) throw new Error(bad.map((x) => x.error).join('; '));
          return `Applied ${list.join(', ')}.`;
        },
      };
    }
  }
}

export interface ConfirmRequest {
  id: string;
  tool: string;
  summary: string;
  details: string;
  reason?: string;
  client?: string;
  expiresAt: number;
}

/** Holds write requests until the user answers in the app; unanswered requests are denied after the timeout. */
export class ConfirmBroker {
  private pending = new Map<string, { req: ConfirmRequest; resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>();

  constructor(
    private readonly emit: (e: { state: 'pending'; request: ConfirmRequest } | { state: 'done'; id: string; approved: boolean }) => void,
    private readonly timeoutMs = 120_000,
    private readonly maxPending = 5,
  ) {}

  ask(plan: Pick<WritePlan, 'tool' | 'summary' | 'details' | 'reason'>, client?: string): Promise<boolean> {
    if (this.pending.size >= this.maxPending) return Promise.resolve(false);
    const req: ConfirmRequest = { id: randomUUID(), tool: plan.tool, summary: plan.summary, details: plan.details, reason: plan.reason, client, expiresAt: Date.now() + this.timeoutMs };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.answer(req.id, false), this.timeoutMs);
      this.pending.set(req.id, { req, resolve, timer });
      this.emit({ state: 'pending', request: req });
    });
  }

  answer(id: string, approved: boolean): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(!!approved);
    this.emit({ state: 'done', id, approved: !!approved });
    return true;
  }

  list(): ConfirmRequest[] {
    return [...this.pending.values()].map((p) => p.req);
  }

  denyAll(): void {
    for (const id of [...this.pending.keys()]) this.answer(id, false);
  }
}

/** Runs one write tool call end to end: plan (dry run) → ask the user → run. Returns the text for the MCP client. */
export async function runWriteTool(ctx: WriteContext, broker: ConfirmBroker, name: string, input: unknown, client?: string): Promise<string> {
  const plan = await planWrite(ctx, name, input);
  const approved = await broker.ask(plan, client);
  if (!approved) throw new Error('The user did not approve this change in K8sConsole (denied or timed out). Nothing was changed.');
  return plan.run();
}
