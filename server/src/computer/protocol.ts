export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 24 * 1024 * 1024;

export interface ComputerRoot { id: string; name: string; path: string }
export interface ComputerMcp { id: string; name: string; source: string; enabled: boolean; error?: string; tools: ComputerTool[]; aliases?: string[] }
export const mcpIds = (mcp: ComputerMcp): string[] => [mcp.id, ...(mcp.aliases ?? [])];
export function selectedMcps(manifest: ComputerManifest, target: ComputerTarget): ComputerMcp[] {
  return manifest.mcps.filter((mcp) => mcp.enabled && !mcp.error && mcpIds(mcp).some((id) => target.mcpIds.includes(id)));
}
export function resolveMcpTool(manifest: ComputerManifest, binding: ComputerBinding, name: string) {
  for (const mcp of selectedMcps(manifest, binding)) {
    const tool = mcp.tools.find((tool) => mcpIds(mcp).some((id) => mcpToolName(id, tool.name) === name));
    if (tool) return { mcp, tool };
  }
}
export interface ComputerTool {
  name: string;
  description?: string;
  inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; [key: string]: unknown };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; [key: string]: unknown };
}
export interface ComputerManifest {
  id: string;
  name: string;
  platform: string;
  roots: ComputerRoot[];
  commands: boolean;
  /** Connect can serve selected MCPs without a local project directory. */
  rootlessMcp?: boolean;
  /** Can enforce per-chat folder grants and stream files alongside a VPS project. */
  hybridWorkspace?: boolean;
  mcps: ComputerMcp[];
}
export interface ComputerInfo extends ComputerManifest { online: boolean; disabled: boolean; lastSeenAt: number }
export interface ComputerTarget {
  computerId: string;
  rootId: string;
  cwd: string;
  mcpIds: string[];
  /** Explicit opt-in for a VPS chat. Missing means MCP only, even on an upgraded Mac. */
  access?: 'read' | 'write' | 'commands';
}
export interface ComputerBinding extends ComputerTarget {
  id: string;
  workspace?: 'vps';
  /** Absent in existing single-computer chats. The top-level target is the command default. */
  targets?: ComputerTarget[];
  fileComputerId?: string;
  revision?: number;
  sessionId?: string;
}
export interface ComputerSelection { targets: ComputerTarget[]; primaryComputerId: string; fileComputerId: string; workspace?: 'vps' }
export interface ComputerBindingView extends ComputerBinding {
  name: string;
  targets: Array<ComputerTarget & { name: string; online: boolean; commands: boolean }>;
}
export function bindingTargets(binding: ComputerBinding): ComputerTarget[] {
  return binding.targets?.length ? binding.targets : [{ computerId: binding.computerId, rootId: binding.rootId, cwd: binding.cwd, mcpIds: binding.mcpIds, ...(binding.access ? { access: binding.access } : {}) }];
}
export interface ToolResult { content: Array<{ type: string; [key: string]: unknown }>; isError?: boolean; _meta?: Record<string, unknown> }
export interface Operation {
  operationId: string;
  binding: ComputerBinding;
  tool: string;
  arguments: Record<string, unknown>;
}
export interface WireMessage {
  id?: string;
  method?: string;
  params?: any;
  result?: any;
  error?: { message: string };
}

/** Both ends use the same bounded request channel over SSH and the private control socket. */
export class ComputerPeer {
  private pending = new Map<string, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private sequence = 0;
  private closed = false;
  private send: (message: WireMessage) => void;
  private handle: (method: string, params: any) => Promise<any>;
  constructor(send: (message: WireMessage) => void, handle: (method: string, params: any) => Promise<any>) { this.send = send; this.handle = handle; }

  request<T = any>(method: string, params?: unknown, timeout = 300_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Соединение с компьютером закрыто'));
    const id = String(++this.sequence);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Компьютер не ответил. Состояние операции нужно проверить перед повтором.'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  notify(method: string, params: unknown) { if (!this.closed) this.send({ method, params }); }

  async receive(message: WireMessage) {
    if (this.closed || !message || typeof message !== 'object') return;
    if (message.method) {
      try {
        const result = await this.handle(message.method, message.params);
        if (message.id && !this.closed) this.send({ id: message.id, result });
      } catch (error) {
        if (message.id && !this.closed) this.send({ id: message.id, error: { message: error instanceof Error ? error.message : 'Ошибка компьютера' } });
      }
      return;
    }
    if (!message.id) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result);
  }

  close() {
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Соединение с компьютером прервано. Операция могла выполниться.'));
    }
    this.pending.clear();
  }
}

export function textResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
}

const pathProperty = { type: 'string', description: 'Path relative to the selected project directory, or an absolute path within that project.' };
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[], readOnly = false): ComputerTool => ({
  name, description, inputSchema: { type: 'object', properties, required }, annotations: { readOnlyHint: readOnly },
});
export const FILE_TOOLS = [
  tool('create_directory', 'Create a directory inside the selected project. Parent directory must exist.', { path: pathProperty }, ['path']),
  tool('list_directory', 'List files on the connected computer.', { path: pathProperty }, [], true),
  tool('read_file', 'Read a UTF-8 file on the connected computer. Returns content and its SHA-256 hash.', { path: pathProperty, offset: { type: 'integer' }, limit: { type: 'integer' } }, ['path'], true),
  tool('write_file', 'Create or replace a UTF-8 file. Supply expectedHash from read_file to replace an existing file. Use null for a new file.', { path: pathProperty, content: { type: 'string' }, expectedHash: { type: ['string', 'null'] } }, ['path', 'content', 'expectedHash']),
  tool('edit_file', 'Replace a unique exact string in a file on the connected computer, checking expectedHash from read_file.', { path: pathProperty, oldText: { type: 'string' }, newText: { type: 'string' }, expectedHash: { type: 'string' } }, ['path', 'oldText', 'newText', 'expectedHash']),
  tool('search_files', 'Find text in project files. Skips .git and node_modules. Results are bounded.', { path: pathProperty, query: { type: 'string' } }, ['query'], true),
];
export const COMMAND_TOOLS = [
  tool('list_commands', 'List commands previously started by this chat, including their IDs and current status. Use after reconnecting before retrying a command.', {}, [], true),
  tool('run_command', 'Run a shell command on the connected computer, with normal user permissions. Returns a commandId for polling output. Runs in the selected project directory.', { command: { type: 'string' }, cwd: pathProperty }, ['command']),
  tool('read_command_output', 'Read the output and exit status of a command started by this chat.', { commandId: { type: 'string' }, offset: { type: 'integer' } }, ['commandId'], true),
  tool('write_command_input', 'Write to stdin of a command started by this chat.', { commandId: { type: 'string' }, text: { type: 'string' } }, ['commandId', 'text']),
  tool('stop_command', 'Stop a command and its child processes on the connected computer.', { commandId: { type: 'string' } }, ['commandId']),
];
export const TRANSFER_TOOL = tool('transfer_file',
  'Copy one file, including binary files up to 512 MiB, between the VPS chat folder and an explicitly shared Mac folder. Paths include the filename. The parent must exist. Never overwrites or deletes. Returns byte count and SHA-256, not file contents.',
  {
    computerId: { type: 'string', description: 'Mac ID from list_computers' },
    direction: { type: 'string', enum: ['to_mac', 'to_vps'] },
    vpsPath: { type: 'string', description: 'File in the VPS project (relative to its root or absolute inside it)' },
    macPath: { type: 'string', description: 'File in the selected Mac project (relative to its root or absolute inside it)' },
  }, ['computerId', 'direction', 'vpsPath', 'macPath']);

export function projectTools(manifest: ComputerManifest, target: ComputerTarget, workspace?: 'vps'): ComputerTool[] {
  if (workspace !== 'vps') return [...FILE_TOOLS, ...(manifest.commands ? COMMAND_TOOLS : [])];
  if (manifest.hybridWorkspace !== true || !manifest.roots.some((root) => root.id === target.rootId)) return [];
  switch (target.access) {
    case 'read': return FILE_TOOLS.filter((item) => item.annotations?.readOnlyHint);
    case 'write': return FILE_TOOLS;
    case 'commands': return [...FILE_TOOLS, ...(manifest.commands ? COMMAND_TOOLS : [])];
    default: return [];
  }
}
export const DISCOVERY_TOOLS = [
  tool('list_computers', 'List the computers allowed in this chat, their online state and selected MCPs, and where project files and commands run. Use the computerId when invoking a tool on a particular computer.', {
    includeSchemas: { type: 'boolean', description: 'Include schemas for tools available through call_mac_tool in a VPS chat.' },
  }, [], true),
  tool('list_mcp_tools', 'List selected MCP tools and their input schemas on a chat computer, including newly added computers. This only lists tools; it does not execute them.', { computerId: { type: 'string' }, mcpId: { type: 'string' } }, [], true),
  tool('call_mcp', 'Invoke a selected MCP tool on one specific chat computer. Discover computerId with list_computers and mcpId/toolName/input schema with list_mcp_tools. Pass the MCP tool input under arguments.', { computerId: { type: 'string' }, mcpId: { type: 'string' }, toolName: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, ['computerId', 'mcpId', 'toolName', 'arguments']),
];
export function mcpToolName(serverId: string, toolName: string) {
  // Leave room for engines' mcp__computer__ prefix within their 64-character limit.
  const raw = serverId + ':' + toolName;
  let hash = 2166136261;
  for (const char of raw) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return 'mcp_' + raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 34) + '_' + (hash >>> 0).toString(16);
}
export function toolsFor(manifest: ComputerManifest, binding: ComputerBinding): ComputerTool[] {
  const mcps = selectedMcps(manifest, binding);
  return [...projectTools(manifest, binding, binding.workspace), ...mcps.flatMap((mcp) => mcp.tools.map((item) => ({
    ...item, name: mcpToolName(mcp.id, item.name), description: '[' + mcp.name + '] ' + (item.description || item.name),
  })))];
}
