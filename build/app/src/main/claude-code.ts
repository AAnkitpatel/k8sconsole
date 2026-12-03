// AI Assistant through the user's Claude Code installation (their own Claude login, no API key in K8sConsole).
// Each conversation runs one `claude -p` process in stream-json mode. Its only tools are K8sConsole's assistant tools,
// served by a private MCP endpoint on 127.0.0.1 with a random token that lives as long as the conversation.
// Built-in tools (shell, files, web) are switched off, hooks are disabled and nothing is saved to session history.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { AssistantEvent } from '../shared/types';
import { McpServer, newMcpToken } from './mcp';
import { ASSISTANT_MCP_TOOLS, runAssistantTool, SYSTEM_PROMPT, validateToolInput, type AssistantToolHost } from './assistant';

const PREFIX = 'mcp__k8sconsole__';

export interface ClaudeCodeOptions {
  /** Path of the claude executable, or null when it is not installed. */
  binary: () => string | null;
  host: AssistantToolHost;
  emit: (e: AssistantEvent) => void;
  model: () => string;
  effort: () => 'low' | 'medium' | 'high';
  /** Empty working directory, so no project instructions are picked up. */
  workDir: string;
  version: string;
  spawnFn?: typeof spawn;
  /** Idle conversations are closed after this long. */
  idleMs?: number;
}

interface Session {
  proc: ChildProcess;
  mcp: McpServer;
  /** A turn is running (between a user message and its result). */
  busy: boolean;
  wroteText: boolean;
  newMessage: boolean;
  stderr: string;
  idle?: NodeJS.Timeout;
  closed: boolean;
}

/** Human-readable error for a failed Claude Code turn. */
export function describeClaudeCodeError(text: string): string {
  const t = text.trim();
  if (/invalid api key|please run \/login|not logged in|authentication|oauth/i.test(t)) return 'Claude Code is not signed in. Run `claude` in a terminal once and sign in, then try again.';
  if (/rate limit|usage limit|limit reached/i.test(t)) return `Claude Code reports a usage limit: ${t.slice(0, 300)}`;
  return t ? t.slice(0, 1000) : 'Claude Code stopped unexpectedly.';
}

/** Maps one stream-json line from Claude Code to assistant events. */
export function mapClaudeCodeLine(j: any, s: { wroteText: boolean; newMessage: boolean }): Array<Omit<AssistantEvent, 'conversationId'>> {
  const out: Array<Omit<AssistantEvent, 'conversationId'>> = [];
  if (j?.type === 'stream_event') {
    const e = j.event;
    if (e?.type === 'message_start') s.newMessage = true;
    else if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') {
      const text = s.newMessage && s.wroteText ? `\n\n${e.delta.text}` : e.delta.text;
      s.newMessage = false;
      s.wroteText = true;
      out.push({ type: 'text', text });
    }
  } else if (j?.type === 'assistant') {
    for (const c of j.message?.content ?? []) {
      if (c?.type === 'tool_use' && typeof c.name === 'string') out.push({ type: 'tool', tool: { name: c.name.startsWith(PREFIX) ? c.name.slice(PREFIX.length) : c.name, input: JSON.stringify(c.input ?? {}) } });
    }
  } else if (j?.type === 'result') {
    if (j.is_error || (j.subtype && j.subtype !== 'success')) out.push({ type: 'error', error: describeClaudeCodeError(typeof j.result === 'string' && j.result ? j.result : String(j.subtype ?? 'error')) });
    out.push({ type: 'done' });
  }
  return out;
}

/** Arguments for the claude process (exported for tests). */
export function claudeCodeArgs(mcpConfig: string, model: string, effort: string): string[] {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--mcp-config', mcpConfig,
    '--strict-mcp-config',
    '--tools', '',
    '--allowedTools', 'mcp__k8sconsole',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--settings', JSON.stringify({ disableAllHooks: true }),
    '--system-prompt', SYSTEM_PROMPT,
    '--model', model,
    '--effort', effort,
  ];
}

export class ClaudeCodeAssistant {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly o: ClaudeCodeOptions) {}

  private async open(conversationId: string): Promise<Session> {
    const existing = this.sessions.get(conversationId);
    if (existing && !existing.closed) return existing;
    const bin = this.o.binary();
    if (!bin) throw new Error('Claude Code was not found. Install it (claude.com/claude-code) or set its path in Settings → AI Assistant.');
    const token = newMcpToken();
    const mcp = new McpServer({
      port: 0,
      token,
      version: this.o.version,
      tools: () => ASSISTANT_MCP_TOOLS,
      validate: (name, input) => validateToolInput(name, input),
      call: (name, input) => runAssistantTool(this.o.host, name, input),
    });
    await mcp.start();
    const config = JSON.stringify({ mcpServers: { k8sconsole: { type: 'http', url: `http://127.0.0.1:${mcp.port}/mcp`, headers: { Authorization: `Bearer ${token}` } } } });
    mkdirSync(this.o.workDir, { recursive: true, mode: 0o700 });
    const proc = (this.o.spawnFn ?? spawn)(bin, claudeCodeArgs(config, this.o.model(), this.o.effort()), { cwd: this.o.workDir, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
    const s: Session = { proc, mcp, busy: false, wroteText: false, newMessage: false, stderr: '', closed: false };
    this.sessions.set(conversationId, s);
    const emit = (e: Omit<AssistantEvent, 'conversationId'>) => this.o.emit({ conversationId, ...e });
    createInterface({ input: proc.stdout! }).on('line', (line) => {
      let j: any;
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      for (const e of mapClaudeCodeLine(j, s)) {
        if (e.type === 'done') {
          if (!s.busy) continue;
          s.busy = false;
          this.touch(conversationId, s);
        }
        emit(e);
      }
    });
    proc.stderr!.on('data', (d: Buffer) => {
      s.stderr = (s.stderr + d.toString()).slice(-4000);
    });
    const finish = (err?: Error) => {
      if (s.closed) return;
      s.closed = true;
      if (s.idle) clearTimeout(s.idle);
      void mcp.stop();
      if (this.sessions.get(conversationId) === s) this.sessions.delete(conversationId);
      if (s.busy) {
        s.busy = false;
        emit({ type: 'error', error: err ? (/ENOENT/.test(err.message) ? 'Claude Code was not found at the configured path.' : err.message) : describeClaudeCodeError(s.stderr) });
        emit({ type: 'done' });
      }
    };
    proc.on('error', finish);
    proc.on('exit', () => finish());
    return s;
  }

  private touch(id: string, s: Session) {
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => this.reset(id), this.o.idleMs ?? 15 * 60_000);
    s.idle.unref?.();
  }

  async send(conversationId: string, text: string, context?: string): Promise<void> {
    let s: Session;
    try {
      s = await this.open(conversationId);
    } catch (err) {
      this.o.emit({ conversationId, type: 'error', error: err instanceof Error ? err.message : String(err) });
      this.o.emit({ conversationId, type: 'done' });
      return;
    }
    if (s.idle) clearTimeout(s.idle);
    s.busy = true;
    s.newMessage = true;
    const content = context ? `<context>\n${context}\n</context>\n\n${text}` : text;
    s.proc.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
  }

  /** Interrupts the running turn; the conversation stays open. */
  stop(conversationId: string): void {
    const s = this.sessions.get(conversationId);
    if (!s || s.closed || !s.busy) return;
    s.proc.stdin!.write(JSON.stringify({ type: 'control_request', request_id: `stop-${Date.now()}`, request: { subtype: 'interrupt' } }) + '\n');
  }

  reset(conversationId: string): void {
    const s = this.sessions.get(conversationId);
    if (!s) return;
    this.sessions.delete(conversationId);
    s.busy = false;
    s.proc.stdin?.end();
    s.proc.kill();
  }

  shutdown(): void {
    for (const id of [...this.sessions.keys()]) this.reset(id);
  }

  get active(): number {
    return this.sessions.size;
  }
}
