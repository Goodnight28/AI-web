import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { LoginBrowser } from './login-browser.ts';
import { validLoginUrl } from './login-browser-runtime.ts';
import { registerLoginBrowserRoutes } from './login-browser-routes.ts';

async function setup(port = 5999, authorizationUrl = 'https://claude.com/oauth/authorize?state=test', available = true) {
  const app = Fastify(); await app.register(websocket);
  const owners = new Set(['owner', 'other']);
  app.addHook('onRequest', async (req, reply) => {
    const owner = String(req.headers['x-owner'] || '');
    if (!owners.has(owner)) return reply.code(401).send({ error: 'unauthorized' });
  });
  const codes: string[] = [];
  const clipboard = { read: async () => '' };
  const manager = new LoginBrowser({ createRuntime: async () => ({
    readClipboard: () => clipboard.read(), port, password: 'testpass', display: ':1234',
    open: async (url, provider) => { if (url.startsWith('https://accounts.google.com/')) assert.equal(validLoginUrl(url, provider), true); },
    close: async () => {},
  }), providers: {
    claude: { begin: async (open) => {
      await open(authorizationUrl);
      return { done: new Promise<void>(() => {}), cancel: async () => {}, submitCode(code: string) { codes.push(code); } };
    } },
    codex: { begin: async () => ({ done: new Promise<void>(() => {}), cancel: async () => {} }) },
    gemini: { begin: async (open, _signal, display) => {
      assert.equal(display, ':1234');
      await open('https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A38001%2Fauth%2Fcallback');
      return { done: new Promise<void>(() => {}), cancel: async () => {} };
    } },
  } });
  registerLoginBrowserRoutes(app, { manager, claude: { status: async () => ({ installed: true, loggedIn: true }), logout: async () => {} }, available: () => ({ available }), owner: (req) => String(req.headers['x-owner']), origins: () => new Set(['http://localhost']), isAlive: (owner) => owners.has(owner), sessionCheckMs: 20 });
  await app.ready();
  const start = async (provider = 'codex') => (await app.inject({ method: 'POST', url: '/api/login-browser', headers: { 'x-owner': 'owner' }, payload: { provider, width: 390, height: 650 } })).json();
  return { app, manager, owners, start, codes, clipboard, close: async () => { await manager.stop(); await app.close(); } };
}

test('browser API hides connections and status from other sessions; validates provider and size', async () => {
  const { app, start, close } = await setup();
  try {
    assert.equal((await app.inject('/api/login-browser')).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/login-browser', headers: { 'x-owner': 'owner' }, payload: { provider: 'evil' } })).statusCode, 400);
    const s = await start(); assert.equal(s.state, 'pending');
    for (const method of ['GET', 'POST'] as const) {
      const url = `/api/login-browser/${s.id}${method === 'POST' ? '/cancel' : ''}`;
      assert.equal((await app.inject({ method, url, headers: { 'x-owner': 'other' } })).statusCode, 404);
    }
    const c = await app.inject({ url: `/api/login-browser/${s.id}/connection`, headers: { 'x-owner': 'owner' } });
    assert.deepEqual(c.json(), { password: 'testpass' });
    const own = (await app.inject({ url: '/api/login-browser', headers: { 'x-owner': 'owner' } })).json();
    assert.equal(own.session.id, s.id);
    const foreign = (await app.inject({ url: '/api/login-browser', headers: { 'x-owner': 'other' } })).json();
    assert.equal(foreign.session, undefined);
    assert.equal((await app.inject({ url: `/api/login-browser/${s.id}/connection`, headers: { 'x-owner': 'other' } })).statusCode, 404);
  } finally { await close(); }
});

test('Gemini opens through the shared browser without a manual authorization link or code submission', async () => {
  const { app, manager, close } = await setup();
  try {
    const headers = { 'x-owner': 'owner' };
    const result = await app.inject({ method: 'POST', url: '/api/login-browser', headers, payload: { provider: 'gemini' } });
    assert.equal(result.statusCode, 200);
    const { id, provider, state } = result.json();
    assert.equal(provider, 'gemini');
    assert.equal(state, 'pending');
    assert.equal(manager.isLoggingIn('gemini'), true);
    assert.equal((await app.inject({ url: `/api/login-browser/${id}/authorization-url`, headers })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: `/api/login-browser/${id}/clipboard-code`, headers })).statusCode, 409);
  } finally { await close(); }
});

test('explicit Claude manual login works without Chromium and exposes the link only to its owner until submission', async () => {
  const url = 'https://claude.com/oauth/authorize?state=test';
  const { app, codes, close } = await setup(5999, url, false);
  const headers = { 'x-owner': 'owner' };
  const other = { 'x-owner': 'other' };
  try {
    const login = await app.inject({ method: 'POST', url: '/api/login-browser', headers, payload: { provider: 'claude', manual: true } });
    assert.equal(login.statusCode, 200);
    const session = login.json();
    assert.equal(session.manual, true);
    assert.equal(session.authorizationUrl, undefined);
    assert.deepEqual((await app.inject({ url: '/api/login-browser', headers })).json().session, session);
    const base = '/api/login-browser/' + session.id;
    const link = (owner = headers) => app.inject({ url: base + '/authorization-url', headers: owner });
    const submit = (code: string, owner = headers) => app.inject({ method: 'POST', url: base + '/code', headers: owner, payload: { code } });
    assert.equal((await app.inject({ url: base + '/connection', headers })).statusCode, 409);
    assert.equal((await link(other)).statusCode, 404);
    assert.equal((await submit('secret', other)).statusCode, 404);
    const redirect = await link();
    assert.equal(redirect.statusCode, 302);
    assert.equal(redirect.headers.location, url);
    assert.equal(redirect.headers['cache-control'], 'no-store');
    assert.equal(redirect.headers['referrer-policy'], 'no-referrer');
    assert.equal((await submit('line\nbreak')).statusCode, 400);
    assert.equal((await submit(' code#test ')).statusCode, 200);
    assert.equal((await app.inject({ url: base, headers })).json().codeSubmitted, true);
    assert.equal((await submit('duplicate')).statusCode, 409);
    assert.equal((await link()).statusCode, 409);
    assert.deepEqual(codes, ['code#test']);
  } finally { await close(); }
});

test('manual Claude login never redirects outside approved hosts or after cancellation', async () => {
  const { app, close } = await setup(5999, 'https://evil.test/');
  const headers = { 'x-owner': 'owner' };
  try {
    const session = (await app.inject({ method: 'POST', url: '/api/login-browser', headers, payload: { provider: 'claude', manual: true } })).json();
    const base = '/api/login-browser/' + session.id;
    const link = () => app.inject({ url: base + '/authorization-url', headers });
    const redirect = await link();
    assert.equal(redirect.statusCode, 502);
    assert.equal(redirect.headers.location, undefined);
    await app.inject({ method: 'POST', url: base + '/cancel', headers });
    assert.equal((await link()).statusCode, 409);
  } finally { await close(); }
});

test('WebSocket rejects wrong Origin and foreign owner before tunneling', async () => {
  const { app, start, close } = await setup();
  try {
    const s = await start();
    await assert.rejects(app.injectWS(`/api/login-browser/${s.id}/ws`, { headers: { 'x-owner': 'owner', origin: 'https://evil.test' } }));
    await assert.rejects(app.injectWS(`/api/login-browser/${s.id}/ws`, { headers: { 'x-owner': 'other', origin: 'http://localhost' } }));
  } finally { await close(); }
});

test('VNC bytes travel only to local endpoint and revoked web sessions are disconnected', async () => {
  const bytes: Buffer[] = [];
  const tcp = net.createServer((s) => { s.write('RFB 003.008\n'); s.on('data', (b) => bytes.push(b)); });
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
  const { app, owners, start, close } = await setup((tcp.address() as net.AddressInfo).port);
  try {
    const s = await start();
    const ws = await app.injectWS(`/api/login-browser/${s.id}/ws`, { headers: { 'x-owner': 'owner', origin: 'http://localhost' } });
    const banner = await new Promise<string>((r) => ws.once('message', (b) => r(b.toString())));
    assert.equal(banner, 'RFB 003.008\n');
    ws.send(Buffer.from('test input'));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(Buffer.concat(bytes).toString(), 'test input');
    const closed = new Promise<number>((r) => ws.once('close', r));
    owners.delete('owner');
    assert.equal(await closed, 4001);
  } finally { await close(); await new Promise<void>((r) => tcp.close(() => r())); }
});

test('VNC output resumes in order after repeated WebSocket congestion', async (t) => {
  const tcp = net.createServer();
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  const { app, start, close } = await setup((tcp.address() as net.AddressInfo).port);
  let remote: net.Socket | undefined;
  let client: WebSocket | undefined;
  try {
    const session = await start();
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const signal = AbortSignal.timeout(5000);
    const connection = once(tcp, 'connection', { signal });
    const upgrade = once(app.server, 'upgrade', { signal });
    client = new WebSocket(`${address.replace('http:', 'ws:')}/api/login-browser/${session.id}/ws`, {
      headers: { 'x-owner': 'owner', origin: 'http://localhost' },
    });
    const [connected, upgraded] = await Promise.all([connection, upgrade, once(client, 'open', { signal })]);
    remote = connected[0] as net.Socket;
    const transport = upgraded[1] as net.Socket;
    const [sender] = app.websocketServer.clients;
    const chunks: Buffer[] = [];
    let received = 0;
    client.on('message', (data: Buffer) => { chunks.push(data); received += data.length; });

    for (let burst = 0; burst < 2; burst++) {
      const frame = randomBytes(12 * 1024 * 1024);
      // Hold writes before they reach the kernel so its socket buffer sizes cannot hide congestion.
      transport.cork();
      try {
        remote.write(frame);
        await t.waitFor(() => assert.ok(sender.bufferedAmount > 2 * 1024 * 1024), { timeout: 5000 });
      } finally {
        transport.uncork();
      }
      await t.waitFor(() => assert.equal(received, frame.length), { timeout: 5000 });
      assert.ok(Buffer.concat(chunks).equals(frame), 'frame bytes arrived in order');
      chunks.length = 0;
      received = 0;
    }
  } finally {
    client?.terminate();
    remote?.destroy();
    await close();
    await new Promise<void>((resolve) => tcp.close(() => resolve()));
  }
});

test('Claude never falls back to an external browser', async () => {
  const { start, close } = await setup(5999, undefined, false);
  try { assert.equal((await start('claude')).error, 'Браузер недоступен'); }
  finally { await close(); }
});

test('only the owner can transfer the VPS clipboard directly to Claude, once', async () => {
  const { app, start, codes, clipboard, close } = await setup();
  try {
    const headers = { 'x-owner': 'owner' };
    const s = await start('claude');
    const base = '/api/login-browser/' + s.id;
    const submit = (owner = headers) => app.inject({ method: 'POST', url: base + '/clipboard-code', headers: owner });
    assert.equal(s.state, 'pending');
    assert.equal(s.authorizationUrl, undefined);
    for (const suffix of ['/authorization-url', '/authorization-link']) {
      assert.equal((await app.inject({ url: base + suffix, headers })).statusCode, 404);
    }
    assert.equal((await app.inject({ method: 'POST', url: base + '/code', headers })).statusCode, 404);
    assert.equal((await submit({ 'x-owner': 'other' })).statusCode, 404);
    assert.equal((await submit()).statusCode, 400);
    clipboard.read = async () => { throw new Error('private'); };
    assert.ok(!(await submit()).body.includes('private'));
    clipboard.read = async () => '  private#state\n';
    assert.deepEqual((await submit()).json(), { ok: true });
    const status = await app.inject({ url: base, headers });
    assert.equal(status.json().codeSubmitted, true);
    assert.ok(!status.body.includes('private'));
    assert.equal((await submit()).statusCode, 409);
    assert.deepEqual(codes, ['private#state']);
  } finally { await close(); }
});

test('cancel during a clipboard read prevents submission', async () => {
  const { app, start, manager, codes, clipboard, close } = await setup();
  try {
    const s = await start('claude');
    clipboard.read = async () => { await manager.cancel(s.id, 'owner'); return 'secret#state'; };
    const result = await app.inject({ method: 'POST', url: '/api/login-browser/' + s.id + '/clipboard-code', headers: { 'x-owner': 'owner' } });
    assert.equal(result.statusCode, 409);
    assert.deepEqual(codes, []);
  } finally { await close(); }
});
