import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { registerWorkBrowserRoutes, WorkBrowser } from './work-browser.ts';

test('working browser shares its display and clipboard only with the current session owner', async (t) => {
  const app = Fastify();
  await app.register(websocket);
  const owners = new Set(['owner', 'other']);
  let starts = 0;
  let closes = 0;
  let clipboard = 'Привет, мир! 📝\n  Без изменений\n';
  let reads = 0;
  let revokeOnRead = false;
  const manager = new WorkBrowser(async () => {
    starts++;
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
  const start = (headers: typeof owner) => app.inject({ method: 'POST', url: base, headers });
  const responses = await Promise.all([start(owner), start(owner)]);
  assert.ok(responses.every((r) => r.statusCode === 200));
  const { id } = responses[0].json();
  assert.equal(responses[1].json().id, id);
  assert.equal(starts, 1);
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
  assert.notEqual(replacement.json().id, id);
  assert.equal(closes, 1);
});
