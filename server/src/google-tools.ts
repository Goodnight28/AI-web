import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ListToolsResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { googleAccessToken, googleStatus } from './google-auth.ts';
import { createSpreadsheet, createSpreadsheetFile, readSheets, sheetsError, updateDescription, validateSheetUpdate, writeSheets } from './google-sheets.ts';
import { LoginBrowserError } from './login-browser.ts';

const endpoints = {
  drive: 'https://drivemcp.googleapis.com/mcp/v1',
  docs: 'https://docsmcp.googleapis.com/mcp/v1',
  sheets: 'https://sheetsmcp.googleapis.com/mcp/v1',
};
type Service = keyof typeof endpoints;
const readTools = { drive: ['search_files', 'list_recent_files', 'get_file_metadata', 'read_file_content'], docs: ['read_doc'], sheets: readSheets };
const createDoc: Tool = {
  name: 'create_doc', description: 'Create a blank Google Doc in My Drive. Use update_doc with the returned documentId to add content.',
  inputSchema: { type: 'object', properties: { title: { type: 'string', minLength: 1 } }, required: ['title'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};
const unavailable = () => new LoginBrowserError(403, 'Проверьте подключение Google и права доступа в разделе «Коннекторы».');
const failed = () => new LoginBrowserError(502, 'Google не выполнил запрос. Проверьте доступ к файлу, разрешения и включённые API Drive и Docs.');
const supports = (service: Service, name: string, write: boolean) =>
  readTools[service].includes(name) || (service === 'docs' && write && name === 'update_doc')
    || (service === 'sheets' && writeSheets.includes(name));

// The remote schema is useful for editing structured documents. Only forward explicitly
// supported operations, even if Google later advertises sharing or deletion tools.
async function remote<T>(service: Service, token: string, action: (client: Client) => Promise<T>, guard = () => {}, deadline?: AbortSignal) {
  const url = endpoints[service];
  const client = new Client({ name: 'ai-web', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    fetch: (input, init) => {
      if (String(input) !== url) throw unavailable();
      // Workspace services are stateless. No unsolicited event stream is needed.
      if (init?.method === 'GET') return Promise.resolve(new Response(null, { status: 405 }));
      guard();
      const timeout = deadline ?? AbortSignal.timeout(30_000);
      return fetch(input, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    },
  });
  try {
    await client.connect(transport, { timeout: 15_000 });
    const result = await action(client);
    if (JSON.stringify(result).includes(token)) throw failed();
    return result;
  } catch { throw service === 'sheets' ? sheetsError() : failed(); }
  finally { await client.close().catch(() => {}); }
}

function discover(service: Service, token: string, write: boolean, guard?: () => void) {
  return remote(service, token, async client => {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema);
      for (const tool of result.tools) {
        if (supports(service, tool.name, write)) tools.push({
          name: tool.name, description: service === 'sheets' && tool.name === 'update_spreadsheet' ? updateDescription : tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: readTools[service].includes(tool.name) },
        });
      }
      cursor = result.nextCursor;
      if (!cursor) return tools;
    }
    throw failed();
  }, guard, AbortSignal.timeout(20_000));
}

async function list(token: string, write: boolean, guard?: () => void) {
  const groups = await Promise.all((['drive', 'docs'] as const).map(service => discover(service, token, write, guard)));
  const tools = groups.flat();
  for (const required of ['search_files', 'read_file_content', 'read_doc', ...(write ? ['update_doc'] : [])]) {
    if (!tools.some(t => t.name === required)) throw failed();
  }
  if (write) tools.push(createDoc);
  return { tools };
}

export async function verifyGoogleMcp(token: string, write: boolean) {
  await list(token, write);
}

// Docs MCP provides read_doc and update_doc. The official Docs API creates a blank
// document with the same documents scope, without granting write access to Drive.
async function create(token: string, args: Record<string, unknown>) {
  if (typeof args.title !== 'string' || !args.title.trim() || Object.keys(args).length !== 1) {
    throw new LoginBrowserError(400, 'Укажите только название документа в поле title.');
  }
  const response = await fetch('https://docs.googleapis.com/v1/documents?fields=documentId,title', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: args.title }), redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw failed();
  const { documentId } = await response.json() as { documentId?: string };
  if (!documentId || !/^[\w-]+$/.test(documentId) || documentId.includes(token)) throw failed();
  return { content: [{ type: 'text', text: JSON.stringify({ documentId, url: 'https://docs.google.com/document/d/' + documentId + '/edit' }) }] };
}

// Register only on the private Unix control socket. The stdio children never receive OAuth credentials.
export function registerGoogleControl(control: FastifyInstance, status: () => { connected: boolean; write: boolean; sheets?: boolean } = googleStatus, access = googleAccessToken) {
  const check = (write: boolean, sheets = false) => {
    const current = status();
    if (!current.connected || (write && !current.write) || (sheets && current.sheets !== true)) throw unavailable();
    return current;
  };
  const error = (e: unknown) => e instanceof LoginBrowserError ? e : failed();
  control.post('/google/tools', async (_req, reply) => {
    try {
      if (!status().connected) return { tools: [] };
      const { write, sheets } = check(false);
      const token = await access();
      check(write, sheets);
      // Discover in parallel so a temporary Sheets outage does not hide Drive or Docs.
      const [result, sheetTools] = await Promise.all([
        list(token, write, () => check(write)),
        sheets ? discover('sheets', token, false, () => check(false, true)).catch(() => []) : [],
      ]);
      if (check(write).sheets && sheets) result.tools.push(...sheetTools, createSpreadsheet);
      return result;
    } catch (e) { return reply.code(error(e).status).send({ error: error(e).message }); }
  });
  control.post('/google/call', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    try {
      const { name, arguments: args } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) throw unavailable();
      const write = name === 'create_doc' || name === 'update_doc';
      const service = (['drive', 'docs', 'sheets'] as const).find(s => supports(s, name, write));
      const sheets = service === 'sheets' || name === createSpreadsheet.name;
      if (!service && !sheets && name !== 'create_doc') throw unavailable();
      check(write, sheets);
      if (service === 'sheets' && name === 'update_spreadsheet') validateSheetUpdate(args as Record<string, unknown>);
      const token = await access();
      check(write, sheets);
      if (name === createSpreadsheet.name) {
        const result = await createSpreadsheetFile(token, args as Record<string, unknown>);
        check(false, true);
        return result;
      }
      if (!service) return await create(token, args as Record<string, unknown>);
      const result = await remote(service, token, client => client.request({
        method: 'tools/call', params: { name, arguments: args as Record<string, unknown> },
      }, CallToolResultSchema), () => check(write, sheets));
      check(write, sheets);
      if (result.isError) throw sheets ? sheetsError() : failed();
      return { content: result.content, structuredContent: result.structuredContent };
    } catch (e) { return reply.code(error(e).status).send({ error: error(e).message }); }
  });
}
