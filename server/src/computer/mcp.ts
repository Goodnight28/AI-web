import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseToml } from 'smol-toml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ComputerBinding, ComputerMcp, ComputerTool, ToolResult } from './protocol.ts';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { groupMcps } from './mcp-config.ts';

export interface LocalMcpConfig {
  id: string;
  name: string;
  source: string;
  enabled: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  type?: string;
  envVars?: string[];
}
const stableId = (source: string, name: string) => createHash('sha256').update(source + ':' + name).digest('hex').slice(0, 16);
function expand(value: string, environment: NodeJS.ProcessEnv) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_all, name, fallback) => {
    const result = environment[name] ?? fallback;
    if (result === undefined) throw new Error('Не задана переменная ' + name);
    return result;
  }).replace(/^~(?=\/|$)/, os.homedir());
}

export async function discoverMcps(projects: string[]): Promise<LocalMcpConfig[]> {
  const home = os.homedir();
  const sources = [
    { path: path.join(home, '.claude.json'), name: 'Claude Code' },
    { path: path.join(home, 'Library/Application Support/Claude/claude_desktop_config.json'), name: 'Claude Desktop' },
    { path: path.join(home, '.codex/config.toml'), name: 'Codex' },
    ...projects.map((project) => ({ path: path.join(project, '.mcp.json'), name: project })),
  ];
  const found: LocalMcpConfig[] = [];
  for (const source of sources) {
    let data: any;
    try {
      const text = await fs.readFile(source.path, 'utf8');
      data = source.path.endsWith('.toml') ? parseToml(text) : JSON.parse(text);
    } catch { continue; }
    const entries: Array<[string, any, string]> = Object.entries(data.mcpServers ?? data.mcp_servers ?? {}).map(([name, config]) => [name, config, source.name]);
    if (source.name === 'Claude Code') for (const project of projects) {
      for (const [name, config] of Object.entries(data.projects?.[project]?.mcpServers ?? {})) entries.push([name, config, project]);
    }
    for (const [name, config, label] of entries) {
      if (!config || typeof config !== 'object' || (!config.command && !config.url)) continue;
      const headers = { ...config.http_headers, ...config.headers };
      if (config.bearer_token_env_var) headers.Authorization = 'Bearer ${' + config.bearer_token_env_var + '}';
      found.push({
        id: stableId(label, name), name, source: label, enabled: false,
        command: config.command, args: config.args, env: config.env, cwd: config.cwd,
        url: config.url, type: config.type, headers, envVars: config.env_vars,
      });
    }
  }
  return found;
}

export class LocalMcps {
  private clients = new Map<string, Promise<Client>>();
  private queues = new Map<string, Promise<unknown>>();
  private configs: () => LocalMcpConfig[];
  private environment: () => NodeJS.ProcessEnv;
  private ask: (bindingId: string, params: unknown) => Promise<any>;
  private builtins: Record<string, (binding: ComputerBinding) => Promise<Transport>>;
  constructor(configs: () => LocalMcpConfig[], environment: () => NodeJS.ProcessEnv, ask: LocalMcps['ask'], builtins: LocalMcps['builtins'] = {}) {
    this.configs = configs; this.environment = environment; this.ask = ask;
    this.builtins = builtins;
  }

  private client(config: LocalMcpConfig, binding: ComputerBinding): Promise<Client> {
    const shared = groupMcps(this.configs()).find((group) => group.members.some((item) => item.id === config.id))?.config ?? config;
    const key = binding.id + ':' + shared.id;
    let promise = this.clients.get(key);
    if (!promise) {
      promise = this.connect(config, binding);
      this.clients.set(key, promise);
      void promise.catch(() => { if (this.clients.get(key) === promise) this.clients.delete(key); });
    }
    return promise;
  }

  private async connect(config: LocalMcpConfig, binding: ComputerBinding): Promise<Client> {
    const environment = { ...this.environment(), ...config.env };
    for (const [key, value] of Object.entries(config.env ?? {})) environment[key] = expand(value, environment);
    const client = new Client({ name: 'ai-web-connect', version: '1.0.0' }, { capabilities: { elicitation: { form: {}, url: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async (request) => this.ask(binding.id, request.params));
    let transport;
    if (config.type === 'builtin' && this.builtins[config.id]) {
      transport = await this.builtins[config.id](binding);
    } else if (config.command) {
      const env = Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
      const localDirectory = binding.workspace === 'vps' ? (path.isAbsolute(config.source) ? config.source : os.homedir()) : binding.cwd;
      transport = new StdioClientTransport({ command: expand(config.command, environment), args: (config.args ?? []).map((arg) => expand(arg, environment)), cwd: config.cwd ? expand(config.cwd, environment) : localDirectory, env, stderr: 'pipe' });
      transport.stderr?.on('data', () => {});
    } else if (config.url) {
      const headers = Object.fromEntries(Object.entries(config.headers ?? {}).map(([key, value]) => [key, expand(value, environment)]));
      const url = new URL(expand(config.url, environment));
      transport = config.type === 'sse' ? new SSEClientTransport(url, { requestInit: { headers } }) : new StreamableHTTPClientTransport(url, { requestInit: { headers } });
    } else throw new Error('Укажите команду или адрес MCP');
    try { await client.connect(transport, { timeout: 15_000 }); }
    catch (error) { await client.close().catch(() => {}); throw error; }
    return client;
  }

  async check(config: LocalMcpConfig, binding: ComputerBinding): Promise<ComputerMcp> {
    const result: ComputerMcp = { id: config.id, name: config.name, source: config.source, enabled: config.enabled, tools: [] };
    try {
      const client = await this.client(config, binding);
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 15_000 });
        result.tools.push(...page.tools as ComputerTool[]);
        cursor = page.nextCursor;
        if (result.tools.length > 2000) throw new Error('Слишком большой каталог MCP');
      } while (cursor);
    } catch (error) { result.error = error instanceof Error ? error.message : 'MCP не ответил'; }
    return result;
  }

  call(serverId: string, tool: string, args: Record<string, unknown>, binding: ComputerBinding): Promise<ToolResult> {
    const config = this.configs().find((item) => item.id === serverId && item.enabled);
    if (!config) return Promise.reject(new Error('MCP отключён на компьютере'));
    const sharedId = groupMcps(this.configs()).find((group) => group.members.some((item) => item.id === serverId))?.config.id ?? serverId;
    // Stateful desktop tools execute in arrival order across chats.
    const previous = this.queues.get(sharedId) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
      if (!this.configs().some((item) => item.id === serverId && item.enabled)) throw new Error('MCP отключён');
      const client = await this.client(config, binding);
      return await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 300_000 }) as ToolResult;
    });
    this.queues.set(sharedId, work);
    void work.finally(() => { if (this.queues.get(sharedId) === work) this.queues.delete(sharedId); }).catch(() => {});
    return work;
  }

  async close() {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map(async (client) => (await client).close()));
  }

  async closeServer(id: string) {
    const clients = [...this.clients].filter(([key]) => key.endsWith(':' + id));
    clients.forEach(([key]) => this.clients.delete(key));
    await Promise.allSettled(clients.map(async ([, client]) => (await client).close()));
  }
}
