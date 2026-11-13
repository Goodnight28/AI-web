import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { LoginBrowser } from './login-browser.ts';
import { registerLoginBrowserRoutes } from './login-browser-routes.ts';

async function setup(port = 5999, authorizationUrl = 'https://claude.com/oauth/authorize?state=test') {
  const app = Fastify(); await app.register(websocket);
  const owners = new Set(['owner', 'other']);
  app.addHook('onRequest', async (req, reply) => {
    const owner = String(req.headers['x-owner'] || '');
    if (!owners.has(owner)) return reply.code(401).send({ error: 'unauthorized' });
  });
  const manager = new LoginBrowser({ createRuntime: async () => ({ port, password: 'testpass', open: async () => {}, close: async () => {} }), providers: {
    claude: { begin: async (open) => {
      await open(authorizationUrl);
      return { done: new Promise<void>(() => {}), cancel: async () => {} };
    } },
    codex: { begin: async () => ({ done: new Promise<void>(() => {}), cancel: async () => {} }) },
  } });
  registerLoginBrowserRoutes(app, { manager, claude: { status: async () => ({ installed: true, loggedIn: true }), logout: async () => {} }, available: () => ({ available: true }), owner: (req) => String(req.headers['x-owner']), origins: () => new Set(['http://localhost']), isAlive: (owner) => owners.has(owner), sessionCheckMs: 20 });
  await app.ready();
  const start = async () => (await app.inject({ method: 'POST', url: '/api/login-browser', headers: { 'x-owner': 'owner' }, payload: { provider: 'claude', width: 390, height: 650 } })).json();
  return { app, manager, owners, start, close: async () => { await manager.stop(); await app.close(); } };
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

test('WebSocket rejects wrong Origin and foreign owner before tunneling', async () => {
  const { app, start, close } = await setup();
  try {
    const s = await start();
    await assert.rejects(app.injectWS(`/api/login-browser/${s.id}/ws`, { headers: { 'x-owner': 'owner', origin: 'https://evil.test' } }));
    await assert.rejects(app.injectWS(`/api/login-browser/${s.id}/ws`, { headers: { 'x-owner': 'other', origin: 'http://localhost' } }));
  } finally { await close(); }
});

test('Claude authorization redirects only for the owner of a pending login', async () => {
  const { app, start, close } = await setup();
  try {
    const s = await start();
    const url = `/api/login-browser/${s.id}/authorization-url`;
    const headers = { 'x-owner': 'owner' };
    assert.equal(s.authorizationUrl, undefined);
    assert.equal((await app.inject(url)).statusCode, 401);
    assert.equal((await app.inject({ url, headers: { 'x-owner': 'other' } })).statusCode, 404);
    const redirect = await app.inject({ url, headers });
    assert.equal(redirect.statusCode, 302);
    assert.equal(redirect.headers.location, 'https://claude.com/oauth/authorize?state=test');
    assert.equal(redirect.headers['cache-control'], 'no-store');
    assert.equal(redirect.headers['referrer-policy'], 'no-referrer');
    await app.inject({ method: 'POST', url: `/api/login-browser/${s.id}/cancel`, headers });
    assert.equal((await app.inject({ url, headers })).statusCode, 409);
  } finally { await close(); }
});

test('Claude authorization refuses redirects outside the login hosts', async () => {
  const { app, start, close } = await setup(5999, 'https://evil.test/');
  try {
    const s = await start();
    const response = await app.inject({ url: `/api/login-browser/${s.id}/authorization-url`, headers: { 'x-owner': 'owner' } });
    assert.equal(response.statusCode, 502);
    assert.equal(response.headers.location, undefined);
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
