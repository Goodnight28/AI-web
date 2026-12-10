import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import type { BrowserSize } from './login-browser.ts';
import { registerWorkBrowserRoutes, WorkBrowser } from './work-browser.ts';

test('only the owning live session can open a web address or prepare a text paste', async (t) => {
  const app = Fastify();
  await app.register(websocket);
  const owners = new Set(['owner', 'other']);
  const opened: string[] = [];
  const pasted: string[] = [];
  let failNavigation = false;
  const manager = new WorkBrowser(async () => ({
    port: 5999, password: 'testpass', open: async () => {}, close: async () => {},
    navigate: async (url) => {
      if (failNavigation) throw new Error('private address: ' + url);
      opened.push(url);
    },
    setClipboard: async (text) => { pasted.push(text); },
  }), (owner) => owners.has(owner));
  registerWorkBrowserRoutes(app, {
    manager, available: () => ({ available: true }), owner: (req) => String(req.headers['x-owner']),
    origins: () => new Set(['http://localhost']), isAlive: (owner) => owners.has(owner),
  });
  t.after(async () => { await manager.stop(); await app.close(); });
  const { id } = await manager.start('owner', {});
  const post = (action: string, body: Record<string, unknown>, owner = 'owner') => app.inject({
    method: 'POST', url: `/api/work-browser/${id}/${action}`, payload: body, headers: { 'x-owner': owner },
  });
  const full = 'https://example.org/callback?state=a%252Fb&url=https%3A%2F%2Fsite.test%2Fa#finish';
  const text = '👋 Привет\t🌏!\n第二行\r\n';
  assert.equal((await post('navigate', { url: full }, 'other')).statusCode, 404);
  assert.equal((await post('paste', { text }, 'other')).statusCode, 404);
  for (const url of ['ftp://host.test', 'file:///tmp/file', 'javascript:alert(1)', 'http:///bad', '--disable-security',
    'https://example.org/\nsecret', 'https://example.org:\\evil', 'invalid text', {}, null]) {
    assert.equal((await post('navigate', { url })).statusCode, 400);
  }
  for (const url of [full, 'example.org:8443/path?a=%2f', 'http://localhost:8080/?x=1']) {
    assert.deepEqual((await post('navigate', { url })).json(), { ok: true });
  }
  assert.deepEqual(opened, [full, 'https://example.org:8443/path?a=%2f', 'http://localhost:8080/?x=1']);
  failNavigation = true;
  const failure = await post('navigate', { url: full });
  assert.equal(failure.statusCode, 502);
  assert.ok(!failure.body.includes('state='));
  assert.equal((await post('paste', { text: '' })).statusCode, 400);
  assert.equal((await post('paste', { text: '📝'.repeat(65537) })).statusCode, 413);
  assert.deepEqual((await post('paste', { text })).json(), { ok: true });
  owners.delete('owner');
  assert.equal((await post('navigate', { url: full })).statusCode, 409);
  assert.equal((await post('paste', { text: 'revoked' })).statusCode, 409);
  assert.deepEqual(pasted, [text]);
});

test('working browser shares its display and clipboard only with the current session owner', async (t) => {
  const app = Fastify();
  await app.register(websocket);
  const owners = new Set(['owner', 'other']);
  let starts = 0;
  let runtimeSize: BrowserSize | undefined;
  let closes = 0;
  let clipboard = 'Привет, мир! 📝\n  Без изменений\n';
  let reads = 0;
  let revokeOnRead = false;
  const manager = new WorkBrowser(async (size) => {
    starts++;
    runtimeSize = size;
    return {
      port: 5999, password: 'testpass', open: async () => {}, close: async () => { closes++; },
      readClipboard: async () => {
        reads++;
        if (revokeOnRead) owners.delete('owner');
        return clipboard;
      },
    };
  }, (owner) => owners.has(owner));
  t.after(async () => { await manager.stop(); await app.close(); });
  const owner = { 'x-owner': 'owner', origin: 'http://localhost' };
  const other = { 'x-owner': 'other', origin: 'http://localhost' };
  registerWorkBrowserRoutes(app, {
    manager, available: () => ({ available: true }),
    owner: (req) => String(req.headers['x-owner']),
    origins: () => new Set(['http://localhost']),
    isAlive: (owner) => owners.has(owner),
  });
  const base = '/api/work-browser';
  const start = (headers: typeof owner, payload?: BrowserSize) => app.inject({ method: 'POST', url: base, headers, payload });
  const requestedSize = { width: 1740, height: 950, devicePixelRatio: 2 };
  const responses = await Promise.all([start(owner, requestedSize), start(owner, requestedSize)]);
  assert.ok(responses.every((r) => r.statusCode === 200));
  const { id } = responses[0].json();
  assert.equal(responses[1].json().id, id);
  assert.equal(starts, 1);
  assert.deepEqual(runtimeSize, requestedSize);
  assert.equal((await start(other)).statusCode, 409);
  assert.equal((await app.inject({ url: base + '/' + id + '/connection', headers: other })).statusCode, 404);
  await assert.rejects(app.injectWS(base + '/' + id + '/ws', { headers: other }));
  await assert.rejects(app.injectWS(base + '/' + id + '/ws', { headers: { ...owner, origin: 'http://elsewhere.test' } }));
  const read = (headers: typeof owner) => app.inject({ method: 'POST', url: `${base}/${id}/clipboard`, headers });
  assert.equal((await read(other)).statusCode, 404);
  assert.equal(reads, 0);
  const copied = await read(owner);
  assert.equal(copied.statusCode, 200);
  assert.equal(copied.headers['cache-control'], 'no-store');
  assert.equal(copied.json().text, clipboard);
  clipboard = '';
  assert.equal((await read(owner)).statusCode, 422);
  clipboard = 'Текст из закрытого сеанса';
  revokeOnRead = true;
  const revoked = await read(owner);
  assert.equal(revoked.statusCode, 409);
  assert.ok(!revoked.body.includes(clipboard));
  const replacement = await start(other);
  assert.equal(replacement.statusCode, 200);
  assert.equal(runtimeSize?.width, 1200);
  assert.equal(runtimeSize?.height, 800);
  assert.equal(runtimeSize?.devicePixelRatio, undefined);
  assert.notEqual(replacement.json().id, id);
  assert.equal(closes, 1);
});
