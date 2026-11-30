import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PendingRequest, PermissionDecision } from '../runner.ts';
import type { PermissionMode } from '../state.ts';
import { DATA_DIR } from '../config.ts';
import { ComputerPeer, PROTOCOL_VERSION, FILE_TOOLS, COMMAND_TOOLS, DISCOVERY_TOOLS, bindingTargets, mcpIds, selectedMcps, mcpToolName, textResult, toolsFor, type ComputerTarget, type ComputerBindingView, type ComputerTool, type ComputerInfo, type ComputerManifest, type ComputerBinding, type Operation, type ToolResult } from './protocol.ts';

export interface ComputerState {
  computers: Record<string, ComputerInfo>;
  computerBindings: Record<string, ComputerBinding>;
}
interface PendingApproval { computerId?: string; sessionId: string; request: PendingRequest; resolve(decision: PermissionDecision): void }
const targetKey = (target: ComputerTarget) => JSON.stringify([target.computerId, target.rootId, target.cwd, [...target.mcpIds].sort()]);
const ID = /^[a-zA-Z0-9_-]{1,100}$/;
export class ComputerError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export class ComputerManager {
  private peers = new Map<string, ComputerPeer>();
  private approvals = new Map<string, PendingApproval>();
  private allowed = new Set<string>();
  private interrupted = new Set<string>();
  private data: ComputerState;
  private save: () => void;
  private mode: (sessionId: string) => PermissionMode;
  private changed: () => void;
  private pendingChanged: (sessionId: string, requests: PendingRequest[]) => void;
  constructor(data: ComputerState, save: () => void, mode: ComputerManager['mode'], changed: () => void, pendingChanged: ComputerManager['pendingChanged']) {
    this.data = data; this.save = save; this.mode = mode; this.changed = changed; this.pendingChanged = pendingChanged;
  }

  list(): ComputerInfo[] { return Object.values(this.data.computers).map((item) => ({ ...item, online: this.peers.has(item.id) && !item.disabled })); }
  binding(id: string): ComputerBinding {
    const binding = this.data.computerBindings[id];
    if (!binding) throw new ComputerError(404, 'Подключение компьютера для чата не найдено');
    return binding;
  }
  forSession(sessionId: string) { return Object.values(this.data.computerBindings).find((item) => item.sessionId === sessionId); }
  manifest(computerId: string) {
    const manifest = this.data.computers[computerId];
    if (!manifest || manifest.disabled || !this.peers.has(computerId)) throw new ComputerError(503, (manifest?.name ?? 'Компьютер') + ' отключён. Откройте AI-web Connect на этом Mac.');
    return manifest;
  }
  owns(peer: ComputerPeer, computerId: string) { return this.peers.get(computerId) === peer; }
  register(value: any, peer: ComputerPeer) {
    if (value?.protocolVersion !== PROTOCOL_VERSION) throw new ComputerError(409, 'Обновите AI-web Connect и сервер до совместимых версий');
    const manifest = value.manifest as ComputerManifest;
    if (!manifest || !ID.test(manifest.id) || typeof manifest.name !== 'string' || manifest.name.length > 200 || !Array.isArray(manifest.roots) || manifest.roots.length > 100 || !Array.isArray(manifest.mcps) || manifest.mcps.length > 100) throw new ComputerError(400, 'Некорректные данные компьютера');
    if (manifest.roots.some((root) => !root || !ID.test(root.id) || typeof root.path !== 'string' || !path.posix.isAbsolute(root.path) || typeof root.name !== 'string')) throw new ComputerError(400, 'Некорректный список папок');
    const identifiers = new Set<string>();
    for (const mcp of manifest.mcps) {
      if (!ID.test(mcp.id) || typeof mcp.name !== 'string' || !Array.isArray(mcp.tools) || mcp.tools.length > 2000 || mcp.tools.some((tool) => typeof tool.name !== 'string' || tool.inputSchema?.type !== 'object')) throw new ComputerError(400, 'Некорректный каталог MCP');
      if (mcp.aliases !== undefined && (!Array.isArray(mcp.aliases) || mcp.aliases.length > 100 || !mcp.aliases.every((id) => typeof id === 'string' && ID.test(id)))) throw new ComputerError(400, 'Некорректные идентификаторы MCP');
      for (const id of mcpIds(mcp)) { if (identifiers.has(id)) throw new ComputerError(400, 'Повторный идентификатор MCP'); identifiers.add(id); }
    }
    if (this.data.computers[manifest.id]?.disabled) throw new ComputerError(403, 'Подключение отключено в настройках AI-web');
    const previous = this.peers.get(manifest.id);
    if (previous && previous !== peer) { previous.notify('disconnect', {}); this.disconnected(previous); }
    this.peers.set(manifest.id, peer);
    this.data.computers[manifest.id] = { ...manifest, online: true, disabled: false, lastSeenAt: Date.now() };
    this.save(); this.changed();
    return { computerId: manifest.id };
  }
  disconnected(peer: ComputerPeer) {
    for (const [id, current] of this.peers) if (current === peer) {
      this.peers.delete(id);
      this.data.computers[id].online = false;
      this.data.computers[id].lastSeenAt = Date.now();
      for (const [requestId, pending] of this.approvals) if (pending.computerId === id) this.respond(pending.sessionId, requestId, { decision: 'deny', message: 'Компьютер отключён' });
      this.save(); this.changed();
    }
    peer.close();
  }
  setEnabled(id: string, enabled: boolean) {
    const item = this.data.computers[id];
    if (!item) throw new ComputerError(404, 'Компьютер не найден');
    item.disabled = !enabled;
    if (!enabled) {
      const peer = this.peers.get(id);
      if (peer) { peer.notify('disconnect', {}); this.disconnected(peer); }
    }
    this.save(); this.changed();
  }
  describe(binding: ComputerBinding): ComputerBindingView {
    return { ...binding, name: this.data.computers[binding.computerId]?.name ?? 'Компьютер', targets: bindingTargets(binding).map((target) => ({ ...target, name: this.data.computers[target.computerId]?.name ?? 'Компьютер', online: this.peers.has(target.computerId) && !this.data.computers[target.computerId]?.disabled, commands: Boolean(this.data.computers[target.computerId]?.commands) })) };
  }
  private checkTarget(manifest: ComputerManifest, target: ComputerTarget) {
    if (!manifest.roots.some((root) => root.id === target.rootId)) throw new ComputerError(403, manifest.name + ': доступ к папке отключён');
    if (!target.mcpIds.every((id) => manifest.mcps.some((mcp) => mcpIds(mcp).includes(id) && mcp.enabled && !mcp.error))) throw new ComputerError(403, manifest.name + ': выбран недоступный MCP');
  }
  private async selection(value: any, id: string, previous?: ComputerBinding) {
    const entries = Array.isArray(value?.targets) ? value.targets : [value];
    if (!entries.length || entries.length > 32) throw new ComputerError(400, 'Выберите от 1 до 32 компьютеров');
    const targets: ComputerTarget[] = entries.map((entry: any) => {
      if (!entry || typeof entry.computerId !== 'string' || typeof entry.rootId !== 'string' || typeof entry.cwd !== 'string' || !path.posix.isAbsolute(entry.cwd) || !Array.isArray(entry.mcpIds) || !entry.mcpIds.every((id: unknown) => typeof id === 'string')) throw new ComputerError(400, 'Выберите компьютер, папку и MCP');
      return { computerId: entry.computerId, rootId: entry.rootId, cwd: entry.cwd, mcpIds: [...new Set<string>(entry.mcpIds)] };
    });
    if (new Set(targets.map((target) => target.computerId)).size !== targets.length) throw new ComputerError(400, 'Компьютер выбран несколько раз');
    const primaryId = value.primaryComputerId ?? value.computerId ?? targets[0].computerId;
    const fileComputerId = value.fileComputerId ?? primaryId;
    const primary = targets.find((target) => target.computerId === primaryId);
    if (!primary || !targets.some((target) => target.computerId === fileComputerId)) throw new ComputerError(400, 'Компьютер по умолчанию должен быть подключён к чату');
    await Promise.all(targets.map(async (target) => {
      // An unchanged grant can remain in a chat while that Mac is asleep.
      const unchanged = previous && bindingTargets(previous).some((old) => targetKey(old) === targetKey(target));
      if (unchanged) return;
      const manifest = this.manifest(target.computerId);
      this.checkTarget(manifest, target);
      const peer = this.peers.get(target.computerId)!;
      await peer.request('validate', { binding: { id, ...target } }, 10000);
      if (!this.owns(peer, target.computerId)) throw new ComputerError(409, manifest.name + ': соединение изменилось');
      this.checkTarget(this.manifest(target.computerId), target);
    }));
    return { ...primary, targets, fileComputerId };
  }
  async create(value: any) {
    const id = randomUUID();
    const binding: ComputerBinding = { id, revision: 0, ...await this.selection(value, id) };
    const cwd = path.join(DATA_DIR, 'computer-chats', id);
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    this.data.computerBindings[id] = binding;
    this.save();
    return { binding, cwd };
  }
  async update(sessionId: string, value: any) {
    const previous = this.forSession(sessionId);
    if (!previous) throw new ComputerError(404, 'У чата нет подключённых компьютеров');
    if (value?.revision !== undefined && value.revision !== (previous.revision ?? 0)) throw new ComputerError(409, 'Выбор компьютеров уже изменился. Обновите настройки.');
    const selected = await this.selection(value, previous.id, previous);
    if (this.forSession(sessionId) !== previous) throw new ComputerError(409, 'Настройки чата изменились. Обновите список компьютеров.');
    const binding = { ...previous, ...selected, revision: (previous.revision ?? 0) + 1 };
    this.data.computerBindings[binding.id] = binding;
    for (const rule of this.allowed) if (rule.startsWith(binding.id + ':')) this.allowed.delete(rule);
    for (const [id, pending] of this.approvals) if (pending.sessionId === sessionId) this.respond(sessionId, id, { decision: 'deny', message: 'Выбор компьютеров изменился. Повторите действие с нужным Mac.' });
    this.save(); this.changed();
    return this.describe(binding);
  }
  attach(bindingId: string, sessionId: string) {
    const binding = this.binding(bindingId);
    if (binding.sessionId && binding.sessionId !== sessionId) throw new ComputerError(409, 'Подключение уже принадлежит другому чату');
    binding.sessionId = sessionId;
    this.save();
  }
  async clone(bindingId: string) {
    const binding = this.binding(bindingId);
    // Retaining offline computers does not block forking a chat on another Mac.
    const id = randomUUID();
    const selected = await this.selection({ targets: bindingTargets(binding), primaryComputerId: binding.computerId, fileComputerId: binding.fileComputerId }, id, binding);
    const clone: ComputerBinding = { id, ...selected };
    const cwd = path.join(DATA_DIR, 'computer-chats', id);
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    this.data.computerBindings[id] = clone; this.save();
    return { binding: clone, cwd };
  }
  detach(bindingId: string) { delete this.binding(bindingId).sessionId; this.save(); }
  release(bindingId: string) {
    this.binding(bindingId);
    delete this.data.computerBindings[bindingId]; this.save();
    if (/^[0-9a-f-]{36}$/.test(bindingId)) fs.rmSync(path.join(DATA_DIR, 'computer-chats', bindingId), { recursive: true, force: true });
  }
  private selected(binding: ComputerBinding, computerId: unknown, file = false): ComputerTarget {
    const id = computerId === undefined ? (file ? binding.fileComputerId ?? binding.computerId : binding.computerId) : computerId;
    if (typeof id !== 'string') throw new ComputerError(400, 'Укажите computerId');
    const target = bindingTargets(binding).find((target) => target.computerId === id);
    if (!target) throw new ComputerError(403, 'Этот компьютер не подключён к чату');
    return target;
  }
  private mcps(binding: ComputerBinding, target: ComputerTarget) {
    const manifest = this.data.computers[target.computerId];
    return manifest ? selectedMcps(manifest, target) : [];
  }
  private forwardedName(binding: ComputerBinding, target: ComputerTarget, mcpId: string, name: string) {
    return mcpToolName(target.computerId + ':' + mcpId, name);
  }
  tools(bindingId: string): ComputerTool[] {
    const binding = this.binding(bindingId);
    const targets = bindingTargets(binding);
    // Keep generic schemas stable for an engine that cached tools/list before
    // another Mac was added. Execution still checks that Mac's live permissions.
    const builtins = [...FILE_TOOLS, ...COMMAND_TOOLS].map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, computerId: { type: 'string', description: 'ID from list_computers. Use the computer named by the user, or its current command/file default. No fallback to another Mac.' } } } }));
    return [...DISCOVERY_TOOLS, ...builtins, ...targets.flatMap((target) => this.mcps(binding, target).flatMap((mcp) => mcp.tools.map((tool) => ({ ...tool, name: this.forwardedName(binding, target, mcp.id, tool.name), description: '[' + (this.data.computers[target.computerId]?.name ?? target.computerId) + ' · ' + mcp.name + '] ' + (tool.description ?? tool.name) }))))];
  }
  pending(sessionId: string) { return [...this.approvals.values()].filter((item) => item.sessionId === sessionId).map((item) => item.request); }
  respond(sessionId: string, id: string, decision: PermissionDecision) {
    const pending = this.approvals.get(id);
    if (!pending || pending.sessionId !== sessionId) return false;
    this.approvals.delete(id);
    pending.resolve(decision);
    this.pendingChanged(sessionId, this.pending(sessionId));
    return true;
  }
  cancel(sessionId: string) {
    this.interrupted.add(sessionId);
    for (const [id, pending] of this.approvals) if (pending.sessionId === sessionId) this.respond(sessionId, id, { decision: 'deny', message: 'Действие отменено' });
  }
  begin(sessionId: string) { this.interrupted.delete(sessionId); }
  private async approval(sessionId: string, toolName: string, input: unknown, description: string, canAlwaysAllow = true, computerId?: string) {
    const id = randomUUID();
    return new Promise<PermissionDecision>((resolve) => {
      const request: PendingRequest = { id, toolName, input, description, canAlwaysAllow: canAlwaysAllow && toolName !== 'AskUserQuestion', createdAt: Date.now(), subagent: false };
      const timer = setTimeout(() => this.respond(sessionId, id, { decision: 'deny', message: 'Время подтверждения истекло' }), 240_000);
      timer.unref();
      this.approvals.set(id, { sessionId, computerId, request, resolve: (decision) => { clearTimeout(timer); resolve(decision); } });
      this.pendingChanged(sessionId, this.pending(sessionId));
    });
  }
  async elicit(bindingId: string, params: any, computerId?: string) {
    const binding = this.binding(bindingId);
    if (!binding.sessionId) return { action: 'decline', content: null };
    const target = this.selected(binding, computerId);
    const message = (this.data.computers[target.computerId]?.name ?? target.computerId) + ' · ' + params.message;
    if (params.mode === 'url') {
      const decision = await this.approval(binding.sessionId, 'MCP', { url: params.url }, message + '\nОткройте ссылку для подтверждения.', false, target.computerId);
      return { action: decision.decision === 'deny' ? 'decline' : 'accept', content: null };
    }
    const properties = params.requestedSchema?.properties ?? {};
    if (Object.values(properties).some((schema: any) => !['string', 'number', 'integer', 'boolean'].includes(schema.type))) return { action: 'decline', content: null };
    const questions = Object.entries(properties).map(([key, schema]: [string, any]) => ({ header: key, question: schema.title || key, options: (schema.enum ?? []).map((value: unknown) => ({ label: String(value), description: '' })), multiSelect: false }));
    const decision = await this.approval(binding.sessionId, 'AskUserQuestion', { questions }, message, true, target.computerId);
    if (decision.decision === 'deny') return { action: 'decline', content: null };
    const content: Record<string, unknown> = {};
    questions.forEach((question, index) => {
      const key = Object.keys(properties)[index];
      const answer = decision.answers?.[question.question];
      content[key] = properties[key].type === 'boolean' ? answer === 'true' : properties[key].type === 'number' || properties[key].type === 'integer' ? Number(answer) : answer;
    });
    for (const [key, schema] of Object.entries(properties) as Array<[string, any]>) {
      const value = content[key];
      if (value === undefined || (typeof value === 'number' && (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) || (schema.enum && !schema.enum.includes(value))) return { action: 'decline', content: null };
    }
    return { action: 'accept', content };
  }
  async call(bindingId: string, name: string, args: Record<string, unknown>, operationId: string): Promise<ToolResult> {
    const binding = this.binding(bindingId);
    if (!binding.sessionId) throw new ComputerError(403, 'Инструмент недоступен этому чату');
    if (name === 'list_computers') return textResult({ computers: this.describe(binding).targets.map((target) => ({ ...target, mcps: this.mcps(binding, target).map((mcp) => ({ id: mcp.id, name: mcp.name, tools: mcp.tools.length })) })), defaults: { commands: binding.computerId, files: binding.fileComputerId ?? binding.computerId } });
    if (name === 'list_mcp_tools') {
      const target = this.selected(binding, args.computerId);
      const mcps = this.mcps(binding, target).filter((mcp) => args.mcpId === undefined || (typeof args.mcpId === 'string' && mcpIds(mcp).includes(args.mcpId)));
      if (args.mcpId !== undefined && !mcps.length) throw new ComputerError(403, 'MCP не подключён к чату на этом Mac');
      return textResult({ computerId: target.computerId, name: this.data.computers[target.computerId]?.name, mcps });
    }
    const file = FILE_TOOLS.some((tool) => tool.name === name);
    const command = COMMAND_TOOLS.some((tool) => tool.name === name);
    let target: ComputerTarget;
    let localName = name;
    let input = args;
    if (file || command || name === 'call_mcp') {
      target = this.selected(binding, args.computerId, file);
      if (name === 'call_mcp') {
        if (typeof args.computerId !== 'string' || typeof args.mcpId !== 'string' || typeof args.toolName !== 'string' || !args.arguments || typeof args.arguments !== 'object' || Array.isArray(args.arguments)) throw new ComputerError(400, 'Укажите computerId, mcpId, toolName и arguments');
        const mcp = this.mcps(binding, target).find((mcp) => mcpIds(mcp).includes(args.mcpId as string));
        if (!mcp?.tools.some((tool) => tool.name === args.toolName)) throw new ComputerError(403, 'MCP-инструмент не подключён к этому Mac');
        localName = mcpToolName(mcp.id, args.toolName);
        input = args.arguments as Record<string, unknown>;
      } else { const { computerId: _computer, ...rest } = args; input = rest; }
    } else {
      const targets = bindingTargets(binding);
      const routed = targets.flatMap((target) => this.mcps(binding, target).flatMap((mcp) => mcp.tools.filter((tool) => mcpIds(mcp).some((id) => this.forwardedName(binding, target, id, tool.name) === name || (targets.length === 1 && mcpToolName(id, tool.name) === name))).map((tool) => ({ target, name: mcpToolName(mcp.id, tool.name) }))));
      if (routed.length !== 1) throw new ComputerError(403, 'Инструмент недоступен. Используйте list_computers и call_mcp для явного выбора Mac.');
      target = routed[0].target; localName = routed[0].name;
    }
    // Capture the destination before waiting for approval. A later UI change can
    // revoke this grant, but can never redirect an already requested operation.
    const selectedKey = targetKey(target);
    const current = () => {
      const latest = this.binding(bindingId);
      if (latest.sessionId !== binding.sessionId || !bindingTargets(latest).some((item) => targetKey(item) === selectedKey)) throw new ComputerError(403, 'Доступ к этому компьютеру или папке изменился');
      const manifest = this.manifest(target.computerId);
      if (!manifest.roots.some((root) => root.id === target.rootId)) throw new ComputerError(403, 'Доступ к папке отключён на компьютере');
      if (command && !manifest.commands) throw new ComputerError(403, manifest.name + ': запуск команд отключён в Connect');
      const local: ComputerBinding = { id: bindingId, sessionId: binding.sessionId, ...target };
      const tool = toolsFor(manifest, local).find((tool) => tool.name === localName);
      if (!tool) throw new ComputerError(403, 'Доступ к инструменту отключён на этом компьютере');
      return { manifest, local, tool };
    };
    const { manifest, tool } = current();
    const sessionId = binding.sessionId;
    const mode = this.mode(sessionId);
    const readOnly = tool.annotations?.readOnlyHint === true && !tool.annotations?.destructiveHint;
    const write = file && ['write_file', 'edit_file', 'create_directory'].includes(name);
    if (mode === 'plan' && !readOnly) throw new ComputerError(403, 'В режиме плана доступны инструменты чтения');
    const rule = bindingId + ':' + selectedKey + ':' + localName + (name === 'run_command' ? ':' + String(input.command) : '');
    const needsApproval = !readOnly && mode !== 'bypassPermissions' && mode !== 'auto' && !(mode === 'acceptEdits' && write) && !this.allowed.has(rule);
    if (needsApproval) {
      if (mode === 'dontAsk') throw new ComputerError(403, 'Действие требует подтверждения и запрещено текущим режимом');
      const toolName = name === 'run_command' ? 'Bash' : name === 'write_file' ? 'Write' : name === 'edit_file' ? 'Edit' : 'MCP';
      const preview = toolName === 'Edit' ? { file_path: input.path, old_string: input.oldText, new_string: input.newText } : toolName === 'Write' ? { file_path: input.path, content: input.content } : input;
      const decision = await this.approval(sessionId, toolName, preview, manifest.name + ' · ' + target.cwd + ' · ' + (tool.description ?? name), true, target.computerId);
      if (decision.decision === 'deny') throw new ComputerError(403, decision.message || 'Пользователь запретил действие');
      if (decision.decision === 'allow_always') this.allowed.add(rule);
    }
    if (this.interrupted.has(sessionId)) throw new ComputerError(409, 'Действие отменено');
    if (this.mode(sessionId) !== mode) throw new ComputerError(409, 'Режим разрешений изменился. Повторите запрос в текущем режиме.');
    const checked = current();
    try {
      const result: ToolResult = await this.peers.get(target.computerId)!.request('execute', { operationId, binding: checked.local, tool: localName, arguments: input } satisfies Operation);
      return { ...result, content: [...result.content, { type: 'text', text: 'Computer: ' + checked.manifest.name + ' (' + target.computerId + '). Project: ' + target.cwd }], _meta: { ...result._meta, computerId: target.computerId, computerName: checked.manifest.name, cwd: target.cwd } };
    } catch (error) { throw new ComputerError(503, checked.manifest.name + ': ' + (error as Error).message + ' Операция ' + operationId + '. Перед повтором команды проверьте list_commands на этом Mac.'); }
  }
  stop() { for (const peer of this.peers.values()) peer.close(); for (const pending of this.approvals.values()) pending.resolve({ decision: 'deny' }); this.approvals.clear(); }
}
