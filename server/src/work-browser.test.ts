import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { registerWorkBrowserRoutes, WorkBrowser } from './work-browser.ts';

test('working browser reuses the owner session and prevents a second login from accessing its display', async (t) => {
  const app = Fastify();
  await app.register(websocket);
  const owners = new Set(['owner', 'other']);
  let starts = 0;
  let closes = 0;
  const manager = new WorkBrowser(async () => {
    starts++;
    return { port: 5999, password: 'testpass', open: async () => {}, close: async () => { closes++; } };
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
  owners.delete('owner');
  const replacement = await start(other);
  assert.equal(replacement.statusCode, 200);
  assert.notEqual(replacement.json().id, id);
  assert.equal(closes, 1);
});
