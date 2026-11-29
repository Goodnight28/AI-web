import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PendingRequest, PermissionDecision } from '../runner.ts';
import type { PermissionMode } from '../state.ts';
import { DATA_DIR } from '../config.ts';
import { ComputerPeer, PROTOCOL_VERSION, toolsFor, type ComputerInfo, type ComputerManifest, type ComputerBinding, type Operation, type ToolResult } from './protocol.ts';

export interface ComputerState {
  computers: Record<string, ComputerInfo>;
  computerBindings: Record<string, ComputerBinding>;
}
interface PendingApproval { sessionId: string; request: PendingRequest; resolve(decision: PermissionDecision): void }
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
    if (!manifest || manifest.disabled || !this.peers.has(computerId)) throw new ComputerError(503, 'Компьютер отключён. Откройте AI-web Connect на Mac.');
    return manifest;
  }
  owns(peer: ComputerPeer, computerId: string) { return this.peers.get(computerId) === peer; }
  register(value: any, peer: ComputerPeer) {
    if (value?.protocolVersion !== PROTOCOL_VERSION) throw new ComputerError(409, 'Обновите AI-web Connect и сервер до совместимых версий');
    const manifest = value.manifest as ComputerManifest;
    if (!manifest || !ID.test(manifest.id) || typeof manifest.name !== 'string' || manifest.name.length > 200 || !Array.isArray(manifest.roots) || manifest.roots.length > 100 || !Array.isArray(manifest.mcps) || manifest.mcps.length > 100) throw new ComputerError(400, 'Некорректные данные компьютера');
    if (manifest.roots.some((root) => !root || !ID.test(root.id) || typeof root.path !== 'string' || !path.posix.isAbsolute(root.path) || typeof root.name !== 'string')) throw new ComputerError(400, 'Некорректный список папок');
    for (const mcp of manifest.mcps) {
      if (!ID.test(mcp.id) || typeof mcp.name !== 'string' || !Array.isArray(mcp.tools) || mcp.tools.length > 2000 || mcp.tools.some((tool) => typeof tool.name !== 'string' || tool.inputSchema?.type !== 'object')) throw new ComputerError(400, 'Некорректный каталог MCP');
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
      for (const binding of Object.values(this.data.computerBindings)) if (binding.computerId === id && binding.sessionId) this.cancel(binding.sessionId);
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
  async create(value: any) {
    if (!value || typeof value.computerId !== 'string' || typeof value.rootId !== 'string' || !Array.isArray(value.mcpIds)) throw new ComputerError(400, 'Выберите компьютер и папку');
    const manifest = this.manifest(value.computerId);
    const root = manifest.roots.find((item) => item.id === value.rootId);
    if (!root || typeof value.cwd !== 'string' || !path.posix.isAbsolute(value.cwd)) throw new ComputerError(400, 'Выберите доступную папку компьютера');
    if (!value.mcpIds.every((id: unknown) => typeof id === 'string' && manifest.mcps.some((mcp) => mcp.id === id && mcp.enabled && !mcp.error))) throw new ComputerError(400, 'Выбран недоступный MCP');
    const binding: ComputerBinding = { id: randomUUID(), computerId: manifest.id, rootId: root.id, cwd: value.cwd, mcpIds: [...new Set<string>(value.mcpIds)] };
    await this.peers.get(manifest.id)!.request('validate', { binding }, 10000);
    const cwd = path.join(DATA_DIR, 'computer-chats', binding.id);
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    this.data.computerBindings[binding.id] = binding;
    this.save();
    return { binding, cwd };
  }
  attach(bindingId: string, sessionId: string) {
    const binding = this.binding(bindingId);
    if (binding.sessionId && binding.sessionId !== sessionId) throw new ComputerError(409, 'Подключение уже принадлежит другому чату');
    binding.sessionId = sessionId;
    this.save();
  }
  async clone(bindingId: string) {
    const { computerId, rootId, cwd, mcpIds } = this.binding(bindingId);
    return this.create({ computerId, rootId, cwd, mcpIds });
  }
  detach(bindingId: string) { delete this.binding(bindingId).sessionId; this.save(); }
  release(bindingId: string) {
    this.binding(bindingId);
    delete this.data.computerBindings[bindingId]; this.save();
    if (/^[0-9a-f-]{36}$/.test(bindingId)) fs.rmSync(path.join(DATA_DIR, 'computer-chats', bindingId), { recursive: true, force: true });
  }
  tools(bindingId: string) {
    const binding = this.binding(bindingId);
    const manifest = this.manifest(binding.computerId);
    if (!manifest.roots.some((root) => root.id === binding.rootId)) throw new ComputerError(403, 'Доступ к папке отключён на компьютере');
    return toolsFor(manifest, binding);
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
  private async approval(sessionId: string, toolName: string, input: unknown, description: string, canAlwaysAllow = true) {
    const id = randomUUID();
    return new Promise<PermissionDecision>((resolve) => {
      const request: PendingRequest = { id, toolName, input, description, canAlwaysAllow: canAlwaysAllow && toolName !== 'AskUserQuestion', createdAt: Date.now(), subagent: false };
      const timer = setTimeout(() => this.respond(sessionId, id, { decision: 'deny', message: 'Время подтверждения истекло' }), 240_000);
      timer.unref();
      this.approvals.set(id, { sessionId, request, resolve: (decision) => { clearTimeout(timer); resolve(decision); } });
      this.pendingChanged(sessionId, this.pending(sessionId));
    });
  }
  async elicit(bindingId: string, params: any) {
    const binding = this.binding(bindingId);
    if (!binding.sessionId) return { action: 'decline', content: null };
    if (params.mode === 'url') {
      const decision = await this.approval(binding.sessionId, 'MCP', { url: params.url }, params.message + '\nОткройте ссылку для подтверждения.', false);
      return { action: decision.decision === 'deny' ? 'decline' : 'accept', content: null };
    }
    const properties = params.requestedSchema?.properties ?? {};
    if (Object.values(properties).some((schema: any) => !['string', 'number', 'integer', 'boolean'].includes(schema.type))) return { action: 'decline', content: null };
    const questions = Object.entries(properties).map(([key, schema]: [string, any]) => ({ header: key, question: schema.title || key, options: (schema.enum ?? []).map((value: unknown) => ({ label: String(value), description: '' })), multiSelect: false }));
    const decision = await this.approval(binding.sessionId, 'AskUserQuestion', { questions }, params.message);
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
    const manifest = this.manifest(binding.computerId);
    const tool = this.tools(bindingId).find((item) => item.name === name);
    if (!tool || !binding.sessionId) throw new ComputerError(403, 'Инструмент недоступен этому чату');
    const sessionId = binding.sessionId;
    const mode = this.mode(sessionId);
    const readOnly = tool.annotations?.readOnlyHint === true && !tool.annotations?.destructiveHint;
    const write = name === 'write_file' || name === 'edit_file' || name === 'create_directory';
    if (mode === 'plan' && !readOnly) throw new ComputerError(403, 'В режиме плана доступны инструменты чтения');
    const rule = bindingId + ':' + name + (name === 'run_command' ? ':' + String(args.command) : '');
    // Claude's auto classifier runs before the MCP bridge. Other modes are enforced here.
    const needsApproval = !readOnly && mode !== 'bypassPermissions' && mode !== 'auto' && !(mode === 'acceptEdits' && write) && !this.allowed.has(rule);
    if (needsApproval) {
      if (mode === 'dontAsk') throw new ComputerError(403, 'Действие требует подтверждения и запрещено текущим режимом');
      const toolName = name === 'run_command' ? 'Bash' : name === 'write_file' ? 'Write' : name === 'edit_file' ? 'Edit' : 'MCP';
      const preview = toolName === 'Edit' ? { file_path: args.path, old_string: args.oldText, new_string: args.newText } : toolName === 'Write' ? { file_path: args.path, content: args.content } : args;
      const decision = await this.approval(sessionId, toolName, preview, manifest.name + ' · ' + (tool.description ?? name));
      if (decision.decision === 'deny') throw new ComputerError(403, decision.message || 'Пользователь запретил действие');
      if (decision.decision === 'allow_always') this.allowed.add(rule);
    }
    if (this.interrupted.has(sessionId)) throw new ComputerError(409, 'Действие отменено');
    if (this.mode(sessionId) !== mode) throw new ComputerError(409, 'Режим разрешений изменился. Повторите запрос в текущем режиме.');
    // Check current manifest again after an approval dialog, which can remain open for a while.
    if (!this.tools(bindingId).some((item) => item.name === name)) throw new ComputerError(403, 'Доступ к инструменту отключён');
    try { return await this.peers.get(binding.computerId)!.request('execute', { operationId, binding, tool: name, arguments: args } satisfies Operation); }
    catch (error) { throw new ComputerError(503, (error as Error).message + ' Операция ' + operationId + '. Перед повтором команды проверьте list_commands.'); }
  }
  stop() { for (const peer of this.peers.values()) peer.close(); for (const pending of this.approvals.values()) pending.resolve({ decision: 'deny' }); this.approvals.clear(); }
}
