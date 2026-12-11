import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import net from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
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

const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECOND = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

test('takeover drains agent commands, denies other windows and stops the input channel before agent operations resume', async t => {
  const running = gate(), finishCommand = gate(), releasing = gate(), finishRelease = gate();
  let starts = 0, closed = 0;
  let alive = true;
  const manager = new AgentBrowser(async () => ({
    port: 40000, password: 'viewer', open: async () => {}, close: async () => {},
    devtools: async method => {
      if (method === 'Target.getTargets') { running.open(); await finishCommand.wait; }
      return {};
    },
    controlConnection: async () => {
      starts++;
      return { port: 40001, password: 'writer', close: async () => { closed++; releasing.open(); await finishRelease.wait; } };
    },
  }));
  t.after(() => manager.stop());
  await manager.open(CHAT);
  const started = manager.command(CHAT, 'Target.getTargets');
  await running.wait;
  const take = manager.takeControl(CHAT, 'owner', CLIENT, () => alive);
  const duplicate = manager.takeControl(CHAT, 'owner', CLIENT, () => alive);
  assert.equal(manager.controlMode(CHAT), 'human');
  assert.equal(starts, 0);
  await assert.rejects(manager.open(CHAT), { status: 409 });
  await assert.rejects(manager.command(CHAT, 'Page.reload'), { status: 409 });
  await assert.rejects(manager.end(CHAT), { status: 409 });
  finishCommand.open();
  await Promise.all([started, take, duplicate]);
  assert.equal(starts, 1);
  assert.equal(manager.connection(CHAT).password, 'viewer');
  assert.equal(manager.controller(CHAT, 'owner', CLIENT).password, 'writer');
  assert.throws(() => manager.controller(CHAT, 'other', CLIENT), { status: 409 });
  assert.throws(() => manager.controller(CHAT, 'owner', SECOND), { status: 409 });
  await assert.rejects(manager.takeControl(CHAT, 'other', CLIENT, () => true), { status: 409 });
  await assert.rejects(manager.releaseControl(CHAT, 'owner', SECOND), { status: 409 });
  const firstSocket = manager.connectControl(CHAT, 'owner', CLIENT);
  assert.throws(() => manager.connectControl(CHAT, 'owner', CLIENT), { status: 409 });
  firstSocket.validate();
  firstSocket.onPong();

  const release = manager.releaseControl(CHAT, 'owner', CLIENT);
  await releasing.wait;
  assert.throws(() => firstSocket.validate(), { status: 409 });
  await assert.rejects(manager.command(CHAT, 'Target.getTargets'), { status: 409 });
  finishRelease.open(); await release;
  assert.equal(manager.controlMode(CHAT), 'agent');
  await manager.command(CHAT, 'Target.getTargets');

  // A stale WS from a previous lease of the very same owner and client may
  // finish closing after a new lease has already been attached.
  await manager.takeControl(CHAT, 'owner', CLIENT, () => alive);
  const next = manager.connectControl(CHAT, 'owner', CLIENT);
  firstSocket.onDisconnect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, 1);
  next.validate();
  alive = false;
  assert.throws(() => next.validate());
  next.onDisconnect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, 2);
  assert.equal(manager.controlMode(CHAT), 'agent');
});

test('release during allocation revokes the new input channel without granting it', async t => {
  const starting = gate(), ready = gate();
  let closed = 0;
  const manager = new AgentBrowser(async () => ({
    port: 40000, password: 'viewer', open: async () => {}, close: async () => {}, devtools: async () => ({}),
    controlConnection: async () => {
      starting.open(); await ready.wait;
      return { port: 40001, password: 'writer', close: async () => { closed++; } };
    },
  }));
  t.after(() => manager.stop());
  await manager.open(CHAT);
  const takeover = assert.rejects(manager.takeControl(CHAT, 'owner', CLIENT, () => true), { status: 409 });
  await starting.wait;
  const released = manager.releaseControl(CHAT, 'owner', CLIENT);
  await assert.rejects(manager.command(CHAT, 'Target.getTargets'), { status: 409 });
  ready.open();
  await Promise.all([takeover, released]);
  assert.equal(closed, 1);
  await manager.command(CHAT, 'Target.getTargets');
});

test('an abandoned lease expires and a revoked login releases promptly without closing Chromium', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1 });
  let closed = 0, alive = true;
  const manager = new AgentBrowser(async () => ({
    port: 40000, password: 'viewer', open: async () => {}, close: async () => {}, devtools: async () => ({}),
    controlConnection: async () => ({ port: 40001, password: 'writer', close: async () => { closed++; } }),
  }), 5000, 40);
  t.after(() => manager.stop());
  await manager.open(CHAT);
  await manager.takeControl(CHAT, 'owner', CLIENT, () => alive);
  t.mock.timers.tick(41);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.controlMode(CHAT), 'agent');
  await manager.takeControl(CHAT, 'owner', CLIENT, () => alive);
  const socket = manager.connectControl(CHAT, 'owner', CLIENT);
  t.mock.timers.tick(30);
  socket.onPong();
  t.mock.timers.tick(12);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.controlMode(CHAT), 'human');
  alive = false;
  t.mock.timers.tick(40);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, 2);
  assert.equal(manager.active(CHAT), true);
  assert.equal(manager.controlMode(CHAT), 'agent');
});

test('authenticated control routes grant one viewer a separate endpoint, enforce origin, and revoke it on logout', { timeout: 5000 }, async t => {
  const writeReceived = gate(), endpointClosed = gate();
  let writers = 0;
  const tcp = net.createServer(socket => {
    writers++;
    socket.on('data', data => { if (data.toString() === 'controller-input') writeReceived.open(); });
  });
  const listening = once(tcp, 'listening'); tcp.listen(0, '127.0.0.1'); await listening;
  const manager = new AgentBrowser(async () => ({
    port: 40000, password: 'viewer', open: async () => {}, close: async () => {}, devtools: async () => ({}),
    controlConnection: async () => ({
      port: (tcp.address() as net.AddressInfo).port, password: 'separate', close: async () => { endpointClosed.open(); },
    }),
  }));
  const app = Fastify();
  await app.register(websocket);
  const owners = new Set(['A', 'B']);
  registerAgentBrowserRoutes(app, {
    manager, available: () => ({ available: true }), owner: req => String(req.headers['x-session'] ?? ''),
    isAlive: owner => owners.has(owner), origins: () => new Set(['https://ai.example']), sessionCheckMs: 20,
  });
  const base = '/api/sessions/' + CHAT + '/browser';
  const route = (suffix: string, method: 'GET' | 'POST' = 'GET', owner = 'A') =>
    app.inject({ method, url: base + suffix, headers: { 'x-session': owner } });
  const control = '/control/' + CLIENT;
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const ws = async (suffix: string, owner: string, origin = 'https://ai.example') => {
    const client = new WebSocket(address.replace(/^http/, 'ws') + base + suffix + '/ws', { headers: { 'x-session': owner, origin } });
    await once(client, 'open');
    return client;
  };
  t.after(async () => { await manager.stop(); await app.close(); await new Promise<void>(resolve => tcp.close(() => resolve())); });
  await manager.open(CHAT);
  assert.equal((await route('')).json().control, 'agent');
  assert.equal((await route('/control/invalid/take', 'POST')).statusCode, 400);
  assert.equal((await route(control + '/take', 'POST', 'expired')).statusCode, 401);
  assert.equal((await route(control + '/take', 'POST')).statusCode, 200);
  assert.deepEqual((await route('')).json(), { available: true, active: true, control: 'human' });
  assert.deepEqual((await route('/connection', 'GET', 'B')).json(), { password: 'viewer' });
  assert.deepEqual((await route(control + '/connection')).json(), { password: 'separate' });
  assert.equal((await route('/control/' + SECOND + '/connection')).statusCode, 409);
  assert.equal((await route(control + '/connection', 'GET', 'B')).statusCode, 409);
  assert.equal((await route(control + '/release', 'POST', 'B')).statusCode, 409);
  await assert.rejects(ws(control, 'B'));
  await assert.rejects(ws('/control/' + SECOND, 'A'));
  await assert.rejects(ws(control, 'A', 'https://elsewhere.test'));
  assert.equal(writers, 0);
  const socket = await ws(control, 'A');
  try {
    socket.send('controller-input'); await writeReceived.wait;
    assert.equal(writers, 1);
    const disconnected = once(socket, 'close');
    owners.delete('A');
    await Promise.all([disconnected, endpointClosed.wait]);
    assert.equal((await route('', 'GET', 'B')).json().control, 'agent');
    assert.equal((await route(control + '/connection')).statusCode, 401);
    await manager.command(CHAT, 'Target.getTargets');
  } finally { socket.terminate(); }
});

test('after a handoff, page commands follow foreground focus and detach temporary observation sessions', async t => {
  const calls: string[] = [];
  let pages = ['old'];
  let visible = ['old'];
  let focused = 'old';
  let disappearsOnProbe = '';
  let nextSession = 0;
  const attached = new Map<string, string>();
  const manager = new AgentBrowser(async () => ({
    port: 40000, password: 'viewer', open: async () => {}, close: async () => {},
    controlConnection: async () => ({ port: 40001, password: 'writer', close: async () => {} }),
    devtools: async (method, params, sessionId) => {
      const target = attached.get(sessionId ?? '');
      calls.push(method);
      if (method === 'Target.getTargets') return { targetInfos: pages.map(targetId => ({ type: 'page', targetId })) };
      if (method === 'Target.attachToTarget') {
        const targetId = String(params?.targetId);
        assert.ok(pages.includes(targetId));
        const id = 'session-' + (++nextSession);
        attached.set(id, targetId);
        return { sessionId: id };
      }
      if (method === 'Target.detachFromTarget') attached.delete(String(params?.sessionId));
      if (method === 'Runtime.evaluate') {
        assert.match(String(params?.expression), /document\.visibilityState/);
        assert.match(String(params?.expression), /document\.hasFocus\(\)/);
        if (target === disappearsOnProbe) {
          pages = pages.filter(id => id !== target); throw Error('Target closed');
        }
        return { result: { value: { visible: visible.includes(target!), focused: focused === target } } };
      }
      if (method === 'Page.getNavigationHistory') return { target };
      return {};
    },
  }));
  t.after(() => manager.stop());
  const history = () => manager.command(CHAT, 'Page.getNavigationHistory');
  const handoff = async () => {
    await manager.takeControl(CHAT, 'owner', CLIENT, () => true);
    await manager.releaseControl(CHAT, 'owner', CLIENT);
    calls.length = 0;
  };
  await manager.open(CHAT);
  assert.deepEqual(await history(), { target: 'old' });
  pages = ['old', 'second-window', 'new'];
  visible = ['second-window', 'new']; focused = 'new';
  await handoff();
  await manager.command(CHAT, 'Target.getTargets');
  assert.deepEqual(await history(), { target: 'new' });
  assert.deepEqual([...attached.values()], ['new']);
  calls.length = 0;
  assert.deepEqual(await history(), { target: 'new' });
  assert.deepEqual(calls, ['Page.getNavigationHistory']);

  // Focus can sit in the omnibox while only one page remains visible.
  visible = ['old']; focused = '';
  await handoff();
  assert.deepEqual(await history(), { target: 'old' });

  // One candidate closes during observation. A fresh snapshot can safely
  // select the sole surviving page without replaying a page operation.
  pages = ['second-window', 'new']; visible = ['new']; disappearsOnProbe = 'second-window';
  await handoff();
  assert.deepEqual(await history(), { target: 'new' });
  assert.deepEqual([...attached.values()], ['new']);

  await handoff();
  assert.deepEqual(await history(), { target: 'new' });
  assert.deepEqual(calls, ['Target.getTargets', 'Page.getNavigationHistory']);

  pages = ['new', 'old']; visible = ['new']; focused = 'new';
  await handoff();
  await manager.command(CHAT, 'Target.activateTarget', { targetId: 'old' });
  assert.deepEqual(await history(), { target: 'old' });
  assert.equal(calls.includes('Runtime.evaluate'), false);
  assert.deepEqual([...attached.values()], ['old']);
});
