import { randomUUID } from 'node:crypto';
import type { ContentBlock, LoadSessionResponse, NewSessionRequest, NewSessionResponse, PermissionOption, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption, SessionNotification, ToolCall, ToolCallUpdate } from '@agentclientprotocol/sdk';
import { splitChatFiles } from '../chat-attachments.ts';
import { computerInstructions, geminiComputerServers } from '../computer/config.ts';
import type { ChatRunner, UserContent } from '../engine.ts';
import type { InflightMessage, PendingRequest, PermissionDecision, RunnerOptions, RunnerState, StreamBlock } from '../runner.ts';
import type { PermissionMode } from '../state.ts';
import { geminiHistory } from './history.ts';
import { extractGeminiToolOutput, mergeToolCall, normalizeGeminiTool, type GeminiTool } from './tools.ts';
import { acpTimeout, connectGemini, geminiError } from './transport.ts';

export const GEMINI_MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const satisfies readonly PermissionMode[];
const acpMode = (mode: PermissionMode) => mode === 'acceptEdits' ? 'accept-edits' : mode;
const MAX_LIVE_TOOL_OUTPUT = 64_000;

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

function capTail(text: string): string {
  return text.length > MAX_LIVE_TOOL_OUTPUT ? text.slice(-MAX_LIVE_TOOL_OUTPUT) : text;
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
  private computerSystemPrompt = false;
  private waiting: Message[] = [];
  private steerQueue: Message[] = [];
  private pending = new Map<string, Permission>();
  private interrupted = false;
  private cancelSent = false;
  private promptActive = false;
  private turnId?: string;
  private tools = new Map<string, GeminiTool>();
  private toolBlocks = new Map<string, number>();
  private toolOutputs = new Map<string, string>();
  private persistedBlocks = new Set<number>();
  private historyError = false;
  private commands: { name: string; description: string }[] = [];
  private streamQueue: Record<string, unknown>[] = [];
  private flushTimer?: NodeJS.Timeout;
  private readonly opts: RunnerOptions;

  constructor(opts: RunnerOptions) {
    this.opts = opts;
    this.sessionId = opts.sessionId;
    this.cwd = opts.cwd;
    this.state = {
      sessionId: this.sessionId, cwd: this.cwd, status: 'idle', stream: null, settings: { ...opts.settings, engine: this.engine },
      model: opts.settings.model,
      pending: [], inflight: [], queued: [], compacting: false,
      context: geminiHistory.find(this.sessionId)?.context,
    };
  }

  get busy() { return Boolean(this.turnId); }
  get hasQueue() { return this.waiting.length > 0 || this.steerQueue.length > 0; }
  snapshot() {
    this.flushStream();
    return this.state;
  }

  private syncConfigState() {
    const model = this.configOptions.find((option) => option.category === 'model' && option.type === 'select');
    if (model?.type === 'select' && model.currentValue) this.state.model = model.currentValue;
    const effort = this.configOptions.find((option) => option.category === 'thought_level' && option.type === 'select');
    if (effort?.type === 'select' && effort.currentValue && !this.state.settings.effort) {
      this.state.settings.effort = effort.currentValue;
    }
  }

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
        const options: NewSessionRequest = { cwd: this.cwd, mcpServers: geminiComputerServers(this.state.settings.computerBinding) };
        this.computerSystemPrompt = Boolean(this.state.settings.computerBinding && init.agentCapabilities?.sessionCapabilities?.systemPrompt);
        if (this.computerSystemPrompt) options.systemPrompt = { mode: 'append', content: [{ type: 'text', text: computerInstructions(this.state.settings.computerWorkspace) }] };
        const timeout = acpTimeout(15_000);
        if (existing) {
          this.nativeId = existing;
          const loaded = init.agentCapabilities?.sessionCapabilities?.resume
            ? await connection.agent.request<{ configOptions?: SessionConfigOption[] }>('session/resume', { ...options, sessionId: existing }, timeout)
            : await connection.agent.request<LoadSessionResponse>('session/load', { ...options, sessionId: existing }, timeout);
          this.configOptions = loaded.configOptions ?? [];
        } else {
          const created = await connection.agent.request<NewSessionResponse>('session/new', options, timeout);
          this.nativeId = created.sessionId;
          this.configOptions = created.configOptions ?? [];
          geminiHistory.bind(this.sessionId, created.sessionId);
        }
        this.syncConfigState();
        const { permissionMode, model, effort } = this.state.settings;
        if (model) await this.selectOption('model', model);
        if (effort) await this.selectOption('thought_level', effort);
        await this.selectMode(permissionMode ?? 'default');
        this.syncConfigState();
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
    if (this.state.status === 'closed') return;
    const message = this.message(content, uuid);
    if (this.busy) {
      this.steer(message);
      return;
    }
    void this.run(message);
  }

  enqueue(content: UserContent, uuid?: string): void {
    if (this.state.status === 'closed') return;
    if (!this.busy) return this.send(content, uuid);
    this.waiting.push(this.message(content, uuid));
    this.emit();
  }

  sendQueued(id: string) {
    if (this.state.status === 'closed') return false;
    const index = this.waiting.findIndex(({ info }) => info.uuid === id);
    if (index < 0) return false;
    const [message] = this.waiting.splice(index, 1);
    if (this.busy) this.steer(message);
    else void this.run(message);
    return true;
  }

  /** ACP v1 has no native mid-turn steer RPC: cancel the active turn and launch this message immediately after. */
  private steer(message: Message) {
    this.steerQueue.push(message);
    // While opening ACP there is no prompt to cancel. Include the correction
    // with the initial prompt so the original request is never discarded.
    if (this.promptActive) {
      this.interrupted = true;
      this.clearPermissions();
    }
    if (!this.state.inflight.some((item) => item.uuid === message.info.uuid)) {
      this.state.inflight = [...this.state.inflight, message.info];
    }
    this.emit();
    if (this.promptActive && !this.cancelSent && this.connection && this.nativeId) {
      this.cancelSent = true;
      void this.connection.agent.notify('session/cancel', { sessionId: this.nativeId }).catch(() => {});
    }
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
    this.cancelSent = false;
    this.tools.clear();
    this.toolBlocks.clear();
    this.toolOutputs.clear();
    this.persistedBlocks.clear();
    this.historyError = false;
    this.state.inflight = [message.info, ...this.steerQueue.map(m => m.info)];
    this.state.stream = { msgId: turnId, model: this.state.model ?? this.state.settings.model, effort: this.state.settings.effort, blocks: [] };
    this.state.status = 'running';
    this.state.busySince = start;
    delete this.state.error;
    this.emit();
    let error: string | undefined;
    let stop = 'end_turn';
    try {
      const sessionId = await this.open();
      if (this.interrupted) return;
      if (this.state.stream && this.state.stream.msgId === turnId) {
        const model = this.state.model ?? this.state.settings.model;
        const effort = this.state.settings.effort;
        if (this.state.stream.model !== model || this.state.stream.effort !== effort) {
          this.state.stream.model = model;
          this.state.stream.effort = effort;
          this.emit();
        }
      }
      const prompt: ContentBlock[] = [];
      for (const part of [message, ...this.steerQueue.splice(0)]) {
        geminiHistory.append(this.sessionId, {
          type: 'user', uuid: part.info.uuid, cwd: this.cwd,
          message: { role: 'user', content: part.content },
        }, part.info.text);
        if (prompt.length) prompt.push({ type: 'text', text: '\n\n' });
        prompt.push(...toContent(part.content));
      }
      this.promptActive = true;
      if (this.state.settings.computerBinding && !this.computerSystemPrompt) prompt.unshift({ type: 'text', text: '[AI-web computer context]\n' + computerInstructions(this.state.settings.computerWorkspace) + '\n[/AI-web computer context]' });
      const reply = await this.connection!.agent.request<PromptResponse>('session/prompt', { sessionId, prompt });
      stop = reply.stopReason;
    } catch (cause) {
      if (!this.interrupted) error = geminiError(cause);
    } finally {
      if (this.turnId === turnId) this.finish(turnId, start, stop, error);
    }
  }

  private persistBlock(index: number, finishing = false) {
    if (this.persistedBlocks.has(index) || !this.turnId || !this.state.stream) return;
    const block = this.state.stream.blocks[index];
    if (!block) return;
    const model = this.state.model || this.state.settings.model || 'gemini';
    const effort = this.state.settings.effort;
    const uuid = block.itemId || `${this.turnId}:b${block.i}`;
    const baseEntry = {
      type: 'assistant',
      uuid,
      itemId: block.itemId,
      apiBlockIndex: block.i,
      ...(effort ? { effort } : {}),
    };
    try {
      if (block.type === 'thinking') {
        this.persistedBlocks.add(index);
        if (!block.text.trim()) return;
        geminiHistory.append(this.sessionId, {
          ...baseEntry,
          message: { id: this.turnId, role: 'assistant', model, content: [{ type: 'thinking', thinking: block.text }] },
        });
        return;
      }
      if (block.type === 'text') {
        this.persistedBlocks.add(index);
        if (!block.text) return;
        geminiHistory.append(this.sessionId, {
          ...baseEntry,
          message: { id: this.turnId, role: 'assistant', model, content: [{ type: 'text', text: block.text }] },
        });
        return;
      }
      if (block.type === 'tool_use') {
        const tool = block.itemId ? this.tools.get(block.itemId) : undefined;
        if (!tool) {
          if (!finishing) return;
          this.persistedBlocks.add(index);
          geminiHistory.append(this.sessionId, {
            ...baseEntry,
            message: { id: this.turnId, role: 'assistant', model, content: [{ type: 'tool_use', id: uuid, name: block.name || 'TodoWrite', input: block.input ?? {} }] },
          });
          geminiHistory.append(this.sessionId, {
            type: 'user',
            uuid: randomUUID(),
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: uuid, is_error: false, content: '' }] },
          });
          return;
        }
        this.persistedBlocks.add(index);
        const { name, input } = normalizeGeminiTool(tool);
        geminiHistory.append(this.sessionId, {
          ...baseEntry,
          message: { id: this.turnId, role: 'assistant', model, content: [{ type: 'tool_use', id: tool.toolCallId, name, input }] },
        });
        const output = extractGeminiToolOutput(tool);
        const done = tool.status === 'completed' || tool.status === 'failed';
        if (done || output) {
          geminiHistory.append(this.sessionId, {
            type: 'user',
            uuid: randomUUID(),
            message: {
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: tool.toolCallId,
                is_error: tool.status === 'failed' || (!done && finishing),
                content: output.slice(0, 200_000),
              }],
            },
          });
        }
      }
    } catch {
      this.historyError = true;
    }
  }

  private flushOpenTextBlock() {
    const blocks = this.state.stream?.blocks;
    if (!blocks?.length) return;
    const last = blocks.at(-1)!;
    if ((last.type === 'thinking' || last.type === 'text') && !this.persistedBlocks.has(last.i)) {
      this.persistBlock(last.i);
    }
  }

  private finish(turnId: string, start: number, stop: string, error?: string) {
    const blocks = this.state.stream?.blocks ?? [];
    const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    for (let i = 0; i < blocks.length; i++) this.persistBlock(i, true);
    try {
      if (error) geminiHistory.append(this.sessionId, { type: 'system', uuid: randomUUID(), subtype: 'api_error', level: 'error', content: error });
    } catch {
      this.historyError = true;
    }
    if (this.historyError && !error) error = 'Не удалось сохранить историю Gemini.';
    this.flushStream();
    this.clearPermissions();
    this.turnId = undefined;
    this.cancelSent = false;
    this.state.stream = null;
    this.promptActive = false;
    const nextSteer = !error ? this.steerQueue.shift() : undefined;
    if (error && this.steerQueue.length) {
      this.waiting.unshift(...this.steerQueue.splice(0));
    }
    this.state.inflight = nextSteer ? [nextSteer.info] : [];
    this.state.status = 'idle';
    delete this.state.busySince;
    this.state.error = error;
    const interrupted = this.interrupted || stop === 'cancelled';
    this.state.lastResult = { turnId, subtype: stop, isError: Boolean(error), interrupted, costUsd: 0, durationMs: Date.now() - start, turns: 1, errors: error ? [error] : undefined };
    this.emit();
    this.opts.emit(this.sessionId, { type: 'turn_end', result: this.state.lastResult, text });
    if (nextSteer) void this.run(nextSteer);
    else if (!error && !interrupted && this.waiting.length) void this.run(this.waiting.shift()!);
  }

  private upsertToolCall(update: ToolCall | ToolCallUpdate) {
    if (!this.turnId || !this.state.stream) return;
    this.flushOpenTextBlock();
    const merged = mergeToolCall(this.tools.get(update.toolCallId), update);
    this.tools.set(update.toolCallId, merged);
    const { name, input } = normalizeGeminiTool(merged);
    const output = extractGeminiToolOutput(merged);
    const status = merged.status ?? 'in_progress';
    const blocks = this.state.stream.blocks;
    let index = this.toolBlocks.get(merged.toolCallId);
    if (index === undefined) {
      index = blocks.length;
      this.toolBlocks.set(merged.toolCallId, index);
      const initialText = capTail(output);
      const block: StreamBlock = {
        i: index,
        itemId: merged.toolCallId,
        type: 'tool_use',
        name,
        input,
        status,
        text: initialText,
      };
      blocks.push(block);
      this.queue({ k: 'block', i: index, itemId: merged.toolCallId, type: 'tool_use', name, input, status });
      if (initialText) this.queueDelta(index, initialText);
      this.toolOutputs.set(merged.toolCallId, output);
    } else {
      const blk = blocks[index];
      const patch: Record<string, unknown> = {};
      if (blk.name !== name) { blk.name = name; patch.name = name; }
      if (blk.status !== status) { blk.status = status; patch.status = status; }
      if (JSON.stringify(blk.input) !== JSON.stringify(input)) { blk.input = input; patch.input = input; }
      if (Object.keys(patch).length) this.queuePatch(index, patch);
      const prevOutput = this.toolOutputs.get(merged.toolCallId) ?? '';
      if (output !== prevOutput) {
        this.toolOutputs.set(merged.toolCallId, output);
        if (output.startsWith(prevOutput)) {
          const delta = output.slice(prevOutput.length);
          blk.text = capTail(blk.text + delta);
          this.queueDelta(index, delta);
        } else {
          const nextText = capTail(output);
          blk.text = nextText;
          this.queuePatch(index, { text: nextText });
        }
      }
    }
    if (status === 'completed' || status === 'failed') {
      this.persistBlock(index);
    }
  }

  private upsertPlan(entries: { content: string; status: string }[]) {
    if (!this.turnId || !this.state.stream || !entries.length) return;
    this.flushOpenTextBlock();
    const planId = `${this.turnId}:plan`;
    const input = { todos: entries.map((entry) => ({ content: entry.content, status: entry.status })) };
    const blocks = this.state.stream.blocks;
    let index = this.toolBlocks.get(planId);
    if (index === undefined) {
      index = blocks.length;
      this.toolBlocks.set(planId, index);
      blocks.push({ i: index, itemId: planId, type: 'tool_use', name: 'TodoWrite', input, status: 'in_progress', text: '' });
      this.queue({ k: 'block', i: index, itemId: planId, type: 'tool_use', name: 'TodoWrite', input, status: 'in_progress' });
    } else {
      const blk = blocks[index];
      blk.input = input;
      this.queuePatch(index, { input });
    }
  }

  private update({ sessionId, update }: SessionNotification) {
    if (this.nativeId && this.nativeId !== sessionId) return;
    this.lastActivity = Date.now();
    if (update.sessionUpdate === 'available_commands_update') {
      this.commands = update.availableCommands.map(({ name, description }) => ({ name, description }));
    } else if (update.sessionUpdate === 'config_option_update') {
      this.configOptions = update.configOptions;
      this.syncConfigState();
    } else if (update.sessionUpdate === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim().replace(/\s+/g, ' ') : '';
      if (title && title.length <= 90 && geminiHistory.renameIfUnnamed(this.sessionId, title, 'ai')) {
        this.opts.emit(this.sessionId, { type: 'title_updated', title });
      }
    } else if (update.sessionUpdate === 'usage_update') {
      const { used, size } = update;
      if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) return;
      if (this.state.context?.used === used && this.state.context.size === size) return;
      this.state.context = { used, size };
      geminiHistory.setContext(this.sessionId, this.state.context);
      this.emit();
    } else if (this.turnId && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      if (this.opts.draft) return this.opts.draft.finish();
      this.upsertToolCall(update);
    } else if (this.turnId && update.sessionUpdate === 'plan') {
      this.upsertPlan(update.entries);
    } else if (this.turnId && this.state.stream && (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') && update.content.type === 'text' && update.content.text) {
      const type = update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text';
      const blocks = this.state.stream.blocks;
      const last = blocks.at(-1);
      if (last && last.type === type && !this.persistedBlocks.has(last.i)) {
        last.text += update.content.text;
        this.queueDelta(last.i, update.content.text);
      } else {
        this.flushOpenTextBlock();
        const i = blocks.length;
        const itemId = `${this.turnId}:b${i}`;
        blocks.push({ i, itemId, type, text: update.content.text });
        this.queue({ k: 'block', i, itemId, type });
        this.queueDelta(i, update.content.text);
      }
    }
  }

  private queueDelta(i: number, t: string) {
    if (!t) return;
    const last = this.streamQueue.at(-1);
    if (last && last.k === 'd' && last.i === i) last.t = (last.t as string) + t;
    else this.queue({ k: 'd', i, t });
  }

  private queuePatch(i: number, patch: Record<string, unknown>) {
    const last = this.streamQueue.at(-1);
    if (last && last.k === 'patch' && last.i === i) Object.assign(last, patch);
    else this.queue({ k: 'patch', i, ...patch });
  }

  private queue(event: Record<string, unknown>) {
    this.streamQueue.push(event);
    this.flushTimer ??= setTimeout(() => this.flushStream(), 40);
  }

  private flushStream() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.streamQueue.length) return;
    const events = this.streamQueue;
    this.streamQueue = [];
    this.opts.emit(this.sessionId, { type: 'stream', events });
  }

  private permission({ sessionId, toolCall, options }: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    if (this.opts.draft || sessionId !== this.nativeId || !this.turnId || this.interrupted) return Promise.resolve(cancelled);
    const merged = mergeToolCall(this.tools.get(toolCall.toolCallId), toolCall);
    if (this.tools.has(toolCall.toolCallId)) this.upsertToolCall(toolCall);
    const { name, input } = normalizeGeminiTool(merged);
    const request: PendingRequest = {
      id: randomUUID(), toolUseId: toolCall.toolCallId, toolName: name, title: merged.title ?? undefined,
      input, canAlwaysAllow: options.some((option) => option.kind === 'allow_always'),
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
    if (this.steerQueue.length) {
      const ids = new Set(this.steerQueue.map(({ info }) => info.uuid));
      this.waiting.unshift(...this.steerQueue.splice(0));
      this.state.inflight = this.state.inflight.filter((item) => !ids.has(item.uuid));
    }
    this.clearPermissions();
    if (this.promptActive && !this.cancelSent && this.connection && this.nativeId) {
      this.cancelSent = true;
      await this.connection.agent.notify('session/cancel', { sessionId: this.nativeId }).catch(() => {});
    }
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
    this.cancelSent = false;
    this.steerQueue = [];
    this.turnId = undefined;
    this.clearPermissions();
    this.flushStream();
    this.connection?.close();
    this.state.status = 'closed';
    this.emit();
    this.opts.onExit(this);
  }

  private emit() {
    this.flushStream();
    this.lastActivity = Date.now();
    this.state.pending = [...this.pending.values()].map(({ request }) => request);
    this.state.queued = this.waiting.map(({ info }) => info);
    if (this.busy) this.state.status = this.state.pending.length ? 'requires_action' : 'running';
    this.opts.emit(this.sessionId, { type: 'runner', state: this.state });
  }
}
