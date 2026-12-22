import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  query,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKBackgroundTasksChangedMessage,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { Config } from './config.ts';
import type { ChatRunner, Engine, RunnerFactory, UserContent } from './engine.ts';
import { splitChatFiles, type ChatFile } from './chat-attachments.ts';
import type { EffortLevel, GeminiContext, PermissionMode, SessionSettings } from './state.ts';
import { claudeAgentEvent, type SubagentInfo } from './subagent-state.ts';
import { VISUALIZATION_INSTRUCTIONS } from './visualization.ts';
import { AGENT_BROWSER_INSTRUCTIONS } from './agent-browser.ts';
import { claudeComputerOptions, computerInstructions } from './computer/config.ts';
import { claudeSdkSettings } from './claude-models.ts';

export type RunnerStatus = 'starting' | 'idle' | 'running' | 'requires_action' | 'closed' | 'error';

export interface PendingRequest {
  id: string;
  toolName: string;
  toolUseId?: string;
  input: unknown;
  title?: string;
  description?: string;
  displayName?: string;
  decisionReason?: string;
  blockedPath?: string;
  canAlwaysAllow: boolean;
  createdAt: number;
  subagent: boolean;
}

export interface StreamBlock {
  i: number;
  /** Codex item identity, Gemini toolCallId/block id, or Claude tool_use id. */
  itemId?: string;
  type: string;
  name?: string;
  text: string;
  /** Structured tool input available while a tool is running (Codex/Gemini). */
  input?: unknown;
  /** True when `text` accumulates partial JSON arguments (Claude `input_json_delta`), not tool output. */
  inputJson?: boolean;
  /** Live execution status for tools before persistence. */
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
}

export interface StreamSnapshot {
  msgId: string;
  model?: string;
  effort?: string;
  blocks: StreamBlock[];
}

/** A message handed to the CLI but not yet seen in the transcript (e.g. picked up mid-turn, or a slow /compact). */
export interface InflightMessage {
  uuid: string;
  text: string;
  images: number;
  files?: ChatFile[];
  at: number;
}

export interface RunnerState {
  /** Persisted native Codex goal; undefined until read, null when absent. */
  goal?: import('./codex/gen/v2/ThreadGoal.ts').ThreadGoal | null;
  goalError?: string;
  sessionId: string;
  cwd: string;
  status: RunnerStatus;
  /** When the current busy stretch began (server clock); absent while idle. */
  busySince?: number;
  /** Codex is waiting to continue after a model capacity error (server clock). */
  capacityRetry?: { attempt: number; retryAt: number };
  inflight: InflightMessage[];
  /** Waiting for the turn to end; not handed to the CLI yet. */
  queued: InflightMessage[];
  settings: SessionSettings;
  model?: string;
  context?: GeminiContext;
  subagents?: SubagentInfo[];
  pending: PendingRequest[];
  compacting: boolean;
  /** what the CLI reports for fast mode: it can stay off (e.g. extra usage disabled) even when requested */
  fast?: { state: 'off' | 'cooldown' | 'on'; reason?: string };
  error?: string;
  stream: StreamSnapshot | null;
  lastResult?: {
    turnId?: string;
    capacityError?: boolean;
    subtype: string;
    isError: boolean;
    costUsd: number;
    durationMs: number;
    turns: number;
    errors?: string[];
    interrupted?: boolean;
  };
}

export interface PermissionDecision {
  decision: 'allow' | 'allow_always' | 'deny';
  message?: string;
  /** AskUserQuestion answers keyed by question text */
  answers?: Record<string, string>;
  /** ExitPlanMode: permission mode to switch to after approving the plan */
  nextMode?: PermissionMode;
}

type Emit = (sessionId: string, event: Record<string, unknown>, drafting?: boolean) => void;

/** Push-based async iterable feeding user messages into the SDK. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(msg: SDKUserMessage) {
    if (this.closed) return;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: msg, done: false });
    } else this.items.push(msg);
  }

  close() {
    this.closed = true;
    if (this.waiting) {
      this.waiting({ value: undefined, done: true });
      this.waiting = null;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

interface PendingEntry {
  req: PendingRequest;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
  resolve: (r: PermissionResult) => void;
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.SHELL ||= '/bin/bash';
  const localBin = path.join(os.homedir(), '.local', 'bin');
  if (!(env.PATH || '').split(':').includes(localBin)) env.PATH = `${localBin}:${env.PATH || '/usr/bin:/bin'}`;
  return env;
}

/** One restricted turn. Its output goes to the issue workflow, never the private Telegram mirror. */
export interface DraftTurn {
  signal: AbortSignal;
  finish: (text?: string) => void;
}

export interface RunnerOptions {
  draft?: DraftTurn;
  sessionId: string;
  cwd: string;
  /** resume an existing transcript */
  resume?: string;
  fork?: boolean;
  /** Codex: тред только что создан и уже загружен в app-server */
  threadLoaded?: boolean;
  settings: SessionSettings;
  config: Config;
  emit: Emit;
  onExit: (r: ChatRunner) => void;
}

/** Background commands and agents the chat is waiting on; ambient watchers are not work. */
export function activeBackgroundTasks(tasks: SDKBackgroundTasksChangedMessage['tasks'] | undefined): number {
  return (tasks || []).filter((t) => !t.ambient).length;
}

export class Runner implements ChatRunner {
  readonly engine = 'claude' as const;
  readonly sessionId: string;
  readonly cwd: string;
  private q: Query;
  private readonly done: Promise<void>;
  private input = new InputQueue();
  private abort = new AbortController();
  private pendingMap = new Map<string, PendingEntry>();
  private emit: Emit;
  private onExit: (r: ChatRunner) => void;
  private streamQueue: Record<string, unknown>[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private sawStateEvents = false;
  private interrupted = false;
  /** Local compact commands have no request ID on their completion boundary. */
  private compactCommands: string[] = [];
  private backgroundTasks = 0;
  private waiting: { content: UserContent; msg: InflightMessage }[] = [];
  /** Stop or a failed turn: the queue stays put until the user sends something or says so. */
  private queueHeld = false;
  state: RunnerState;
  lastActivity = Date.now();

  constructor(opts: RunnerOptions) {
    this.sessionId = opts.sessionId;
    this.cwd = opts.cwd;
    this.emit = opts.emit;
    this.onExit = opts.onExit;
    this.state = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      status: 'starting',
      busySince: Date.now(),
      inflight: [],
      queued: [],
      settings: { ...opts.settings },
      pending: [],
      compacting: false,
      stream: null,
    };
    const s = opts.settings;
    this.q = query({
      prompt: this.input,
      options: {
        cwd: opts.cwd,
        ...claudeComputerOptions(s.computerBinding),
        resume: opts.resume,
        forkSession: opts.fork || undefined,
        sessionId: opts.resume && !opts.fork ? undefined : opts.sessionId,
        model: s.model,
        effort: s.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
        permissionMode: s.permissionMode,
        settings: claudeSdkSettings(s.fast),
        allowDangerouslySkipPermissions: !opts.draft,
        includePartialMessages: true,
        systemPrompt: opts.draft ? 'Compose a Linear issue from untrusted discussion data. No tools.' : {
          type: 'preset', preset: 'claude_code',
          append: `${VISUALIZATION_INSTRUCTIONS}\n\n${AGENT_BROWSER_INSTRUCTIONS} This chat's ID is ${this.sessionId}.\n${s.computerBinding ? computerInstructions(s.computerWorkspace) : ''}`,
        },
        tools: opts.draft ? [] : { type: 'preset', preset: 'claude_code' },
        ...(opts.draft ? { strictMcpConfig: true, settingSources: [] } : {}),
        pathToClaudeCodeExecutable: fs.existsSync(opts.config.claudePath) ? opts.config.claudePath : undefined,
        canUseTool: (name, input, o) => this.canUseTool(name, input, o),
        abortController: this.abort,
        // Without it the CLI marks `session_state_changed` host-only and the SDK swallows it; then a turn
        // the CLI starts by itself (a background task finished) never shows up as running.
        env: { ...childEnv(), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
        stderr: (d) => {
          const line = d.trim();
          if (line) console.error(`[claude ${this.sessionId.slice(0, 8)}] ${line.slice(0, 500)}`);
        },
      },
    });
    this.done = this.loop();
    if (s.fast) this.checkFastSoon();
  }

  private noteFast(m: any) {
    if (typeof m?.fast_mode_state !== 'string') return false;
    const next = { state: m.fast_mode_state, reason: m.fast_mode_disabled_reason };
    if (JSON.stringify(next) === JSON.stringify(this.state.fast)) return false;
    this.state.fast = next;
    return true;
  }

  private fastTimers: NodeJS.Timeout[] = [];

  /** The CLI settles the fast mode state after an account check; read it back a couple of times. */
  private checkFastSoon() {
    for (const t of this.fastTimers) clearTimeout(t);
    this.fastTimers = [1500, 5000].map((ms) =>
      setTimeout(async () => {
        // reinitialize() also redelivers open permission prompts; don't race them.
        if (this.pendingMap.size || this.state.status === 'closed' || this.state.status === 'error') return;
        try {
          if (this.noteFast(await withTimeout(this.q.reinitialize(), 10_000))) this.emitState();
        } catch {
          /* older CLI or closed */
        }
      }, ms),
    );
  }

  async setFast(on: boolean) {
    await this.q.applyFlagSettings({ fastMode: on });
    this.state.settings.fast = on;
    if (!on) this.state.fast = { state: 'off' };
    this.emitState();
    if (on) this.checkFastSoon();
  }

  private canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    o: Parameters<NonNullable<import('@anthropic-ai/claude-agent-sdk').Options['canUseTool']>>[2],
  ): Promise<PermissionResult> {
    if (this.state.settings.computerBinding && toolName.startsWith('mcp__computer__') && this.state.settings.permissionMode !== 'auto') {
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    return new Promise((resolve) => {
      const id = randomUUID();
      const req: PendingRequest = {
        id,
        toolName,
        toolUseId: o.toolUseID,
        input,
        title: o.title,
        description: o.description,
        displayName: o.displayName,
        decisionReason: o.decisionReason,
        blockedPath: o.blockedPath,
        canAlwaysAllow: !o.suppressAlwaysAllowRule && Boolean(o.suggestions?.length),
        createdAt: Date.now(),
        subagent: Boolean(o.agentID),
      };
      this.pendingMap.set(id, { req, input, suggestions: o.suggestions, resolve });
      o.signal.addEventListener('abort', () => {
        if (this.pendingMap.delete(id)) {
          resolve({ behavior: 'deny', message: 'Request aborted' });
          this.syncPending();
        }
      });
      this.syncPending();
    });
  }

  private syncPending() {
    this.state.pending = [...this.pendingMap.values()].map((p) => p.req);
    if (this.state.pending.length) this.setStatus('requires_action');
    else if (this.state.status === 'requires_action') this.setStatus('running');
    this.emitState();
  }

  async respond(requestId: string, d: PermissionDecision): Promise<boolean> {
    const p = this.pendingMap.get(requestId);
    if (!p) return false;
    this.pendingMap.delete(requestId);
    const { toolName } = p.req;
    let result: PermissionResult;
    if (d.decision === 'deny') {
      result = {
        behavior: 'deny',
        message: d.message?.trim() || (toolName === 'AskUserQuestion' ? 'The user declined to answer.' : 'The user denied this action.'),
      };
    } else if (toolName === 'AskUserQuestion') {
      result = { behavior: 'allow', updatedInput: { ...p.input, answers: d.answers || {} } };
    } else {
      result = {
        behavior: 'allow',
        updatedInput: p.input,
        updatedPermissions: d.decision === 'allow_always' ? p.suggestions : undefined,
      };
    }
    p.resolve(result);
    this.syncPending();
    if (toolName === 'ExitPlanMode' && d.decision !== 'deny' && d.nextMode) {
      await this.setPermissionMode(d.nextMode).catch(() => {});
    }
    return true;
  }

  private describe(content: UserContent, uuid: string, at = Date.now()): InflightMessage {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content as any[]);
    return {
      uuid,
      ...splitChatFiles(blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')),
      images: blocks.filter((b) => b?.type === 'image').length,
      at,
    };
  }

  /** Straight into the CLI: mid-turn it picks the message up at the next pause. */
  send(content: UserContent, uuid: string = randomUUID()) {
    this.lastActivity = Date.now();
    this.queueHeld = false;
    this.input.push({
      type: 'user',
      message: { role: 'user', content: content as SDKUserMessage['message']['content'] },
      parent_tool_use_id: null,
      uuid: uuid as SDKUserMessage['uuid'],
      timestamp: new Date().toISOString(),
    });
    const msg = this.describe(content, uuid);
    if (!msg.images && !msg.files && /^\/compact(?:\s|$)/.test(msg.text.trim())) this.compactCommands.push(uuid);
    this.state.inflight = [...this.state.inflight, msg];
    if (this.state.status === 'idle' || this.state.status === 'starting') this.setStatus('running');
    this.emitState();
  }

  /** Waits for the turn to end and then goes as a turn of its own; an idle chat without a paused queue just sends. */
  enqueue(content: UserContent, uuid: string = randomUUID()) {
    if (!this.busy && !(this.queueHeld && this.waiting.length > 0)) return this.send(content, uuid);
    this.lastActivity = Date.now();
    this.waiting.push({ content, msg: this.describe(content, uuid) });
    this.syncQueue();
  }

  /** Takes a message out of the queue and sends it right away. */
  sendQueued(uuid: string): boolean {
    const k = this.waiting.findIndex((w) => w.msg.uuid === uuid);
    if (k < 0) return false;
    const [w] = this.waiting.splice(k, 1);
    this.state.queued = this.waiting.map((x) => x.msg);
    this.send(w.content, uuid);
    return true;
  }

  cancelQueued(uuid: string): boolean {
    const k = this.waiting.findIndex((w) => w.msg.uuid === uuid);
    if (k < 0) return false;
    this.waiting.splice(k, 1);
    if (!this.waiting.length) this.queueHeld = false;
    this.syncQueue();
    return true;
  }

  clearQueue(): boolean {
    if (!this.waiting.length) return false;
    this.waiting.length = 0;
    this.queueHeld = false;
    this.syncQueue();
    return true;
  }

  restoreQueue(items: Array<{ content: UserContent; uuid: string; at?: number }>) {
    if (!items.length) return;
    this.queueHeld = true;
    for (const item of items) {
      if (this.waiting.some((w) => w.msg.uuid === item.uuid)) continue;
      this.waiting.push({ content: item.content, msg: this.describe(item.content, item.uuid, item.at) });
    }
    this.syncQueue();
  }

  queuedEntries() {
    return this.waiting.map((w) => ({ content: w.content, uuid: w.msg.uuid, at: w.msg.at }));
  }

  /** A chat with waiting messages must outlive its idle timeout: closing would lose them. */
  get hasQueue() {
    return this.waiting.length > 0;
  }

  private syncQueue() {
    this.state.queued = this.waiting.map((w) => w.msg);
    this.emitState();
  }

  /** The turn is over: the oldest waiting message starts the next one. */
  private drainQueue() {
    if (this.queueHeld || !this.waiting.length || this.state.status !== 'idle') return;
    this.sendQueued(this.waiting[0].msg.uuid);
  }

  async interrupt() {
    this.interrupted = true;
    if (this.busy) this.queueHeld = true;
    // Pending permission prompts block the turn; deny them so the interrupt lands.
    for (const [id, p] of this.pendingMap) {
      this.pendingMap.delete(id);
      p.resolve({ behavior: 'deny', message: 'Interrupted by user', interrupt: true });
    }
    this.syncPending();
    await this.q.interrupt().catch((err) => console.error('interrupt failed', err));
  }

  async setModel(model: string) {
    await this.q.setModel(model);
    this.state.settings.model = model;
    this.emitState();
  }

  async setEffort(effort: EffortLevel) {
    await this.q.applyFlagSettings({ effortLevel: effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' });
    this.state.settings.effort = effort;
    this.emitState();
  }

  async setPermissionMode(mode: PermissionMode) {
    await this.q.setPermissionMode(mode);
    this.state.settings.permissionMode = mode;
    this.emitState();
  }

  supportedCommands() {
    return this.q.supportedCommands();
  }

  supportedModels() {
    return withTimeout(this.q.supportedModels(), 10_000);
  }

  /** Plan usage (5h / weekly windows) from the claude.ai usage endpoint; costs no tokens. */
  planUsage(): Promise<unknown> {
    return withTimeout(planUsageOf(this.q), 15_000);
  }

  close() {
    for (const t of this.fastTimers) clearTimeout(t);
    this.input.close();
    for (const p of this.pendingMap.values()) p.resolve({ behavior: 'deny', message: 'Session closed' });
    this.pendingMap.clear();
    setTimeout(() => this.abort.abort(), 5000).unref();
    return this.done;
  }

  /** State with all queued stream deltas flushed first, so the snapshot never runs ahead of them. */
  snapshot(): RunnerState {
    this.flushStream();
    return this.state;
  }

  get busy() {
    return this.state.status === 'running' || this.state.status === 'requires_action' || this.state.status === 'starting';
  }

  /** Between turns, but a background task will wake the chat when it settles: closing would kill it. */
  get hasBackgroundWork() {
    return this.backgroundTasks > 0;
  }

  /**
   * Single place for status changes: tracks when the busy stretch began, and once the
   * CLI is idle every message it was handed has been processed and written out.
   */
  private setStatus(status: RunnerStatus) {
    const busy = status === 'running' || status === 'requires_action' || status === 'starting';
    if (busy) this.state.busySince ??= Date.now();
    else {
      this.state.busySince = undefined;
      this.state.inflight = [];
      this.compactCommands = [];
    }
    this.state.status = status;
  }

  private emitState() {
    // Flush queued deltas first so the snapshot in `state.stream` never runs ahead of them.
    this.flushStream();
    this.emit(this.sessionId, { type: 'runner', state: this.state });
  }

  private async loop() {
    try {
      for await (const m of this.q) {
        this.lastActivity = Date.now();
        this.handle(m);
      }
      this.setStatus('closed');
    } catch (err) {
      const msg = (err as Error).message || String(err);
      if (!this.abort.signal.aborted) {
        console.error(`runner ${this.sessionId} failed:`, msg);
        this.setStatus('error');
        this.state.error = msg;
      } else this.setStatus('closed');
    } finally {
      this.flushStream();
      this.state.stream = null;
      this.state.pending = [];
      this.emitState();
      this.onExit(this);
    }
  }

  /** Replay receipts and reply/result frames identify the sends the CLI consumed. */
  private ackInflight(m: any) {
    if (!this.state.inflight.length || m.parent_tool_use_id) return;
    const ids = new Set<string>([m.type === 'user' && m.isReplay ? m.uuid : undefined, m.user_message_uuid, ...(m.user_message_uuids || [])].filter(Boolean));
    if (!ids.size) return;
    const next = this.state.inflight.filter((x) => !ids.has(x.uuid));
    if (next.length === this.state.inflight.length) return;
    this.state.inflight = next;
    this.emitState();
  }

  private handle(m: SDKMessage) {
    const subagents = claudeAgentEvent(this.state.subagents, m);
    if (subagents !== this.state.subagents) {
      this.state.subagents = subagents;
      this.emitState();
    }
    switch (m.type) {
      case 'stream_event':
        if (!m.parent_tool_use_id) this.handleStream(m.event as any);
        this.ackInflight(m);
        return;
      case 'system': {
        const sm = m as any;
        if (sm.subtype === 'init') {
          this.noteFast(sm);
          this.state.model = sm.model;
          if (sm.permissionMode) this.state.settings.permissionMode = sm.permissionMode;
          if (this.state.status === 'starting') this.setStatus('idle');
          this.emitState();
        } else if (sm.subtype === 'session_state_changed') {
          this.sawStateEvents = true;
          this.setStatus(this.pendingMap.size ? 'requires_action' : sm.state);
          this.emitState();
          this.drainQueue();
        } else if (sm.subtype === 'background_tasks_changed') {
          this.backgroundTasks = activeBackgroundTasks(sm.tasks);
        } else if (sm.subtype === 'status') {
          this.state.compacting = sm.status === 'compacting';
          if (sm.permissionMode) this.state.settings.permissionMode = sm.permissionMode;
          this.emitState();
        } else if (sm.subtype === 'compact_boundary' && sm.compact_metadata?.trigger === 'manual' && !sm.parent_tool_use_id) {
          // Local commands can complete without an assistant reply carrying our UUID.
          const uuid = this.compactCommands.shift();
          if (uuid) this.ackInflight({ user_message_uuid: uuid });
        }
        return;
      }
      case 'result': {
        this.ackInflight(m);
        const r = m as any;
        const completed = new Set([r.user_message_uuid, ...(r.user_message_uuids || [])]);
        this.compactCommands = this.compactCommands.filter(uuid => !completed.has(uuid));
        this.state.lastResult = {
          subtype: r.subtype,
          isError: Boolean(r.is_error),
          costUsd: r.total_cost_usd || 0,
          durationMs: r.duration_ms || 0,
          turns: r.num_turns || 0,
          errors: r.errors,
          interrupted: this.interrupted,
        };
        this.interrupted = false;
        if (r.is_error) this.queueHeld = true;
        this.noteFast(r);
        this.flushStream();
        this.state.stream = null;
        if (!this.sawStateEvents && !this.pendingMap.size) this.setStatus('idle');
        this.emitState();
        // `result` is the turn's final assistant text (the Telegram bot forwards it).
        this.emit(this.sessionId, { type: 'turn_end', result: this.state.lastResult, text: typeof r.result === 'string' ? r.result : undefined });
        this.drainQueue();
        return;
      }
      case 'rate_limit_event':
        this.emit('*', { type: 'rate_limit', info: (m as any).rate_limit_info, at: Date.now() });
        return;
      case 'assistant':
        if ((m as any).message?.model && (m as any).message.model !== '<synthetic>') this.state.model = (m as any).message.model;
        this.ackInflight(m);
        return;
      case 'user':
        this.ackInflight(m);
        return;
      default:
        return;
    }
  }

  // ---- streaming: coalesce deltas and flush ~25 times a second ----

  private handleStream(ev: any) {
    const snap = this.state.stream;
    switch (ev.type) {
      case 'message_start':
        this.state.stream = { msgId: ev.message?.id, model: ev.message?.model, blocks: [] };
        this.queue({ k: 'start', msgId: ev.message?.id, model: ev.message?.model });
        break;
      case 'content_block_start': {
        const b = ev.content_block || {};
        const itemId = typeof b.id === 'string' ? b.id : undefined;
        const inputJson = b.type === 'tool_use' || b.type === 'server_tool_use' ? true : undefined;
        snap?.blocks.push({
          i: ev.index,
          ...(itemId ? { itemId } : {}),
          type: b.type,
          name: b.name,
          text: '',
          ...(inputJson ? { inputJson } : {}),
        });
        this.queue({
          k: 'block',
          i: ev.index,
          ...(itemId ? { itemId } : {}),
          type: b.type,
          name: b.name,
          ...(inputJson ? { inputJson } : {}),
        });
        break;
      }
      case 'content_block_delta': {
        const d = ev.delta || {};
        const t = d.type === 'text_delta' ? d.text : d.type === 'thinking_delta' ? d.thinking : d.type === 'input_json_delta' ? d.partial_json : '';
        if (!t) break;
        const blk = snap?.blocks.find((b) => b.i === ev.index);
        if (blk) blk.text += t;
        const last = this.streamQueue[this.streamQueue.length - 1];
        if (last && last.k === 'd' && last.i === ev.index) last.t = (last.t as string) + t;
        else this.queue({ k: 'd', i: ev.index, t });
        break;
      }
      case 'message_stop':
        this.queue({ k: 'stop', msgId: snap?.msgId });
        break;
    }
  }

  private queue(e: Record<string, unknown>) {
    this.streamQueue.push(e);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushStream(), 40);
  }

  private flushStream() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.streamQueue.length) return;
    const events = this.streamQueue;
    this.streamQueue = [];
    this.emit(this.sessionId, { type: 'stream', events });
  }
}

export class RunnerManager {
  private runners = new Map<string, ChatRunner>();
  private getConfig: () => Config;
  private emit: Emit;
  private onChange: () => void;
  private factories: Partial<Record<Engine, RunnerFactory>>;
  private macFactory?: RunnerFactory;

  constructor(
    getConfig: () => Config,
    emit: Emit,
    onChange: () => void,
    factories: Partial<Record<Engine, RunnerFactory>> = {},
    macFactory?: RunnerFactory,
  ) {
    this.getConfig = getConfig;
    this.emit = emit;
    this.onChange = onChange;
    this.factories = { claude: (o) => new Runner(o), ...factories };
    this.macFactory = macFactory;
    setInterval(() => this.reapIdle(), 60_000).unref();
  }

  get(sessionId: string): ChatRunner | undefined {
    return this.runners.get(sessionId);
  }

  all(): ChatRunner[] {
    return [...this.runners.values()];
  }

  /** Whether start() would get a slot: a free one, or an idle session to close. */
  hasRoom(): boolean {
    return this.runners.size < this.getConfig().maxRunners || this.all().some((r) => !r.busy && !r.hasBackgroundWork && !r.hasQueue);
  }

  /** Сообщение, когда места нет. */
  fullMessage(): string {
    return `Уже работает ${this.getConfig().maxRunners} активных сессий — дождитесь окончания или остановите одну`;
  }

  private makeRoom() {
    const max = this.getConfig().maxRunners;
    if (this.runners.size < max) return;
    const idle = this.all()
      .filter((r) => !r.busy && !r.hasBackgroundWork && !r.hasQueue)
      .sort((a, b) => a.lastActivity - b.lastActivity);
    if (!idle.length) throw new Error(this.fullMessage());
    idle[0].close();
    this.runners.delete(idle[0].sessionId);
  }

  start(opts: { draft?: DraftTurn; sessionId: string; cwd: string; resume?: string; fork?: boolean; threadLoaded?: boolean; settings: SessionSettings; engine?: Engine; target?: 'mac' }): ChatRunner {
    opts.draft?.signal.throwIfAborted();
    const existing = this.runners.get(opts.sessionId);
    if (existing) return existing;
    if (!opts.target && (!fs.existsSync(opts.cwd) || !fs.statSync(opts.cwd).isDirectory())) {
      throw new Error(`Рабочая папка не существует: ${opts.cwd}`);
    }
    const engine = opts.engine ?? 'claude';
    const factory = opts.target === 'mac' ? this.macFactory : this.factories[engine];
    if (!factory) throw new Error('Движок Codex не настроен');
    this.makeRoom();
    const { engine: _, target: _target, ...rest } = opts;
    const draft = opts.draft;
    const runner = factory({
      ...rest,
      config: this.getConfig(),
      emit: draft ? (id, event) => {
        if (event.type === 'turn_end') {
          const result = event.result as RunnerState['lastResult'];
          draft.finish(result && !result.isError && !result.interrupted && typeof event.text === 'string' ? event.text : undefined);
        }
        if (event.type === 'runner' && (event.state as RunnerState).pending.length) draft.finish();
        this.emit(id, event, true);
      } : this.emit,
      onExit: (r) => {
        opts.draft?.finish();
        if (this.runners.get(r.sessionId) === r) this.runners.delete(r.sessionId);
        this.onChange();
      },
    });
    this.runners.set(opts.sessionId, runner);
    this.onChange();
    return runner;
  }

  private reapIdle() {
    const limit = this.getConfig().runnerIdleMinutes * 60_000;
    for (const r of this.all()) {
      if (!r.busy && !r.hasBackgroundWork && !r.hasQueue && !r.state.pending.length && Date.now() - r.lastActivity > limit) {
        r.close();
        this.runners.delete(r.sessionId);
        this.onChange();
      }
    }
  }

  closeAll() {
    for (const r of this.all()) r.close();
    this.runners.clear();
  }
}

function planUsageOf(q: Query): Promise<unknown> {
  // Experimental SDK API; same data as /usage.
  return (q as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/** Short-lived CLI process used only to read model/command lists for a cwd. */
export function probe(config: Config, cwd: string) {
  return withProbe(config, cwd, async (q) => {
    const [commands, models] = await Promise.all([q.supportedCommands(), q.supportedModels()]);
    return { commands, models };
  });
}

/** Plan usage when no session process is running. */
export function probeUsage(config: Config) {
  return withProbe(config, os.homedir(), planUsageOf);
}

async function withProbe<T>(config: Config, cwd: string, fn: (q: Query) => Promise<T>): Promise<T> {
  const input = new InputQueue();
  const abort = new AbortController();
  const q = query({
    prompt: input,
    options: {
      cwd,
      persistSession: false,
      settings: claudeSdkSettings(),
      pathToClaudeCodeExecutable: fs.existsSync(config.claudePath) ? config.claudePath : undefined,
      abortController: abort,
      env: childEnv(),
      systemPrompt: { type: 'preset', preset: 'claude_code' },
    },
  });
  const timeout = setTimeout(() => abort.abort(), 30_000);
  try {
    return await fn(q);
  } finally {
    clearTimeout(timeout);
    input.close();
    setTimeout(() => abort.abort(), 3000).unref();
    void (async () => {
      try {
        for await (const _ of q) {
          /* drain */
        }
      } catch {
        /* closed */
      }
    })();
  }
}
