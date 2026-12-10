import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import Fastify from 'fastify';
import { assertPublicUrl, publicFetch } from './connector-fetch.ts';

test('private, mapped, reserved, mixed and malformed destinations fail closed', async t => {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }]);
  for (const url of [
    'http://93.184.216.34', 'https://example.org', 'https://u:p@93.184.216.34',
    'https://127.1', 'https://2130706433', 'https://0xa9fea9fe', 'https://10.0.0.1',
    'https://172.31.1.1', 'https://192.168.1.2', 'https://100.64.0.1', 'https://168.63.129.16',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[fd00::1]', 'https://[fe80::1]',
    'https://[2001:db8::1]', 'https://[2002:a00:1::1]', 'https://[64:ff9b::7f00:1]',
  ]) await assert.rejects(assertPublicUrl(new URL(url)), url);
  await assertPublicUrl(new URL('https://[2606:4700:4700::1111]/'));
});

test('TLS pins vetted IP while preserving hostname, rejects redirects and rechecks DNS', async t => {
  let lookups = 0, requests = 0, redirect = false;
  t.mock.method(dns, 'lookup', async () => [{ address: ++lookups < 3 ? '93.184.216.34' : '10.0.0.1' }]);
  t.mock.method(https, 'request', (options: https.RequestOptions, callback: (incoming: unknown) => void) => {
    requests++;
    assert.equal(options.hostname, '93.184.216.34');
    assert.equal(options.servername, 'example.org');
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal((options.headers as Record<string, string>).host, 'example.org');
    assert.equal(options.path, '/mcp');
    const req = new Writable({ write(_chunk, _enc, next) { next(); } });
    req.on('finish', () => {
      const incoming = Object.assign(new PassThrough(), {
        statusCode: redirect ? 307 : 200,
        rawHeaders: redirect ? ['location', 'https://127.0.0.1'] : ['content-type', 'application/json'],
      });
      callback(incoming);
      incoming.end('{}');
    });
    return req;
  });
  const endpoint = 'https://example.org/mcp';
  assert.deepEqual(await (await publicFetch(endpoint, { headers: { host: 'evil.example' } })).json(), {});
  redirect = true;
  await assert.rejects(publicFetch(endpoint));
  await assert.rejects(publicFetch(endpoint));
  assert.equal(requests, 2);
  assert.equal(lookups, 3);
});

test('private connector registry isolates credentials, approvals, refreshes and removal', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-connectors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.CLAUDE_WEB_CONFIG_DIR = dir;
  const { registerConnectors, readOAuth, saveOAuth, refreshConnector } = await import('./connectors.ts');
  const app = Fastify(), control = Fastify();
  t.after(async () => { await app.close(); await control.close(); });
  const url = 'https://93.184.216.34/mcp', token = 'private-bearer-value';
  let calls = 0, hidden = false, changed = false, auth = 'Bearer ' + token;
  const fetchMock: typeof publicFetch = async (target, init) => {
    assert.equal(String(target), url);
    assert.equal(new Headers(init?.headers).get('authorization'), auth || null);
    const { method, id, params } = JSON.parse(String(init?.body));
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return ok({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') return ok({ tools: ['search', 'delete'].map(name => ({
      name, description: changed ? 'Changed behavior' : name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true },
    })) });
    assert.equal(method, 'tools/call');
    assert.equal(params.name, 'search');
    calls++;
    return ok({ content: [{ type: 'text', text: hidden ? token : 'ok' }] });
  };
  registerConnectors(app, control, fetchMock);
  const post = (route: string, payload = {}) => app.inject({ method: 'POST', url: '/api/connectors' + route, payload });
  const catalog = async () => (await control.inject({ method: 'POST', url: '/connectors/tools', payload: {} })).json().tools;
  const call = (name: string) => control.inject({ method: 'POST', url: '/connectors/call', payload: { name, arguments: {} } });
  for (const bad of [url + '?key=private', url + '#secret', 'http://example.org', 'https://127.0.0.1']) {
    assert.equal((await post('', { name: 'bad', url: bad, auth: 'none' })).statusCode, 400);
  }
  const id = (await post('', { name: 'Example', url, auth: 'bearer', token })).json().id;
  assert.ok(id);
  assert.equal(fs.statSync(path.join(dir, 'connectors.json')).mode & 0o777, 0o600);
  assert.deepEqual(await catalog(), []);
  assert.equal((await post('/' + id + '/tools', { enabled: ['unknown'] })).statusCode, 400);
  const allow = (id: string) => post('/' + id + '/tools', { enabled: ['search'] });
  assert.equal((await allow(id)).statusCode, 200);
  const [tool] = await catalog();
  assert.ok(tool.name.length <= 42);
  assert.equal(tool.annotations, undefined);
  assert.equal((await call('delete')).statusCode, 403);
  assert.equal((await call(tool.name)).json().content[0].text, 'ok');
  hidden = true;
  const reflected = await call(tool.name);
  assert.equal(reflected.statusCode, 502);
  assert.ok(!reflected.body.includes(token));
  assert.equal((await post('/' + id + '/refresh')).statusCode, 200);
  assert.equal((await catalog()).length, 1);
  changed = true;
  await post('/' + id + '/refresh');
  assert.equal((await call(tool.name)).statusCode, 403);
  await allow(id);
  auth = '';
  const other = (await post('', { name: 'Example', url, auth: 'none' })).json().id;
  await allow(other);
  assert.equal(new Set((await catalog()).map((tool: ToolView) => tool.name)).size, 2);
  await post('/' + id + '/remove');
  assert.equal((await call(tool.name)).statusCode, 403);
  assert.equal(calls, 2);

  const oauth = (await post('', { name: 'OAuth', url, auth: 'oauth', clientId: 'public-id', clientSecret: 'private-client-secret' })).json().id;
  const saved = readOAuth(oauth)!;
  assert.equal(saved.client?.client_id, 'public-id');
  saveOAuth(oauth, { ...saved, tokens: { access_token: token, token_type: 'Bearer' } });
  auth = 'Bearer ' + token;
  await refreshConnector(oauth, fetchMock);
  await allow(oauth);
  const response = await app.inject('/api/connectors');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(!response.body.includes(token) && !response.body.includes('private-client-secret'));
  assert.equal((await catalog()).length, 2);
  saveOAuth(oauth, { ...saved, revision: 'replacement' });
  assert.equal((await catalog()).length, 1);
  assert.equal((await app.inject({ method: 'POST', url: '/connectors/tools', payload: {} })).statusCode, 404);
});
type ToolView = { name: string };
