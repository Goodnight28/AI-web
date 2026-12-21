import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODEX_HOME_DIR } from '../config.ts';
import type { ChatRunner, UserContent } from '../engine.ts';
import { splitChatFiles } from '../chat-attachments.ts';
import type { InflightMessage, PendingRequest, PermissionDecision, RunnerOptions, RunnerState, RunnerStatus } from '../runner.ts';
import type { EffortLevel, PermissionMode } from '../state.ts';
import type { AppServer } from './appserver.ts';
import type { AskForApproval, SandboxMode, SandboxPolicy, UserInput } from './gen/v2/index.ts';
import { blockOf } from './blocks.ts';
import { changeOldNew, changesOldNew } from './diff.ts';
import { redactConfig } from './env-sync.ts';
import { CAPACITY_CONTINUE, CAPACITY_MESSAGE, isCapacityError } from './capacity.ts';

/** Режимы разрешений Claude → политика и песочница Codex; остальные режимы Codex-чатам не предлагаются (как `default`). */
export function permissionToCodex(mode: PermissionMode): { approvalPolicy: AskForApproval; sandbox: SandboxMode } {
  switch (mode) {
    case 'acceptEdits':
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
    case 'plan':
      return { approvalPolicy: 'on-request', sandbox: 'read-only' };
    case 'bypassPermissions':
      return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
    default:
      return { approvalPolicy: 'untrusted', sandbox: 'workspace-write' };
  }
}

/** `turn/start` принимает песочницу объектом, а `thread/resume` — строкой. */
function sandboxPolicyOf(sandbox: SandboxMode): SandboxPolicy {
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (sandbox === 'read-only') return { type: 'readOnly', networkAccess: false };
  return { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

interface PendingEntry {
  req: PendingRequest;
  /** что ответить серверу Codex, если запрос закрывается без решения пользователя (прерывание, закрытие чата) */
  decline: unknown;
  /** ответ серверу по решению пользователя */
  answer?: (d: PermissionDecision) => unknown;
  resolve: (r: unknown) => void;
}

/** Ответ «отказать» на запрос сервера Codex (решение пользователя «нет»). */
export function declineFor(method: string): unknown {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput':
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null, _meta: null };
    default:
      throw new Error(`Неизвестный запрос app-server: ${method}`);
  }
}

/** Ответ на запрос, закрытый без решения пользователя: для одобрений — `cancel`, для остальных тот же отказ. */
function cancelFor(method: string): unknown {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'cancel' };
    case 'mcpServer/elicitation/request':
      return { action: 'cancel', content: null, _meta: null };
    default:
      return declineFor(method);
  }
}

const MAX_DIFF = 20000;
const MAX_LIVE_TOOL_OUTPUT = 64_000;
const CAPACITY_DELAYS = [15, 30, 60, 120, 240, 480];

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : { value };
}

function liveTodosOf(text: string) {
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
    .map((content) => ({ content, status: 'pending', activeForm: content }));
}

/** Extract structured tool input from a Codex `item/started` payload when available. */
function toolInputOf(item: any, blockName?: string): Record<string, unknown> | undefined {
  switch (item?.type) {
    case 'commandExecution':
      return typeof item.command === 'string' && item.command ? { command: item.command } : undefined;
    case 'fileChange': {
      const changes: any[] = Array.isArray(item.changes) ? item.changes : [];
      if (!changes.length) return undefined;
      if (blockName === 'Write') return { file_path: changes[0].path, content: String(changes[0].diff ?? '') };
      const { old: oldText, new: newText } = changesOldNew(changes);
      return {
        file_path: changes[0]?.path ?? '',
        old_string: oldText,
        new_string: newText,
        files: changes.map((c) => ({ path: c.path, kind: c.kind?.type, ...(c.kind?.move_path ? { move_path: c.kind.move_path } : {}) })),
      };
    }
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return item.arguments !== undefined ? asObject(item.arguments) : undefined;
    case 'webSearch': {
      const a = item.action;
      const query = item.query || a?.query || (Array.isArray(a?.queries) ? a.queries.join(' · ') : '') || a?.url || '';
      return query ? { query } : undefined;
    }
    case 'plan':
      return typeof item.text === 'string' && item.text.trim() ? { todos: liveTodosOf(item.text) } : undefined;
    case 'collabAgentToolCall':
      return item.tool || item.prompt
        ? { description: String(item.tool ?? ''), prompt: String(item.prompt ?? ''), ...(item.model ? { subagent_type: item.model } : {}) }
        : undefined;
    case 'subAgentActivity':
      return item.kind || item.agentPath || item.agentThreadId
        ? { description: `${item.kind ?? ''}: ${item.agentPath || item.agentThreadId || ''}`, prompt: '' }
        : undefined;
    default:
      return undefined;
  }
}

type Goal = import('./gen/v2/ThreadGoal.ts').ThreadGoal;
type GoalUpdate = import('./goals.ts').GoalUpdate;

/** Вопросы формы MCP-сервера → вопросы карточки; null — форма слишком сложная (мультивыбор, вложенные объекты). */
function elicitationQuestions(p: any): { questions: any[]; content: (answers: Record<string, string>) => Record<string, unknown> } | null {
  const props = p.requestedSchema?.properties;
  if (p.mode !== 'form' || !props || typeof props !== 'object') return null;
  const message = typeof p.message === 'string' ? p.message : '';
  const entries = Object.entries<any>(props);
  if (!entries.length) {
    // форма без полей — просто подтверждение
    const label = 'Подтвердить';
    return { questions: [{ header: p.serverName, question: message || label, options: [{ label, description: '' }], multiSelect: false }], content: () => ({}) };
  }
  const questions: any[] = [];
  const fields: { text: string; key: string; type: string; values?: Map<string, unknown> }[] = [];
  for (const [key, f] of entries) {
    if (!f || f.type === 'array' || f.type === 'object') return null;
    let text = String(f.title || f.description || key);
    if (!questions.length && message) text = `${message}\n${text}`;
    while (fields.some((x) => x.text === text)) text += ' ';
    const values = new Map<string, unknown>();
    if (Array.isArray(f.oneOf)) for (const o of f.oneOf) values.set(String(o.title ?? o.const), o.const);
    else if (Array.isArray(f.enum)) f.enum.forEach((v: string, i: number) => values.set(String(f.enumNames?.[i] ?? v), v));
    else if (f.type === 'boolean') {
      values.set('Да', true);
      values.set('Нет', false);
    }
    questions.push({ header: p.serverName, question: text, options: [...values.keys()].map((label) => ({ label, description: '' })), multiSelect: false });
    fields.push({ text, key, type: f.type, values: values.size ? values : undefined });
  }
  return {
    questions,
    content: (answers) => {
      const out: Record<string, unknown> = {};
      for (const f of fields) {
        const a = answers[f.text];
        if (a === undefined || a === '') continue;
        if (f.values?.has(a)) out[f.key] = f.values.get(a);
        else if (f.type === 'number' || f.type === 'integer') out[f.key] = Number(a);
        else if (f.type === 'boolean') out[f.key] = /^(да|true|yes|1)$/i.test(a.trim());
        else out[f.key] = a;
      }
      return out;
    },
  };
}

/** Навыки Codex для списка `/`-команд; ошибка app-server — пустой список. */
export async function skillCommands(server: AppServer, cwd: string, config?: Record<string, unknown>) {
  try {
    const settings = config?.['skills.config'];
    const disabled = new Set(Array.isArray(settings) ? settings.filter((x) => x?.enabled === false).map((x) => x.path) : []);
    const res = await server.request<any>('skills/list', { cwds: [cwd], forceReload: true });
    const out: { name: string; description: string; argumentHint: string }[] = [];
    for (const entry of res?.data ?? []) {
      for (const s of entry.skills ?? []) {
        if (s.enabled === false || disabled.has(s.path)) continue;
        out.push({ name: s.name, description: s.shortDescription || s.description || '', argumentHint: '' });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export type CodexRunnerOptions = RunnerOptions & {
  server: AppServer;
  /** тред только что создан и уже загружен в app-server; иначе перед первым ходом нужен `thread/resume` */
  threadLoaded?: boolean;
  /**
   * значение `serviceTier` для быстрого режима (из `model/list`); без него быстрый режим недоступен. Функция получает
   * текущую модель чата и вызывается заново при смене модели и на каждом ходе.
   */
  fastTier?: string | null | ((model: string | undefined) => string | null);
  /** `config` для `thread/resume` (серверы MCP проекта и т.п.); готовится перед загрузкой треда */
  threadConfig?: () => Promise<Record<string, unknown> | undefined>;
  /** куда писать картинки из сообщений; по умолчанию `<CODEX_HOME_DIR>/tmp` */
  tmpDir?: string;
};

/** Чат Codex: id чата = id треда, один общий `codex app-server` на все чаты. */
export class CodexRunner implements ChatRunner {
  readonly engine = 'codex' as const;
  readonly sessionId: string;
  readonly cwd: string;
  private server: AppServer;
  private threadConfig: CodexRunnerOptions['threadConfig'];
  private emit: RunnerOptions['emit'];
  private onExit: RunnerOptions['onExit'];
  private fastTierOf: (model: string | undefined) => string | null;
  /** серверу уже уходил `serviceTier`: если у новой модели быстрого уровня нет, его надо сбросить */
  private tierSent = false;
  private tmpDir: string;
  private loaded: boolean;
  private closed = false;
  private unsubscribe: () => void;
  private unsubscribeExit: () => void;
  /** отправки в app-server идут по одной: дополнение хода должно знать id хода */
  private chain: Promise<void> = Promise.resolve();
  private turnId: string | null = null;
  private doneTurns = new Set<string>();
  private interrupted = false;
  /** `interrupt()` вызван, ход ещё не кончился: новые запросы разрешений не показываются */
  private interrupting = false;
  private readonly drafting: boolean;
  private lastText = '';
  private images: string[] = [];
  private pendingMap = new Map<string, PendingEntry>();
  /** изменения файлов по id элемента fileChange: запрос на правку приходит только с id элемента */
  private fileChanges = new Map<string, any[]>();
  private streamQueue: Record<string, unknown>[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private blockIndex = new Map<string, number>();
  /** `failed` — вернулось после неудачной отправки; такие идут впереди очереди в порядке отправки */
  private waiting: { content: UserContent; msg: InflightMessage; failed?: boolean }[] = [];
  /** Stop or a failed turn: the queue stays put until the user sends something or says so. */
  private queueHeld = false;
  private capacityTimer: NodeJS.Timeout | null = null;
  /** Consecutive capacity failures without model output or tool activity. */
  private capacityAttempts = 0;
  private capacityRevision = 0;
  /** An automatic continuation can be queued behind another app-server operation. */
  private capacityDispatchUuid: string | null = null;
  private capacityGoalNeedsRead = false;
  private goalRevision = 0;
  state: RunnerState;
  lastActivity = Date.now();

  constructor(opts: CodexRunnerOptions) {
    this.drafting = Boolean(opts.draft);
    this.sessionId = opts.sessionId;
    this.cwd = opts.cwd;
    this.emit = opts.emit;
    this.onExit = opts.onExit;
    this.server = opts.server;
    this.threadConfig = opts.threadConfig;
    const ft = opts.fastTier ?? null;
    this.fastTierOf = typeof ft === 'function' ? ft : () => ft;
    this.tmpDir = opts.tmpDir ?? path.join(CODEX_HOME_DIR, 'tmp');
    this.loaded = Boolean(opts.threadLoaded);
    this.state = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      status: 'idle',
      inflight: [],
      queued: [],
      settings: { ...opts.settings },
      model: opts.settings.model,
      pending: [],
      compacting: false,
      stream: null,
    };
    if (opts.settings.fast) this.state.fast = this.fastState(true);
    this.unsubscribe = this.server.onNotification((method, params) => this.onNotification(method, params));
    this.unsubscribeExit = this.server.onExit(() => this.onServerExit());
  }

  // ---- настройки: только запоминаются, применяются со следующего хода ----

  async setModel(model: string) {
    this.state.settings.model = model;
    this.state.model = model;
    // у новой модели быстрый уровень может быть (или не быть)
    if (this.state.settings.fast) this.state.fast = this.fastState(true);
    this.emitState();
  }

  async setEffort(effort: EffortLevel) {
    this.state.settings.effort = effort;
    this.emitState();
  }

  async setPermissionMode(mode: PermissionMode) {
    this.state.settings.permissionMode = mode;
    this.emitState();
  }

  private fastState(on: boolean): NonNullable<RunnerState['fast']> {
    return !on ? { state: 'off' } : this.fastTierOf(this.state.settings.model) ? { state: 'on' } : { state: 'off', reason: 'unavailable' };
  }

  async setFast(on: boolean) {
    this.state.settings.fast = on;
    this.state.fast = this.fastState(on);
    this.emitState();
  }

  /** Reading persisted state must not load a thread or restart its autonomous work. */
  async getGoal(): Promise<Goal | null> {
    const revision = this.goalRevision;
    const result = await this.server.request<{ goal: Goal | null }>('thread/goal/get', { threadId: this.sessionId });
    if (!this.closed && revision === this.goalRevision) this.applyGoal(result.goal);
    return this.state.goal ?? null;
  }

  setGoal(patch: GoalUpdate): Promise<Goal | null> {
    const work = this.chain.then(async () => {
      await this.ensureLoaded();
      if (this.closed) throw new Error('Чат закрыт');
      const revision = this.goalRevision;
      let result: { goal: Goal };
      try {
        result = await this.server.request<{ goal: Goal }>('thread/goal/set', { threadId: this.sessionId, ...patch, origin: 'user' });
        this.state.goalError = undefined;
      } catch (error) {
        this.state.goalError = 'Не удалось изменить цель Codex. Попробуйте ещё раз.';
        this.emitState();
        throw error;
      }
      // A notification can carry newer accounting or even clear the goal before the response arrives.
      if (!this.closed && revision === this.goalRevision) this.applyGoal(result.goal);
      return this.state.goal ?? null;
    });
    this.chain = work.then(() => {}, () => {});
    return work;
  }

  clearGoal(): Promise<void> {
    const work = this.chain.then(async () => {
      await this.ensureLoaded();
      if (this.closed) throw new Error('Чат закрыт');
      const revision = this.goalRevision;
      await this.server.request('thread/goal/clear', { threadId: this.sessionId, origin: 'user' });
      if (!this.closed && revision === this.goalRevision) this.applyGoal(null);
    });
    this.chain = work.catch(() => {});
    return work;
  }

  private applyGoal(goal: Goal | null) {
    this.goalRevision++;
    this.state.goal = goal;
    this.lastActivity = Date.now();
    this.emitState();
  }

  /** An active goal starts work immediately. Stage it until the first turn has received the user's input/settings. */
  async sendWithGoal(content: UserContent, goal: GoalUpdate, uuid?: string) {
    await this.setGoal({ ...goal, status: 'paused' });
    this.send(content, uuid);
    await this.chain;
    if (this.closed || this.state.error) return;
    // The message was sent: return its chat even if activation fails, otherwise retry would duplicate that message.
    await this.setGoal({ status: 'active' }).catch(() => {});
  }

  // ---- сообщения и очередь ----

  private describe(content: UserContent, uuid: string, at = Date.now()): InflightMessage {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content as any[]);
    return {
      uuid,
      ...splitChatFiles(blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')),
      images: blocks.filter((b) => b?.type === 'image').length,
      at,
    };
  }

  /** Straight to Codex: mid-turn it joins the running turn (`turn/steer`). */
  send(content: UserContent, uuid: string = randomUUID()) {
    this.clearCapacityRetry();
    this.sendMessage(content, uuid);
  }

  /** Skip the pending capacity delay, or resume manually after stopping/exhaustion/restart. */
  continueAfterCapacity(turnId: string, savedTurnId?: string): boolean {
    if (this.closed || (this.busy && !this.state.capacityRetry)) return false;
    const last = this.state.lastResult;
    if (!turnId || (last ? !last.capacityError || last.turnId !== turnId : savedTurnId !== turnId)) return false;
    // Keep the verified failure when Stop cancels a cold continuation before it reaches Codex.
    if (!this.state.lastResult) this.capacityGoalNeedsRead = true;
    this.state.lastResult ??= { subtype: 'failed', isError: true, capacityError: true, turnId, costUsd: 0, durationMs: 0, turns: 0, errors: [CAPACITY_MESSAGE] };
    const pending = Boolean(this.state.capacityRetry);
    this.clearCapacityRetry(!pending);
    this.sendMessage(CAPACITY_CONTINUE, randomUUID(), this.capacityRevision);
    return true;
  }

  private sendMessage(content: UserContent, uuid: string = randomUUID(), capacityRevision?: number) {
    if (this.closed) return;
    const recoveryTurn = this.state.lastResult?.capacityError ? this.state.lastResult.turnId : undefined;
    if (capacityRevision !== undefined) this.capacityDispatchUuid = uuid;
    this.lastActivity = Date.now();
    this.queueHeld = false;
    this.state.error = undefined;
    const msg = this.describe(content, uuid);
    if (capacityRevision === undefined) this.state.inflight = [...this.state.inflight, msg];
    if (this.state.status === 'idle' || this.state.status === 'starting') this.setStatus('running');
    this.emitState();
    this.chain = this.chain.then(() => this.dispatch(content, msg, capacityRevision, recoveryTurn)).catch((e) => console.error(`codex ${this.sessionId.slice(0, 8)}: отправка упала:`, e));
  }

  /** Waits for the turn to end and then goes as a turn of its own; an idle chat without a paused queue just sends. */
  enqueue(content: UserContent, uuid: string = randomUUID()) {
    if (this.state.capacityRetry || this.capacityDispatchUuid) return this.send(content, uuid);
    if (!this.busy && !(this.queueHeld && this.waiting.length > 0)) return this.send(content, uuid);
    this.lastActivity = Date.now();
    this.waiting.push({ content, msg: this.describe(content, uuid) });
    this.syncQueue();
  }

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

  private toInput(content: UserContent): UserInput[] {
    const blocks = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
    const input: UserInput[] = [];
    const texts = blocks.filter((b) => b.type === 'text').map((b: any) => b.text as string);
    const text = texts.join('\n');
    if (text.trim() || !blocks.some((b) => b.type === 'image')) input.push({ type: 'text', text, text_elements: [] });
    for (const b of blocks) {
      if (b.type !== 'image') continue;
      if (this.server.isMac) {
        input.push({ type: 'image', url: `data:${b.source.media_type};base64,${b.source.data}` });
        continue;
      }
      fs.mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
      const file = path.join(this.tmpDir, `${randomUUID()}.${IMAGE_EXT[b.source.media_type] ?? 'img'}`);
      fs.writeFileSync(file, Buffer.from(b.source.data, 'base64'), { mode: 0o600 });
      this.images.push(file);
      input.push({ type: 'localImage', path: file });
    }
    return input;
  }

  private cleanupImages() {
    for (const f of this.images.splice(0)) fs.rmSync(f, { force: true });
  }

  /** Старый тред после перезапуска сервера: перед первым ходом его надо загрузить. */
  private async ensureLoaded() {
    if (this.loaded) return;
    const s = this.state.settings;
    const config = await this.threadConfig?.();
    if (this.closed) return;
    try {
      await this.resume(s, config);
    } catch (e) {
      // в тексте ошибки app-server могут оказаться значения `config` (секреты серверов MCP): наружу и в лог — без них
      console.error(`codex ${this.sessionId.slice(0, 8)}: thread/resume:`, redactConfig(e instanceof Error ? e.message : String(e), config));
      throw new Error('Не удалось продолжить чат Codex');
    }
    this.loaded = true;
  }

  private async resume(s: RunnerState['settings'], config: Record<string, unknown> | undefined) {
    const { approvalPolicy, sandbox } = permissionToCodex(s.permissionMode ?? 'default');
    await this.server.request('thread/resume', {
      threadId: this.sessionId,
      cwd: this.cwd,
      model: s.model,
      approvalPolicy,
      sandbox,
      ...(config ? { config } : {}),
      excludeTurns: true,
    });
  }

  private async dispatch(content: UserContent, msg: InflightMessage, capacityRevision?: number, recoveryTurn?: string) {
    const cancelled = () => this.closed || (capacityRevision !== undefined && capacityRevision !== this.capacityRevision);
    if (cancelled()) return;
    let submitted = false;
    try {
      await this.ensureLoaded();
      if (cancelled()) return;
      if (capacityRevision !== undefined) this.capacityDispatchUuid = null;
      if (msg.text.trim() === '/compact' && !msg.images && !msg.files) {
        this.state.compacting = true;
        this.emitState();
        try {
          await this.server.request('thread/compact/start', { threadId: this.sessionId });
        } catch (e) {
          this.state.compacting = false;
          throw e;
        }
        return;
      }
      const input = this.toInput(content);
      const steerOf = this.turnId;
      if (steerOf) {
        try {
          submitted = true;
          await this.server.request('turn/steer', { threadId: this.sessionId, input, expectedTurnId: steerOf, clientUserMessageId: msg.uuid });
          return;
        } catch (e) {
          if (this.turnId === steerOf) throw e; // ход идёт, но дополнить его не вышло
          // ход закончился между проверкой и запросом — начнём новый
        }
        if (this.closed) return;
      }
      const s = this.state.settings;
      const { approvalPolicy, sandbox } = permissionToCodex(s.permissionMode ?? 'default');
      const params: Record<string, unknown> = {
        threadId: this.sessionId,
        clientUserMessageId: msg.uuid,
        input,
        // An already loaded thread can retain its old directory when resumed.
        cwd: this.cwd,
        model: s.model,
        effort: s.effort,
        approvalPolicy: this.drafting ? 'never' : approvalPolicy,
        sandboxPolicy: sandboxPolicyOf(this.drafting ? 'read-only' : sandbox),
      };
      const tier = this.fastTierOf(s.model);
      if (tier) {
        params.serviceTier = s.fast ? tier : null;
        this.tierSent = Boolean(s.fast);
      } else if (this.tierSent) {
        params.serviceTier = null;
        this.tierSent = false;
      }
      submitted = true;
      const res = await this.server.request<any>('turn/start', params);
      // Уведомление turn/started приходит раньше ответа; id из ответа — запасной вариант.
      const id = res?.turn?.id;
      if (this.closed) {
        // чат закрыли, пока ход стартовал: остановим его, иначе он бежал бы без хозяина
        if (id && res.turn.status === 'inProgress') void this.server.request('turn/interrupt', { threadId: this.sessionId, turnId: id }).catch(() => {});
        return;
      }
      if (id && !this.turnId && !this.doneTurns.has(id) && res.turn.status === 'inProgress') this.beginTurn(id);
      if (recoveryTurn && id && this.turnId === id && !this.interrupting && this.state.lastResult?.turnId === recoveryTurn) {
        try {
          if (this.capacityGoalNeedsRead && this.state.goal === undefined) await this.getGoal();
          this.capacityGoalNeedsRead = false;
          if (this.turnId === id && !this.interrupting && this.state.goal?.status === 'blocked') {
            const revision = this.goalRevision;
            const result = await this.server.request<{ goal: Goal }>('thread/goal/set', { threadId: this.sessionId, status: 'active', origin: 'user' });
            if (!this.closed && revision === this.goalRevision) this.applyGoal(result.goal);
          }
        } catch {
          this.state.goalError = 'Не удалось возобновить цель Codex. Попробуйте ещё раз.';
          this.emitState();
        }
      }
    } catch (e) {
      if (!submitted && cancelled()) return;
      this.failDispatch(content, msg, e instanceof Error ? e.message : String(e), capacityRevision !== undefined);
    }
  }

  /**
   * Сообщение не дошло до Codex: оно возвращается в начало очереди (видно в панели), очередь на паузе,
   * причина — в `state.error`. Если хода нет, чат ещё и возвращается в покой с ошибочным `turn_end`.
   */
  private failDispatch(content: UserContent, msg: InflightMessage, error: string, automatic = false) {
    console.error(`codex ${this.sessionId.slice(0, 8)}: не удалось отправить сообщение:`, error);
    this.state.inflight = this.state.inflight.filter((x) => x.uuid !== msg.uuid);
    if (this.closed) return;
    let at = 0;
    while (this.waiting[at]?.failed) at++;
    if (!automatic) this.waiting.splice(at, 0, { content, msg, failed: true });
    this.state.queued = this.waiting.map((w) => w.msg);
    this.queueHeld = true;
    this.state.error = `Не удалось отправить сообщение в Codex: ${error}`;
    if (this.turnId) {
      this.emitState();
      return;
    }
    this.cleanupImages();
    this.state.compacting = false;
    this.state.lastResult = { subtype: 'error', isError: true, costUsd: 0, durationMs: 0, turns: 0, errors: [error] };
    this.setStatus('idle');
    this.emitState();
    this.emit(this.sessionId, { type: 'turn_end', result: this.state.lastResult, text: undefined });
  }

  async interrupt() {
    const waitingForCapacity = Boolean(this.state.capacityRetry || this.capacityDispatchUuid);
    this.clearCapacityRetry();
    if (waitingForCapacity) {
      this.queueHeld = true;
      this.state.lastResult = { ...(this.state.lastResult ?? { subtype: 'interrupted', isError: false, costUsd: 0, durationMs: 0, turns: 0 }), interrupted: true };
      this.setStatus('idle');
      this.emitState();
      this.emit(this.sessionId, { type: 'turn_end', result: this.state.lastResult });
      return;
    }
    if (this.busy) {
      // сразу: ход может закончиться, пока ждём цепочку
      this.queueHeld = true;
      this.interrupting = true;
    }
    // Pending requests block the turn; decline them so the interrupt lands.
    this.declineAll();
    await this.chain; // ход мог ещё стартовать: id хода известен только после turn/start
    const turnId = this.turnId;
    if (!turnId) {
      this.interrupting = false;
      return; // нечего прерывать (например, идёт /compact): `interrupted` не взводим, он достался бы следующему ходу
    }
    this.interrupted = true;
    await this.server.request('turn/interrupt', { threadId: this.sessionId, turnId }).catch((err) => console.error('interrupt failed', err));
  }

  // ---- запросы разрешений и вопросы пользователю ----

  /** Запрос сервера Codex по этому треду. Маршрутизацию по `threadId` делает владелец app-server. */
  async onServerRequest(method: string, params: any): Promise<unknown> {
    if (params?.threadId !== this.sessionId) {
      // чужой тред: `cancel` прервал бы там ход, поэтому обычный отказ
      console.error(`codex ${this.sessionId.slice(0, 8)}: запрос ${method} не по этому чату — отклонён`);
      return declineFor(method);
    }
    if (this.drafting || this.closed || this.interrupting || !this.busy) {
      // запрос без идущего хода: карточка осталась бы висеть, а хода, который её закроет, нет
      console.error(`codex ${this.sessionId.slice(0, 8)}: запрос ${method} при закрытии, прерывании или вне хода — отклонён`);
      return cancelFor(method);
    }
    const made = this.makeRequest(method, params);
    if (!made) return declineFor(method);
    const id = randomUUID();
    this.lastActivity = Date.now();
    return new Promise((resolve) => {
      const req: PendingRequest = { id, toolUseId: params.itemId, createdAt: Date.now(), subagent: false, canAlwaysAllow: false, ...made.req };
      this.pendingMap.set(id, { req, decline: cancelFor(method), answer: made.answer, resolve });
      this.syncPending();
    });
  }

  private makeRequest(method: string, p: any): { req: Pick<PendingRequest, 'toolName' | 'input'> & Partial<PendingRequest>; answer: (d: PermissionDecision) => unknown } | null {
    const ok = (d: PermissionDecision) => d.decision !== 'deny';
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const net = p.networkApprovalContext;
        return {
          req: {
            toolName: 'Bash',
            input: { command: p.command ?? '', description: p.reason ?? undefined },
            title: p.kind === 'writeStdin' ? 'Отправить ввод в запущенную команду?' : undefined,
            description: p.reason ?? undefined,
            decisionReason: net ? `Сеть: ${net.host} (${net.protocol})` : undefined,
            // «всегда» не для ввода в терминал и не для сетевых одобрений: acceptForSession разрешил бы больше, чем видно в карточке
            canAlwaysAllow: p.kind !== 'writeStdin' && !net,
          },
          answer: (d) => ({ decision: !ok(d) ? 'decline' : d.decision === 'allow_always' && p.kind !== 'writeStdin' && !net ? 'acceptForSession' : 'accept' }),
        };
      }
      case 'item/fileChange/requestApproval': {
        const changes: any[] | undefined = this.fileChanges.get(p.itemId);
        const known = Boolean(changes?.length);
        const all = changes ?? [];
        const { old: oldText, new: newText } = changesOldNew(all);
        const notes = [
          p.reason,
          !known && 'Изменения неизвестны: Codex не прислал список файлов',
          all.some((c) => c.kind?.type === 'delete') && `Удаление файла: ${all.filter((c) => c.kind?.type === 'delete').map((c) => c.path).join(', ')}`,
          ...all.filter((c) => c.kind?.type === 'update' && c.kind.move_path).map((c) => `Перенос: ${c.path} → ${c.kind.move_path}`),
        ].filter(Boolean);
        const always = known && !p.grantRoot; // запись в корень «до конца сессии» не должна ставиться одной кнопкой «всегда»
        return {
          req: {
            toolName: 'Edit',
            title: known ? undefined : 'Изменения неизвестны — разрешить правку?',
            input: {
              file_path: known ? all[0].path : '(изменения неизвестны)',
              old_string: oldText.length > MAX_DIFF ? oldText.slice(0, MAX_DIFF) + '\n…' : oldText,
              new_string: newText.length > MAX_DIFF ? newText.slice(0, MAX_DIFF) + '\n…' : newText,
              // «было»/«стало» по файлам — карточка рисует свой diff под каждым путём; общий old_string/new_string остаётся для остальных клиентов
              files: all.map((c) => {
                const d = changeOldNew(c);
                const cut = (t: string) => (t.length > MAX_DIFF ? t.slice(0, MAX_DIFF) + '\n…' : t);
                return { path: c.path, kind: c.kind?.type, move_path: c.kind?.move_path ?? undefined, old: cut(d.old), new: cut(d.new) };
              }),
              ...(known ? {} : { unknown: true }),
            },
            description: notes.join('\n') || undefined,
            decisionReason: p.grantRoot ? `Запись в ${p.grantRoot} до конца сессии` : undefined,
            canAlwaysAllow: always,
          },
          answer: (d) => ({ decision: !ok(d) ? 'decline' : d.decision === 'allow_always' && always ? 'acceptForSession' : 'accept' }),
        };
      }
      case 'item/permissions/requestApproval': {
        const want = p.permissions ?? {};
        return {
          req: {
            toolName: 'Permissions',
            input: { network: want.network ?? undefined, fileSystem: want.fileSystem ?? undefined, cwd: p.cwd },
            decisionReason: p.reason ?? undefined,
          },
          answer: (d) =>
            ok(d)
              ? { permissions: { ...(want.network ? { network: want.network } : {}), ...(want.fileSystem ? { fileSystem: want.fileSystem } : {}) }, scope: 'turn' }
              : { permissions: {}, scope: 'turn' },
        };
      }
      case 'item/tool/requestUserInput': {
        // карточка отвечает по тексту вопроса, Codex ждёт id: помним соответствие
        const ids = new Map<string, string>();
        const questions = (p.questions ?? []).map((q: any) => {
          let text: string = q.question;
          while (ids.has(text)) text += ' ';
          ids.set(text, q.id);
          return { header: q.header, question: text, options: q.options ?? [], multiSelect: false };
        });
        return {
          req: { toolName: 'AskUserQuestion', input: { questions } },
          answer: (d) => {
            if (!ok(d)) return { answers: {} };
            const answers: Record<string, { answers: string[] }> = {};
            for (const [text, a] of Object.entries(d.answers ?? {})) {
              const id = ids.get(text);
              if (id !== undefined && a !== '') answers[id] = { answers: [a] };
            }
            return { answers };
          },
        };
      }
      case 'mcpServer/elicitation/request': {
        const e = elicitationQuestions(p);
        if (!e) {
          console.error(`codex ${this.sessionId.slice(0, 8)}: запрос данных от MCP-сервера ${p.serverName} (режим ${p.mode}) не поддерживается — отклонён`);
          return null;
        }
        return {
          req: { toolName: 'AskUserQuestion', input: { questions: e.questions } },
          answer: (d) => (ok(d) ? { action: 'accept', content: e.content(d.answers ?? {}), _meta: null } : { action: 'decline', content: null, _meta: null }),
        };
      }
      default:
        throw new Error(`Неизвестный запрос app-server: ${method}`);
    }
  }

  async respond(requestId: string, d: PermissionDecision): Promise<boolean> {
    const p = this.pendingMap.get(requestId);
    if (!p || this.closed) return false;
    this.pendingMap.delete(requestId);
    p.resolve(p.answer ? p.answer(d) : p.decline);
    this.syncPending();
    return true;
  }

  private declineAll() {
    if (!this.pendingMap.size) return;
    for (const p of this.pendingMap.values()) p.resolve(p.decline);
    this.pendingMap.clear();
    this.syncPending();
  }

  private syncPending() {
    this.state.pending = [...this.pendingMap.values()].map((p) => p.req);
    if (this.state.pending.length) this.setStatus('requires_action');
    else if (this.state.status === 'requires_action') this.setStatus('running');
    this.emitState();
  }

  // ---- команды и модели ----

  async supportedCommands() {
    return skillCommands(this.server, this.cwd, await this.threadConfig?.());
  }

  async supportedModels(): Promise<unknown[]> {
    return [];
  }

  async planUsage(): Promise<unknown> {
    return null;
  }

  // ---- жизненный цикл ----

  get busy() {
    return this.state.status === 'running' || this.state.status === 'requires_action' || this.state.status === 'starting';
  }

  get hasBackgroundWork() {
    return this.state.goal?.status === 'active';
  }

  /** Idle chat without active turn, pending approval, compaction, goal, retry, or waiting queue. */
  canReload(): boolean {
    return !this.closed && !this.busy && !this.hasBackgroundWork && !this.hasQueue && !this.state.pending.length && !this.state.compacting && !this.state.capacityRetry;
  }

  snapshot(): RunnerState {
    this.flushStream();
    return this.state;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearCapacityRetry();
    this.unsubscribe();
    this.unsubscribeExit();
    const turnId = this.turnId;
    this.declineAll();
    if (turnId) void this.server.request('turn/interrupt', { threadId: this.sessionId, turnId }).catch(() => {});
    this.cleanupImages();
    this.flushStream();
    this.state.stream = null;
    this.state.pending = [];
    this.setStatus('closed');
    this.emitState();
    this.onExit(this);
  }

  private onServerExit() {
    if (this.closed) return;
    this.closed = true;
    this.clearCapacityRetry();
    this.unsubscribe();
    this.unsubscribeExit();
    for (const p of this.pendingMap.values()) p.resolve(p.decline);
    this.pendingMap.clear();
    this.cleanupImages();
    this.flushStream();
    this.state.stream = null;
    this.state.pending = [];
    this.state.compacting = false;
    this.state.error = 'Процесс Codex завершился';
    this.setStatus('error');
    this.emitState();
    this.onExit(this);
  }

  private setStatus(status: RunnerStatus) {
    const busy = status === 'running' || status === 'requires_action' || status === 'starting';
    if (busy) this.state.busySince ??= Date.now();
    else {
      this.state.busySince = undefined;
      this.state.inflight = [];
    }
    this.state.status = status;
  }

  private emitState() {
    // Flush queued deltas first so the snapshot in `state.stream` never runs ahead of them.
    this.flushStream();
    this.emit(this.sessionId, { type: 'runner', state: this.state });
  }

  // ---- уведомления Codex ----

  private onNotification(method: string, p: any) {
    if (this.closed || p?.threadId !== this.sessionId) return;
    this.lastActivity = Date.now();
    // Turn starts and user echoes only acknowledge a request; they do not mean the model recovered.
    if (p.turnId === this.turnId && this.turnId && !this.interrupting) {
      const block = blockOf(p.item);
      const tool = (block?.type === 'tool_use' || block?.type === 'image') && (p.item?.type !== 'plan' || p.item.text?.trim());
      const output = typeof p.delta === 'string' && p.delta.trim() && [
        'item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta', 'item/plan/delta',
      ].includes(method);
      const finalText = method === 'item/completed' && (
        ((p.item?.type === 'agentMessage' || p.item?.type === 'plan') && p.item.text?.trim())
        || (p.item?.type === 'reasoning' && [...(p.item.summary ?? []), ...(p.item.content ?? [])].some((s) => typeof s === 'string' && s.trim()))
      );
      if (output || finalText || (tool && (method === 'item/started' || method === 'item/completed'))) this.capacityAttempts = 0;
    }
    switch (method) {
      case 'thread/goal/updated':
        if (p.goal?.threadId === this.sessionId) this.applyGoal(p.goal);
        return;
      case 'thread/goal/cleared':
        this.applyGoal(null);
        return;
      case 'turn/started':
        this.beginTurn(p.turn?.id);
        return;
      case 'turn/completed':
        this.endTurn(p.turn);
        return;
      case 'item/started':
        this.onItemStarted(p.item);
        return;
      case 'item/completed':
        this.onItemCompleted(p.item);
        return;
      case 'item/agentMessage/delta':
        this.lastText += p.delta ?? '';
        this.delta(p.itemId, { type: 'text' }, p.delta);
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.delta(p.itemId, { type: 'thinking' }, p.delta);
        return;
      case 'item/commandExecution/outputDelta':
        this.delta(p.itemId, { type: 'tool_use', name: 'Bash' }, p.delta);
        return;
      case 'item/plan/delta':
        this.delta(p.itemId, { type: 'tool_use', name: 'TodoWrite' }, p.delta);
        return;
      case 'item/mcpToolCall/progress': {
        const block = this.state.stream?.blocks.find((b) => b.i === this.blockIndex.get(p.itemId));
        if (block && /image_?gen/i.test(block.name || '') && typeof p.message === 'string') this.delta(p.itemId, { type: block.type, name: block.name }, `${p.message}\n`);
        return;
      }
      case 'thread/compacted':
        this.compactionDone();
        return;
    }
  }

  private beginTurn(id: string | undefined) {
    if (this.closed || !id || this.turnId === id || this.doneTurns.has(id)) return; // уведомление о завершённом ходе может прийти позже ответа
    // Native continuation (for example a Codex goal) can win the race with our pending timer.
    if (this.state.capacityRetry || this.capacityDispatchUuid) this.queueHeld = false;
    this.clearCapacityRetry(false);
    this.turnId = id;
    this.lastText = '';
    this.blockIndex.clear();
    const { model, effort } = this.state.settings;
    this.state.stream = { msgId: id, model, effort, blocks: [] };
    this.queue({ k: 'start', msgId: id, model, effort });
    if (this.state.status !== 'requires_action') this.setStatus('running');
    this.emitState();
  }

  private endTurn(turn: any) {
    const id: string | undefined = turn?.id;
    if (id) {
      if (this.doneTurns.has(id)) return;
      this.doneTurns.add(id);
      if (this.turnId && this.turnId !== id) return; // чужой (старый) ход
    }
    const status: string = turn?.status ?? 'completed';
    const isError = status === 'failed';
    const wasInterrupted = this.interrupted || this.interrupting || status === 'interrupted';
    this.state.lastResult = {
      subtype: status,
      turnId: id,
      isError,
      capacityError: isError && isCapacityError(turn?.error) || undefined,
      costUsd: 0,
      durationMs: turn?.durationMs || 0,
      turns: 1,
      errors: turn?.error?.message ? [turn.error.message] : undefined,
      interrupted: wasInterrupted,
    };
    this.interrupted = false;
    if (isError) this.queueHeld = true;
    this.turnId = null;
    this.interrupting = false;
    this.state.compacting = false;
    this.fileChanges.clear();
    this.cleanupImages();
    this.declineAll();
    this.flushStream();
    this.state.stream = null;
    this.setStatus('idle');
    const recovering = isError && !wasInterrupted && isCapacityError(turn?.error) && this.scheduleCapacityRetry();
    if (!isError) this.capacityAttempts = 0;
    this.emitState();
    if (recovering) return;
    this.emit(this.sessionId, { type: 'turn_end', result: this.state.lastResult, text: isError ? undefined : this.lastText || undefined });
    this.drainQueue();
  }

  private clearCapacityRetry(reset = true) {
    if (this.capacityTimer) clearTimeout(this.capacityTimer);
    this.capacityTimer = null;
    this.state.capacityRetry = undefined;
    this.capacityRevision++;
    if (this.capacityDispatchUuid) this.state.inflight = this.state.inflight.filter((m) => m.uuid !== this.capacityDispatchUuid);
    this.capacityDispatchUuid = null;
    if (reset) this.capacityAttempts = 0;
  }

  private scheduleCapacityRetry(): boolean {
    const seconds = CAPACITY_DELAYS[this.capacityAttempts];
    if (seconds === undefined) return false;
    this.state.capacityRetry = { attempt: ++this.capacityAttempts, retryAt: Date.now() + seconds * 1000 };
    this.setStatus('running');
    const revision = this.capacityRevision;
    this.capacityTimer = setTimeout(() => {
      this.capacityTimer = null;
      this.state.capacityRetry = undefined;
      if (!this.closed && this.capacityRevision === revision) this.sendMessage(CAPACITY_CONTINUE, randomUUID(), revision);
    }, seconds * 1000);
    this.capacityTimer.unref();
    return true;
  }

  private compactionDone() {
    if (!this.state.compacting) return;
    this.state.compacting = false;
    // Сжатие может идти и без хода: тогда закончилось оно, а не ход.
    if (!this.turnId && this.state.status === 'running') this.setStatus('idle');
    this.emitState();
    this.drainQueue();
  }

  /** item.id сообщений пользователя -> наш uuid (для истории и снятия `inflight`); хвост ограничен */
  private userUuids = new Map<string, string>();

  /**
   * Какое наше сообщение стало этим элементом `userMessage`: по `clientId`, если он наш, а если Codex вернул null
   * (или ничего) — самое раннее ожидающее с тем же текстом. Чужой строковый `clientId` по тексту не ищется.
   * Запоминает соответствие, повторный вызов (в любом порядке с историей) даёт тот же ответ.
   */
  claimUser(item: any): string | undefined {
    if (typeof item?.id !== 'string') return undefined;
    const known = this.userUuids.get(item.id);
    if (known) return known;
    let k = typeof item.clientId === 'string' ? this.state.inflight.findIndex((x) => x.uuid === item.clientId) : -1;
    if (k < 0 && typeof item.clientId !== 'string') {
      const text = (Array.isArray(item.content) ? item.content : []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n');
      k = this.state.inflight.findIndex((x) => x.text === text);
    }
    if (k < 0) return undefined;
    const uuid = this.state.inflight[k].uuid;
    this.userUuids.set(item.id, uuid);
    if (this.userUuids.size > 200) this.userUuids.delete(this.userUuids.keys().next().value!);
    return uuid;
  }

  /** Наш uuid для элемента `userMessage` с этим id, если он уже опознан. */
  userUuidOf(itemId: string): string | undefined {
    return this.userUuids.get(itemId);
  }

  private onItemStarted(item: any) {
    if (item?.type === 'userMessage') {
      const uuid = this.claimUser(item);
      const next = uuid ? this.state.inflight.filter((x) => x.uuid !== uuid) : this.state.inflight;
      if (next.length !== this.state.inflight.length) {
        this.state.inflight = next;
        this.emitState();
      }
      return;
    }
    if (item?.type === 'agentMessage') this.lastText = '';
    if (item?.type === 'fileChange' && Array.isArray(item.changes)) this.fileChanges.set(item.id, item.changes);
    const b = blockOf(item);
    if (b) this.ensureBlock(item.id, b, toolInputOf(item, b.name));
  }

  private onItemCompleted(item: any) {
    if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text) this.lastText = item.text;
    if (item?.type === 'contextCompaction') this.compactionDone();
    const i = this.blockIndex.get(item?.id);
    if (i !== undefined) this.queue({ k: 'stop', msgId: item.id });
  }

  // ---- streaming: coalesce deltas and flush ~25 times a second ----

  private ensureBlock(itemId: string, b: { type: string; name?: string }, input?: unknown): number {
    let i = this.blockIndex.get(itemId);
    if (i !== undefined) return i;
    i = this.blockIndex.size;
    this.blockIndex.set(itemId, i);
    this.state.stream ??= { msgId: this.turnId ?? itemId, blocks: [] };
    this.state.stream.blocks.push({ i, itemId, type: b.type, name: b.name, text: '', ...(input !== undefined ? { input } : {}) });
    this.queue({ k: 'block', i, itemId, type: b.type, name: b.name, ...(input !== undefined ? { input } : {}) });
    return i;
  }

  private delta(itemId: string, b: { type: string; name?: string }, t: unknown) {
    if (typeof t !== 'string' || !t || typeof itemId !== 'string') return;
    const i = this.ensureBlock(itemId, b);
    const blk = this.state.stream?.blocks.find((x) => x.i === i);
    if (blk) {
      blk.text += t;
      if (blk.type === 'tool_use' && blk.text.length > MAX_LIVE_TOOL_OUTPUT) {
        blk.text = blk.text.slice(-MAX_LIVE_TOOL_OUTPUT);
      }
      if (blk.type === 'tool_use' && blk.name === 'TodoWrite') {
        const input = { todos: liveTodosOf(blk.text) };
        blk.input = input;
        this.queue({ k: 'patch', i, input });
      }
    }
    const last = this.streamQueue[this.streamQueue.length - 1];
    if (last && last.k === 'd' && last.i === i) last.t = (last.t as string) + t;
    else this.queue({ k: 'd', i, t });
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
