import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Fastify from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const token = 'private-test-bearer';
const drive = 'https://drivemcp.googleapis.com/mcp/v1';
const docs = 'https://docsmcp.googleapis.com/mcp/v1';
const create = 'https://docs.googleapis.com/v1/documents?fields=documentId,title';

test('all three engines use the VPS socket and Google permissions are checked on every call', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-g-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.CLAUDE_WEB_CONFIG_DIR = process.env.CLAUDE_WEB_DATA_DIR = dir;
  const { registerGoogleControl, verifyGoogleMcp } = await import('./google-tools.ts');
  const { claudeComputerOptions, withConnectorConfig, withComputerConfig, geminiComputerServers } = await import('./computer/config.ts');
  const file = path.join(dir, 'google-workspace.json');
  const grant = (write: boolean) => fs.writeFileSync(file, JSON.stringify({
    id: 'test', secret: 'client-secret', revision: 'one',
    grant: { access: token, refresh: 'refresh', expires: Date.now() + 600_000, write },
  }), { mode: 0o600 });
  assert.equal(withComputerConfig(undefined, undefined), undefined);
  const config = claudeComputerOptions(undefined).mcpServers!.aiweb!;
  assert.ok(!JSON.stringify(config).includes(token));
  assert.deepEqual(withConnectorConfig(undefined)!['mcp_servers.aiweb'], config);
  assert.equal(withComputerConfig(undefined, undefined), undefined); // legacy Mac Codex host
  assert.deepEqual(geminiComputerServers(undefined), [{ name: 'aiweb', ...config, env: [] }]);
  assert.ok(claudeComputerOptions('mac').mcpServers!.computer);
  assert.equal(geminiComputerServers('mac').length, 2);
  assert.ok(withComputerConfig('mac', withConnectorConfig({}))!['mcp_servers.computer']);

  const calls: string[] = [];
  let leak = false, missing = false;
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    const url = String(input);
    assert.ok([drive, docs, create].includes(url));
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
    const { id, method, params, title } = JSON.parse(String(init.body));
    if (url === create) {
      calls.push('create:' + title);
      return Response.json({ documentId: 'new-id' });
    }
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return ok({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') {
      const names = url === drive ? ['search_files', 'read_file_content', 'trash_file'] : missing ? ['read_doc'] : ['read_doc', 'update_doc'];
      return ok({ tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) });
    }
    assert.equal(method, 'tools/call');
    calls.push(url + '/' + params.name);
    return ok({ content: [{ type: 'text', text: leak ? token : 'document' }] });
  });
  await verifyGoogleMcp(token, true);
  missing = true;
  await assert.rejects(verifyGoogleMcp(token, true));
  missing = false;
  const app = Fastify();
  registerGoogleControl(app);
  await app.listen({ path: path.join(dir, 'control.sock') });
  t.after(() => app.close());
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport(config));
  const names = async () => (await client.listTools()).tools.map(t => t.name).sort();
  const call = (name: string, args = {}) => client.callTool({ name: 'google_' + name, arguments: args });
  // This same MCP session predates the grant, upgrade and disconnect.
  assert.deepEqual(await names(), ['call_connector', 'list_connectors']);
  grant(false);
  const live = await client.callTool({ name: 'list_connectors', arguments: {} });
  assert.match(JSON.stringify(live), /google_read_doc/);
  const oldChat = (name: string) => client.callTool({ name: 'call_connector', arguments: { name, arguments: {} } });
  assert.equal((await oldChat('google_update_doc')).isError, true);
  assert.deepEqual(await names(), ['call_connector', 'google_read_doc', 'google_read_file_content', 'google_search_files', 'list_connectors']);
  assert.equal((await call('trash_file')).isError, true);
  assert.equal((await call('update_doc')).isError, true);
  assert.equal((await call('create_doc', { title: 'test' })).isError, true);
  assert.deepEqual(calls, []);
  assert.deepEqual((await call('search_files')).content, [{ type: 'text', text: 'document' }]);
  grant(true);
  assert.deepEqual(await names(), ['call_connector', 'google_create_doc', 'google_read_doc', 'google_read_file_content', 'google_search_files', 'google_update_doc', 'list_connectors']);
  assert.ok(!(await oldChat('google_update_doc')).isError);
  assert.match(JSON.stringify(await call('create_doc', { title: 'test' })), /new-id/);
  assert.equal((await call('create_doc', { title: 'test', extra: true })).isError, true);
  assert.deepEqual(calls, [drive + '/search_files', docs + '/update_doc', 'create:test']);
  leak = true;
  const result = await call('read_doc');
  assert.equal(result.isError, true);
  assert.ok(!JSON.stringify(result).includes(token));
  fs.unlinkSync(file);
  assert.equal((await call('read_doc')).isError, true);
  assert.equal((await oldChat('google_update_doc')).isError, true);
});
