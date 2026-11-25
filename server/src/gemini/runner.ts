import { randomUUID } from 'node:crypto';
import type { ContentBlock, NewSessionResponse, PermissionOption, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption, SessionNotification, ToolCallUpdate } from '@agentclientprotocol/sdk';
import { splitChatFiles } from '../chat-attachments.ts';
import type { ChatRunner, UserContent } from '../engine.ts';
import type { InflightMessage, PendingRequest, PermissionDecision, RunnerOptions, RunnerState } from '../runner.ts';
import type { PermissionMode } from '../state.ts';
import { geminiHistory } from './history.ts';
import { acpTimeout, connectGemini, geminiError } from './transport.ts';

export const GEMINI_MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const satisfies readonly PermissionMode[];
const acpMode = (mode: PermissionMode) => mode === 'acceptEdits' ? 'accept-edits' : mode;

export function geminiModels(options: SessionConfigOption[]) {
  const model = options.find((option) => option.category === 'model' && option.type === 'select');
  if (!model || model.type !== 'select') return [];
  const effort = options.find((option) => option.category === 'thought_level' && option.type === 'select');
  const values = effort?.type === 'select' ? effort.options.flatMap((option) => 'options' in option ? option.options : [option]).map((option) => option.value) : [];
  return model.options.flatMap((option) => 'options' in option ? option.options : [option]).map((option) => ({
    value: option.value, displayName: option.name, description: option.description ?? '',
    isDefault: model.currentValue === option.value, supportsEffort: values.length > 0, supportedEffortLevels: values,
  }));
}

type Message = { content: UserContent; info: InflightMessage };
type Permission = { request: PendingRequest; options: PermissionOption[]; resolve: (outcome: RequestPermissionResponse) => void };
const cancelled: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

function toContent(content: UserContent): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map((entry) => entry.type === 'text' ? entry : { type: 'image', mimeType: entry.source.media_type, data: entry.source.data });
}

function toolName(tool: ToolCallUpdate) {
  return tool.kind === 'execute' ? 'Bash' : tool.title || tool.kind || 'Инструмент Gemini';
}

export class GeminiRunner implements ChatRunner {
  readonly engine = 'gemini';
  readonly sessionId: string;
  readonly cwd: string;
  readonly hasBackgroundWork = false;
  state: RunnerState;
  lastActivity = Date.now();
  private connection?: ReturnType<typeof connectGemini>;
  private opening?: Promise<string>;
  private nativeId?: string;
  private configOptions: SessionConfigOption[] = [];
  private waiting: Message[] = [];
  private pending = new Map<string, Permission>();
  private interrupted = false;
  private turnId?: string;
  private tools = new Map<string, ToolCallUpdate>();
  private commands: { name: string; description: string }[] = [];
  private streamTimer?: NodeJS.Timeout;
  private readonly opts: RunnerOptions;

  constructor(opts: RunnerOptions) {
    this.opts = opts;
    this.sessionId = opts.sessionId;
    this.cwd = opts.cwd;
    this.state = {
      sessionId: this.sessionId, cwd: this.cwd, status: 'idle', stream: null, settings: { ...opts.settings, engine: this.engine },
      pending: [], inflight: [], queued: [], compacting: false,
      context: geminiHistory.find(this.sessionId)?.context,
    };
  }

  get busy() { return Boolean(this.turnId); }
  get hasQueue() { return this.waiting.length > 0; }
  snapshot() { return this.state; }

  open() {
    if (this.state.status === 'closed') return Promise.reject(new Error('Чат Gemini закрыт'));
    if (this.opening) return this.opening;
    const connection = this.connection = connectGemini(this.opts.config.geminiPath, this.cwd, {
      update: (notification) => this.update(notification),
      permission: (request) => this.permission(request),
    });
    const onClose = () => {
      if (this.connection !== connection) return;
      this.connection = undefined;
      this.opening = undefined;
      this.clearPermissions();
    };
    void connection.closed.then(onClose);
    this.opening = (async () => {
      try {
        const init = await connection.initialize();
        if (init.protocolVersion !== 1) throw new Error('Несовместимая версия ACP');
        const existing = geminiHistory.find(this.sessionId)?.nativeId;
        const options = { cwd: this.cwd, mcpServers: [] };
        const timeout = acpTimeout(15_000);
        if (existing) {
          this.nativeId = existing;
          const loaded = init.agentCapabilities?.sessionCapabilities?.resume
            ? await connection.agent.request('session/resume', { ...options, sessionId: existing }, timeout)
            : await connection.agent.request('session/load', { ...options, sessionId: existing }, timeout);
          this.configOptions = loaded.configOptions ?? [];
        } else {
          const created = await connection.agent.request<NewSessionResponse>('session/new', options, timeout);
          this.nativeId = created.sessionId;
          this.configOptions = created.configOptions ?? [];
          geminiHistory.bind(this.sessionId, created.sessionId);
        }
        const { permissionMode, model, effort } = this.state.settings;
        if (model) await this.selectOption('model', model);
        if (effort) await this.selectOption('thought_level', effort);
        await this.selectMode(permissionMode ?? 'default');
        return this.nativeId!;
      } catch (error) {
        onClose();
        connection.close();
        throw error;
      }
    })();
    return this.opening;
  }

  private message(content: UserContent, uuid: string = randomUUID()): Message {
    const parts = toContent(content);
    const { text, files } = splitChatFiles(parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n'));
    return { content, info: { uuid, text, files, images: parts.filter((part) => part.type === 'image').length, at: Date.now() } };
  }

  send(content: UserContent, uuid?: string): void {
    if (this.busy) return this.enqueue(content, uuid);
    const message = this.message(content, uuid);
    void this.run(message);
  }

  enqueue(content: UserContent, uuid?: string): void {
    if (!this.busy) return this.send(content, uuid);
    this.waiting.push(this.message(content, uuid));
    this.emit();
  }

  sendQueued(id: string) {
    const index = this.waiting.findIndex(({ info }) => info.uuid === id);
    if (index < 0) return false;
    const [message] = this.waiting.splice(index, 1);
    if (this.busy) this.waiting.unshift(message);
    else void this.run(message);
    this.emit();
    return true;
  }

  cancelQueued(id: string) {
    const index = this.waiting.findIndex(({ info }) => info.uuid === id);
    if (index < 0) return false;
    this.waiting.splice(index, 1);
    this.emit();
    return true;
  }

  private async run(message: Message) {
    if (this.state.status === 'closed') return;
    const turnId = randomUUID();
    const start = Date.now();
    this.turnId = turnId;
    this.interrupted = false;
    this.tools.clear();
    this.state.inflight = [message.info];
    this.state.stream = { msgId: turnId, blocks: [] };
    this.state.status = 'running';
    this.state.busySince = start;
    delete this.state.error;
    this.emit();
    let error: string | undefined;
    let stop = 'end_turn';
    try {
      const sessionId = await this.open();
      if (this.interrupted) return;
      geminiHistory.append(this.sessionId, {
        type: 'user', uuid: message.info.uuid, cwd: this.cwd,
        message: { role: 'user', content: message.content },
      }, message.info.text);
      const reply = await this.connection!.agent.request<PromptResponse>('session/prompt', { sessionId, prompt: toContent(message.content) });
      stop = reply.stopReason;
    } catch (cause) {
      if (!this.interrupted) error = geminiError(cause);
    } finally {
      if (this.turnId === turnId) this.finish(turnId, start, stop, error);
    }
  }

  private finish(turnId: string, start: number, stop: string, error?: string) {
    const blocks = this.state.stream?.blocks ?? [];
    const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const content: Record<string, unknown>[] = blocks.map((block) => block.type === 'thinking' ? { type: 'thinking', thinking: block.text } : { type: 'text', text: block.text });
    for (const tool of this.tools.values()) content.push({ type: 'tool_use', id: tool.toolCallId, name: toolName(tool), input: tool.rawInput ?? { description: tool.title } });
    try {
      if (content.length) geminiHistory.append(this.sessionId, { type: 'assistant', uuid: turnId, message: { id: turnId, role: 'assistant', model: this.state.model || 'gemini', content } });
      const results = [...this.tools.values()].filter((tool) => tool.status === 'completed' || tool.status === 'failed').map((tool) => ({
        type: 'tool_result', tool_use_id: tool.toolCallId, is_error: tool.status === 'failed',
        content: (typeof tool.rawOutput === 'string' ? tool.rawOutput : JSON.stringify(tool.rawOutput ?? tool.content ?? '')).slice(0, 200_000),
      }));
      if (results.length) geminiHistory.append(this.sessionId, { type: 'user', uuid: randomUUID(), message: { role: 'user', content: results } });
      if (error) geminiHistory.append(this.sessionId, { type: 'system', uuid: randomUUID(), subtype: 'api_error', level: 'error', content: error });
    } catch { error = 'Не удалось сохранить историю Gemini.'; }
    clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    this.clearPermissions();
    this.turnId = undefined;
    this.state.stream = null;
    this.state.inflight = [];
    this.state.status = 'idle';
    delete this.state.busySince;
    this.state.error = error;
    const interrupted = this.interrupted || stop === 'cancelled';
    this.state.lastResult = { turnId, subtype: stop, isError: Boolean(error), interrupted, costUsd: 0, durationMs: Date.now() - start, turns: 1, errors: error ? [error] : undefined };
    this.emit();
    this.opts.emit(this.sessionId, { type: 'turn_end', result: this.state.lastResult, text });
    if (!error && !interrupted && this.waiting.length) void this.run(this.waiting.shift()!);
  }

  private update({ sessionId, update }: SessionNotification) {
    if (this.nativeId && this.nativeId !== sessionId) return;
    if (update.sessionUpdate === 'available_commands_update') {
      this.commands = update.availableCommands.map(({ name, description }) => ({ name, description }));
    } else if (update.sessionUpdate === 'config_option_update') {
      this.configOptions = update.configOptions;
    } else if (update.sessionUpdate === 'usage_update') {
      const { used, size } = update;
      if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) return;
      if (this.state.context?.used === used && this.state.context.size === size) return;
      this.state.context = { used, size };
      geminiHistory.setContext(this.sessionId, this.state.context);
      this.emit();
    } else if (this.turnId && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      this.tools.set(update.toolCallId, { ...this.tools.get(update.toolCallId), ...update });
    } else if (this.state.stream && (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') && update.content.type === 'text') {
      const type = update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text';
      const blocks = this.state.stream.blocks;
      const last = blocks.at(-1);
      if (last?.type === type) last.text += update.content.text;
      else blocks.push({ i: blocks.length, type, text: update.content.text });
      this.streamTimer ??= setTimeout(() => { this.streamTimer = undefined; this.emit(); }, 40);
    }
  }

  private permission({ sessionId, toolCall, options }: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    if (sessionId !== this.nativeId || !this.turnId || this.interrupted) return Promise.resolve(cancelled);
    const request: PendingRequest = {
      id: randomUUID(), toolUseId: toolCall.toolCallId, toolName: toolName(toolCall), title: toolCall.title ?? undefined,
      input: toolCall.rawInput ?? { description: toolCall.title }, canAlwaysAllow: options.some((option) => option.kind === 'allow_always'),
      createdAt: Date.now(), subagent: false,
    };
    return new Promise((resolve) => {
      this.pending.set(request.id, { request, options, resolve });
      this.emit();
    });
  }

  async respond(id: string, decision: PermissionDecision) {
    const pending = this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    const kinds = decision.decision === 'allow' ? ['allow_once'] : decision.decision === 'allow_always' ? ['allow_always', 'allow_once'] : ['reject_once', 'reject_always'];
    const option = kinds.map((kind) => pending.options.find((option) => option.kind === kind)).find(Boolean);
    pending.resolve(option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled);
    this.emit();
    return true;
  }

  private clearPermissions() {
    for (const permission of this.pending.values()) permission.resolve(cancelled);
    this.pending.clear();
  }

  async interrupt() {
    if (!this.busy) return;
    this.interrupted = true;
    this.clearPermissions();
    if (this.connection && this.nativeId) await this.connection.agent.notify('session/cancel', { sessionId: this.nativeId }).catch(() => {});
    this.emit();
  }

  private async selectOption(category: string, value: string) {
    const option = this.configOptions.find((option) => option.category === category && option.type === 'select');
    if (!option || option.type !== 'select' || option.currentValue === value) return;
    const result = await this.connection!.agent.request('session/set_config_option', { sessionId: this.nativeId!, configId: option.id, value }, acpTimeout(8000));
    this.configOptions = result.configOptions;
  }

  private async selectMode(mode: PermissionMode) {
    if (!GEMINI_MODES.some((allowed) => allowed === mode)) throw new Error('Режим подтверждения недоступен в Gemini');
    const current = this.configOptions.find((option) => option.category === 'mode');
    if (current?.type === 'select' && current.currentValue === acpMode(mode)) return;
    await this.connection!.agent.request('session/set_mode', { sessionId: this.nativeId!, modeId: acpMode(mode) }, acpTimeout(8000));
  }

  async setModel(model: string) { await this.open(); await this.selectOption('model', model); this.state.model = model; this.state.settings.model = model; this.emit(); }
  async setEffort(effort: string) { await this.open(); await this.selectOption('thought_level', effort); this.state.settings.effort = effort; this.emit(); }
  async setPermissionMode(mode: PermissionMode) { await this.open(); await this.selectMode(mode); this.state.settings.permissionMode = mode; this.emit(); }
  async setFast(on: boolean) { if (on) throw new Error('Быстрый режим недоступен в Gemini'); }
  async supportedCommands() { await this.open(); return this.commands; }
  async supportedModels() { await this.open(); return geminiModels(this.configOptions); }
  async planUsage() { return null; }

  close() {
    if (this.state.status === 'closed') return;
    this.interrupted = true;
    this.turnId = undefined;
    this.clearPermissions();
    clearTimeout(this.streamTimer);
    this.connection?.close();
    this.state.status = 'closed';
    this.emit();
    this.opts.onExit(this);
  }

  private emit() {
    this.lastActivity = Date.now();
    this.state.pending = [...this.pending.values()].map(({ request }) => request);
    this.state.queued = this.waiting.map(({ info }) => info);
    if (this.busy) this.state.status = this.state.pending.length ? 'requires_action' : 'running';
    this.opts.emit(this.sessionId, { type: 'runner', state: this.state });
  }
}
