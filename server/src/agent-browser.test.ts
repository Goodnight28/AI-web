import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { AgentBrowser, registerAgentBrowserControl, registerAgentBrowserRoutes } from './agent-browser.ts';
import { DevToolsPipe } from './browser-devtools.ts';

const CHAT = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

test('Chromium debugging pipe matches fragmented responses, then rejects pending commands on close', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const pipe = new DevToolsPipe(input, output);
  const sent: unknown[] = [];
  input.setEncoding('utf8').on('data', (chunk: string) => sent.push(JSON.parse(chunk.slice(0, -1))));
  const first = pipe.request('Browser.getVersion');
  const second = pipe.request('Runtime.evaluate', { expression: 'document.title' }, 'tab');
  output.write('{"id":2,"result":{"value":');
  output.write('"Страница"}}\0{"method":"Target.targetCreated","params":{}}\0');
  output.write('{"id":1,"result":{"product":"Chromium"}}\0');
  assert.deepEqual(await second, { value: 'Страница' });
  assert.deepEqual(await first, { product: 'Chromium' });
  assert.deepEqual(sent, [
    { id: 1, method: 'Browser.getVersion', params: {} },
    { id: 2, method: 'Runtime.evaluate', params: { expression: 'document.title' }, sessionId: 'tab' },
  ]);
  const pending = pipe.request('Page.reload', {}, 'tab');
  pipe.close();
  await assert.rejects(pending, /закрыта/);
});

test('isolated browser stays attached to one chat and exposes only its view after web authentication', async (t) => {
  const calls: { method: string; params?: Record<string, unknown>; sessionId?: string }[] = [];
  const opened: string[] = [];
  let closed = 0;
  const manager = new AgentBrowser(async () => ({
    port: 40000, password: 'temporary',
    open: async (url) => { opened.push(url); },
    close: async () => { closed++; },
    devtools: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'page1' }] };
      if (method === 'Target.attachToTarget') return { sessionId: 'debug-tab' };
      if (method === 'Runtime.evaluate') return { result: { value: 'Title' } };
      return {};
    },
  }));
  const control = Fastify();
  const app = Fastify();
  await app.register(websocket);
  t.after(async () => { await manager.stop(); await app.close(); await control.close(); });
  registerAgentBrowserControl(control, {
    manager, available: () => ({ available: true }),
    chatExists: (id) => [CHAT, OTHER].includes(id),
    chats: () => [{ id: CHAT, cwd: '/projects/one', engine: 'claude' }, { id: OTHER, cwd: '/projects/two', engine: 'codex' }],
  });
  registerAgentBrowserRoutes(app, {
    manager, available: () => ({ available: true }), owner: (req) => String(req.headers['x-session'] || ''),
    origins: () => new Set(['https://ai.example']), isAlive: (owner) => owner === 'owner',
  });
  const post = (id: string, action: string, payload: object) => control.inject({ method: 'POST', url: `/api/agent-browser/${id}/${action}`, payload });
  assert.deepEqual((await control.inject('/api/agent-browser/chats?cwd=%2Fprojects%2Fone%2Fsrc')).json(), {
    chats: [{ id: CHAT, cwd: '/projects/one', engine: 'claude' }],
  });
  assert.equal((await post(CHAT, 'open', { url: 'file:///etc/passwd' })).statusCode, 400);
  assert.equal((await post(CHAT, 'open', { url: 'https://example.com' })).statusCode, 200);
  assert.deepEqual(opened, ['https://example.com/']);
  assert.equal((await post(OTHER, 'open', {})).statusCode, 409);
  assert.equal((await post(CHAT, 'cdp', { method: 'Browser.close' })).statusCode, 400);
  assert.deepEqual((await post(CHAT, 'cdp', { method: 'Runtime.evaluate', params: { expression: 'document.title' } })).json(), {
    result: { value: 'Title' },
  });
  assert.deepEqual(calls.at(-1), {
    method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true, awaitPromise: true }, sessionId: 'debug-tab',
  });
  const web = (id: string, suffix: string, owner = 'owner') => app.inject({
    url: `/api/sessions/${id}/browser${suffix}`, headers: { 'x-session': owner },
  });
  assert.equal((await web(CHAT, '')).json().active, true);
  assert.equal((await web(OTHER, '')).json().active, false);
  assert.equal((await web(CHAT, '/connection', 'expired')).statusCode, 401);
  assert.equal((await web(OTHER, '/connection')).statusCode, 404);
  assert.deepEqual((await web(CHAT, '/connection')).json(), { password: 'temporary' });
  assert.equal((await post(CHAT, 'close', {})).statusCode, 200);
  assert.equal(closed, 1);
  assert.equal((await web(CHAT, '')).json().active, false);
});
