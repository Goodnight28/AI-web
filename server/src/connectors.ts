import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ListToolsResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { CONFIG_DIR, writeJsonSync } from './config.ts';
import { assertPublicUrl, publicFetch } from './connector-fetch.ts';
import type { OAuthCredentials } from './connector-oauth.ts';
import { LoginBrowserError } from './login-browser.ts';

type Entry = {
  id: string;
  name: string;
  url: string;
  auth: 'none' | 'bearer' | 'oauth';
  token?: string;
  oauth?: OAuthCredentials;
  tools: { tool: Tool; enabled: boolean }[];
};
const file = path.join(CONFIG_DIR, 'connectors.json');
const invalid = (message: string) => new LoginBrowserError(400, message);
const missing = () => new LoginBrowserError(404, 'Коннектор не найден.');
const denied = () => new LoginBrowserError(403, 'Инструмент отключён или доступ к коннектору отозван.');
const failed = () => new LoginBrowserError(502, 'Коннектор не ответил. Проверьте адрес, авторизацию и поддержку Streamable HTTP.');
const safeError = (reply: FastifyReply, error: unknown) => {
  const e = error instanceof LoginBrowserError ? error : failed();
  return reply.code(e.status).send({ error: e.message });
};

function read(): Entry[] {
  try {
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) throw new Error();
    return entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new LoginBrowserError(500, 'Не удалось прочитать настройки коннекторов на VPS.');
  }
}

function write(entries: Entry[]) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeJsonSync(file, entries);
}

function requireEntry(id: string, entries = read()) {
  const entry = entries.find(c => c.id === id);
  if (!entry) throw missing();
  return entry;
}

function connected(c: Entry) {
  if (c.auth === 'none') return true;
  if (c.auth === 'bearer') return !!c.token;
  return !!c.oauth?.tokens?.access_token;
}
function view(c: Entry) {
  return {
    id: c.id, name: c.name, url: c.url, auth: c.auth, connected: connected(c),
    tools: c.tools.map(({ tool, enabled }) => ({ name: tool.name, description: tool.description ?? '', enabled })),
  };
}
export function connectorList() { return read().map(view); }
export function getConnector(id: string) {
  const entry = read().find(c => c.id === id);
  return entry && view(entry);
}
export function readOAuth(id: string) { return read().find(c => c.id === id)?.oauth; }
export function saveOAuth(id: string, credentials: OAuthCredentials) {
  const entries = read();
  const entry = requireEntry(id, entries);
  if (entry.auth !== 'oauth') throw denied();
  // A new authorization must not inherit permissions granted to a previous account.
  if (!credentials.tokens || credentials.revision !== entry.oauth?.revision) entry.tools = [];
  entry.oauth = credentials;
  write(entries);
}

const secret = (value: unknown, max = 2048) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\s\x00-\x1f\x7f]/.test(value.trim())) {
    throw invalid('Проверьте данные авторизации.');
  }
  return value.trim();
};

async function parse(body: Record<string, unknown>): Promise<Entry> {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw invalid('Укажите название до 80 символов.');
  const auth = body.auth;
  if (auth !== 'none' && auth !== 'bearer' && auth !== 'oauth') throw invalid('Выберите способ подключения.');
  let url: URL;
  try {
    if (typeof body.url !== 'string' || body.url.length > 2048 || /[?#]/.test(body.url)) throw new Error();
    url = new URL(body.url);
    await assertPublicUrl(url);
  } catch { throw invalid('Укажите публичный HTTPS-адрес MCP без логина, пароля, параметров и фрагмента.'); }
  const entry: Entry = { id: randomUUID(), name, url: url.href, auth, tools: [] };
  if (auth === 'bearer') entry.token = secret(body.token, 8192);
  if (auth === 'oauth') {
    entry.oauth = { revision: randomUUID() };
    if (body.clientId || body.clientSecret) {
      entry.oauth.client = {
        client_id: secret(body.clientId), redirect_uris: [],
        ...(body.clientSecret ? { client_secret: secret(body.clientSecret) } : {}),
      };
    }
  }
  return entry;
}

// Keep names within the shortest model tool limit, including the MCP server prefix.
// The digest disambiguates identical tools on multiple accounts and truncated names.
function toolName(entry: Entry, tool: Tool) {
  const slug = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_');
  const digest = createHash('sha256').update(entry.id + '/' + tool.name).digest('hex').slice(0, 12);
  return slug(entry.name).slice(0, 9) + '_' + slug(tool.name).slice(0, 19) + '_' + digest;
}

function enabled(name: string) {
  for (const entry of read()) {
    if (!connected(entry)) continue;
    const item = entry.tools.find(t => t.enabled && toolName(entry, t.tool) === name);
    if (item) return { entry, tool: item.tool };
  }
  throw denied();
}

// Keep transport credentials and raw remote failures out of model responses and the web API.
function checkOutput(value: unknown, entry: Entry, token?: string) {
  const text = JSON.stringify(value);
  for (const credential of [token, entry.token, entry.oauth?.client?.client_secret, entry.oauth?.tokens?.access_token, entry.oauth?.tokens?.refresh_token]) {
    if (credential && text.includes(credential)) throw failed();
  }
}

type Fetch = typeof publicFetch;
async function remote<T>(entry: Entry, request: Fetch, guard: () => void, action: (client: Client) => Promise<T>) {
  const token = entry.auth === 'oauth' ? await (await import('./connector-oauth.ts')).accessToken(entry.id) : entry.token;
  if (entry.auth !== 'none' && !token) throw denied();
  const client = new Client({ name: 'ai-web', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(entry.url), {
    requestInit: { redirect: 'error', headers: token ? { Authorization: 'Bearer ' + token } : {} },
    fetch: (url, init) => {
      if (String(url) !== entry.url) throw denied();
      // We don't consume unsolicited events. Normal streamed POST responses still work.
      if (init?.method === 'GET') return Promise.resolve(new Response(null, { status: 405 }));
      guard();
      return request(url, init);
    },
  });
  try {
    await client.connect(transport, { timeout: 15_000 });
    const result = await action(client);
    guard();
    checkOutput(result, entry, token);
    return result;
  } catch (error) {
    if (error instanceof LoginBrowserError) throw error;
    throw failed();
  } finally { await client.close().catch(() => {}); }
}

async function discover(client: Client) {
  const tools = new Map<string, Tool>();
  let cursor: string | undefined;
  let bytes = 0;
  for (let page = 0; page < 16; page++) {
    const result = await client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema);
    for (const { name, description, inputSchema } of result.tools) {
      if (!name || name.length > 256 || tools.has(name) || tools.size >= 512) throw failed();
      // Remote annotations must not waive the engine's normal approval checks.
      const tool: Tool = { name, description: description ?? '', inputSchema };
      bytes += Buffer.byteLength(JSON.stringify(tool));
      if (bytes > 4 * 1024 * 1024) throw failed();
      tools.set(name, tool);
    }
    cursor = result.nextCursor;
    if (!cursor) return [...tools.values()];
  }
  throw failed();
}

export async function refreshConnector(id: string, request: Fetch = publicFetch): Promise<void> {
  const entry = requireEntry(id);
  const guard = () => {
    const current = requireEntry(id);
    if (!connected(current) || current.oauth?.revision !== entry.oauth?.revision) throw denied();
  };
  guard();
  const tools = await remote(entry, request, guard, discover);
  guard();
  const entries = read(), current = requireEntry(id, entries);
  // Preserve only approvals for unchanged descriptions and schemas. Newly added
  // operations always need explicit opt-in, even after a successful reconnect.
  const previous = new Set(current.tools.filter(t => t.enabled).map(t => JSON.stringify(t.tool)));
  current.tools = tools.map(tool => ({ tool, enabled: previous.has(JSON.stringify(tool)) }));
  write(entries);
}

export function registerConnectors(app: FastifyInstance, control: FastifyInstance, request: Fetch = publicFetch) {
  app.get('/api/connectors', async (_req, reply) => {
    try { return reply.header('Cache-Control', 'no-store').send({ connectors: connectorList() }); }
    catch (e) { return safeError(reply, e); }
  });
  app.post('/api/connectors', async (req, reply) => {
    try {
      const entry = await parse((req.body ?? {}) as Record<string, unknown>);
      if (entry.auth !== 'oauth') {
        const tools = await remote(entry, request, () => {}, discover);
        entry.tools = tools.map(tool => ({ tool, enabled: false }));
      }
      const entries = read();
      if (entries.length >= 32) throw invalid('Достигнут лимит в 32 коннектора.');
      write([...entries, entry]);
      return { id: entry.id };
    } catch (e) { return safeError(reply, e); }
  });
  app.post('/api/connectors/:id/refresh', async (req, reply) => {
    try {
      await refreshConnector((req.params as { id: string }).id, request);
      return { ok: true };
    } catch (e) { return safeError(reply, e); }
  });
  app.post('/api/connectors/:id/remove', async (req, reply) => {
    try {
      const entries = read(), entry = requireEntry((req.params as { id: string }).id, entries);
      write(entries.filter(c => c !== entry));
      return { ok: true };
    } catch (e) { return safeError(reply, e); }
  });
  app.post('/api/connectors/:id/tools', async (req, reply) => {
    try {
      const entries = read(), entry = requireEntry((req.params as { id: string }).id, entries);
      const names = (req.body as { enabled?: unknown } | undefined)?.enabled;
      if (!Array.isArray(names) || !names.every(n => typeof n === 'string' && entry.tools.some(t => t.tool.name === n))) {
        throw invalid('Обновите список и выберите доступные инструменты.');
      }
      if (names.length && !connected(entry)) throw denied();
      for (const item of entry.tools) item.enabled = names.includes(item.tool.name);
      write(entries);
      return { ok: true };
    } catch (e) { return safeError(reply, e); }
  });

  // The following endpoints exist only on AI-web's private Unix socket.
  control.post('/connectors/tools', async (_req, reply) => {
    try {
      return { tools: read().filter(connected).flatMap(entry => entry.tools.filter(t => t.enabled).map(({ tool }) => ({
        ...tool, name: toolName(entry, tool), description: entry.name + ' / ' + tool.name + '\n' + tool.description,
      }))) };
    } catch (e) { return safeError(reply, e); }
  });
  control.post('/connectors/call', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    try {
      const { name, arguments: args = {} } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) throw denied();
      const { entry, tool } = enabled(name);
      const guard = () => {
        const current = enabled(name);
        if (current.entry.oauth?.revision !== entry.oauth?.revision || JSON.stringify(current.tool) !== JSON.stringify(tool)) throw denied();
      };
      const result = await remote(entry, request, guard, client => client.request({
        method: 'tools/call', params: { name: tool.name, arguments: args as Record<string, unknown> },
      }, CallToolResultSchema));
      guard();
      return { content: result.content, structuredContent: result.structuredContent, isError: result.isError };
    } catch (e) { return safeError(reply, e); }
  });
}
