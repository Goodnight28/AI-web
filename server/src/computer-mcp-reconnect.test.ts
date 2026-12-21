import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { LocalMcps, type LocalMcpConfig } from './computer/mcp.ts';
import type { ComputerBinding } from './computer/protocol.ts';

const binding = (): ComputerBinding => ({ id: randomUUID(), computerId: 'mac', rootId: 'root', cwd: '/tmp', mcpIds: [] });
const text = (result: any) => result.content[0].text;

/** A desktop app's HTTP MCP that forgets its sessions on restart, answering like Holst. */
async function desktopApp(status: number) {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const counts = { initialize: 0, calls: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const id = req.headers['mcp-session-id'];
    if (typeof id === 'string') {
      const transport = sessions.get(id);
      if (transport) return transport.handleRequest(req, res, body);
      res.writeHead(status, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Unknown or expired Holst MCP session.' }, id: null }));
    }
    counts.initialize++;
    const mcp = new Server({ name: 'desktop-app', version: '1' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'count', inputSchema: { type: 'object' } }] }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name !== 'count') throw new Error('Unknown tool');
      return { content: [{ type: 'text', text: String(++counts.calls) }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: (session) => { sessions.set(session, transport); } });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}/mcp`, counts,
    restart: async () => { const open = [...sessions.values()]; sessions.clear(); await Promise.all(open.map((transport) => transport.close())); },
    close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); },
  };
}

for (const status of [404, 400]) test(`HTTP MCP reconnects once after the desktop app forgets the session (HTTP ${status})`, async () => {
  const app = await desktopApp(status);
  const config: LocalMcpConfig = { id: 'holst', name: 'holst', source: 'Codex', enabled: true, url: app.url };
  const mcps = new LocalMcps(() => [config], () => ({}), async () => ({ action: 'decline' }));
  const chat = binding();
  try {
    assert.equal((await mcps.check(config, chat)).tools.length, 1);
    assert.equal(text(await mcps.call(config.id, 'count', {}, chat)), '1');
    await app.restart();
    assert.equal(text(await mcps.call(config.id, 'count', {}, chat)), '2');
    assert.equal(app.counts.initialize, 2);
    await app.restart();
    assert.equal((await mcps.check(config, chat)).error, undefined);
    assert.equal(app.counts.initialize, 3);
    // Errors from a live session are returned as is, without a new session or a repeated call.
    await assert.rejects(mcps.call(config.id, 'missing', {}, chat));
    assert.equal(app.counts.initialize, 3);
    assert.equal(app.counts.calls, 2);
  } finally { await mcps.close(); await app.close(); }
});

test('stdio MCP starts again after its process exits instead of failing with "Not connected"', async () => {
  const directory = await fs.mkdtemp('/tmp/aiwc-reconnect-');
  const log = path.join(directory, 'starts');
  const wrapper = path.join(directory, 'wrapper.mjs');
  const fixture = pathToFileURL(path.join(import.meta.dirname, 'computer/fixtures/mcp.ts')).href;
  await fs.writeFile(wrapper, `import fs from 'node:fs/promises';await fs.appendFile(${JSON.stringify(log)},process.pid+'\\n');await import(${JSON.stringify(fixture)});`);
  const config: LocalMcpConfig = { id: 'fixture', name: 'Fixture', source: 'test', enabled: true, command: process.execPath, args: [wrapper] };
  const mcps = new LocalMcps(() => [config], () => process.env, async () => ({ action: 'decline' }));
  const chat = binding();
  const starts = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').map(Number);
  try {
    assert.equal(text(await mcps.call(config.id, 'echo', { text: 'first' }, chat)), 'first');
    const [pid] = await starts();
    process.kill(pid);
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(text(await mcps.call(config.id, 'echo', { text: 'second' }, chat)), 'second');
    assert.equal((await starts()).length, 2);
  } finally { await mcps.close(); await fs.rm(directory, { recursive: true, force: true }); }
});
