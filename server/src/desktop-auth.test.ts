import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { DesktopAuth, DesktopAuthError } from './desktop-auth.ts';
import { desktopAuthRoutes, DESKTOP_PUBLIC_ROUTES } from './desktop-auth-routes.ts';

function begin(grants: DesktopAuth) {
  const verifier = randomBytes(32).toString('base64url');
  const request = grants.start('127.0.0.1', createHash('sha256').update(verifier).digest('base64url'), 'Fixture Mac');
  return { ...request, verifier };
}
const status = (expected: number) => (error: unknown) => error instanceof DesktopAuthError && error.status === expected;
test('browser grant requires approval and the initiating app proof, then is single-use', () => {
  const grants = new DesktopAuth(), request = begin(grants);
  let issues = 0;
  const issue = (source: string) => { assert.equal(source, 'browser-session'); issues++; return { token: 'desktop-only', maxAgeSec: 3600 }; };
  assert.deepEqual(grants.poll(request.id, request.verifier, issue), { state: 'pending' });
  assert.equal(issues, 0);
  assert.throws(() => grants.approve(request.id, '000000', 'browser-session'), status(400));
  grants.approve(request.id, request.code, 'browser-session');
  assert.throws(() => grants.poll(request.id, randomBytes(32).toString('base64url'), issue), status(403));
  assert.deepEqual(grants.poll(request.id, request.verifier, issue), { state: 'complete', token: 'desktop-only', maxAgeSec: 3600 });
  assert.throws(() => grants.poll(request.id, request.verifier, issue), status(410));
  assert.equal(issues, 1);
});
test('expiry, rejection, cancellation and browser session revocation cannot mint sessions', () => {
  let now = 1000; const grants = new DesktopAuth(() => now);
  const expired = begin(grants); now += 5 * 60_000;
  assert.throws(() => grants.info(expired.id), status(410));
  const denied = begin(grants); grants.deny(denied.id);
  assert.throws(() => grants.poll(denied.id, denied.verifier, () => { throw new Error('must not mint'); }), status(403));
  const canceled = begin(grants); grants.cancel(canceled.id, canceled.verifier);
  assert.throws(() => grants.approve(canceled.id, canceled.code, 'source'), status(410));
  const revoked = begin(grants); grants.approve(revoked.id, revoked.code, 'revoked');
  assert.throws(() => grants.poll(revoked.id, revoked.verifier, () => null), status(403));
  assert.throws(() => grants.poll(revoked.id, revoked.verifier, () => null), status(410));
});
test('start requests are bounded and public metadata contains no challenge or proof', () => {
  let now = 1000; const grants = new DesktopAuth(() => now);
  const request = begin(grants);
  assert.deepEqual(Object.keys(grants.info(request.id)).sort(), ['code', 'expiresAt', 'name', 'state']);
  for (let i = 0; i < 4; i++) begin(grants);
  assert.throws(() => begin(grants), status(429));
  now += 10 * 60_000; assert.ok(begin(grants).id);
  assert.throws(() => grants.start('x', 'bad', 'Mac'), status(400));
});
test('HTTP grants keep approval authenticated and deliver the session only as a secure HttpOnly cookie', async () => {
  const app = Fastify();
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'POST' && (req.headers.origin !== 'https://fixture.invalid' || req.headers['x-cw'] !== '1')) return reply.code(403).send({ error: 'CSRF' });
    if (DESKTOP_PUBLIC_ROUTES.includes(req.routeOptions.url!)) return;
    if (req.headers.cookie !== 'browser=authenticated') return reply.code(401).send({ error: 'unauthorized' });
    req.webSession = { hash: 'browser-hash', id: 'browser-id' };
  });
  desktopAuthRoutes(app, { configured: true, getLock: () => null, desktopSession: (source: string) => { assert.equal(source, 'browser-hash'); return { token: 'desktop-secret', maxAgeSec: 7200 }; } });
  const headers = { origin: 'https://fixture.invalid', 'x-cw': '1' };
  const verifier = randomBytes(32).toString('base64url');
  try {
    const start = await app.inject({ method: 'POST', url: '/api/auth/desktop/start', headers, payload: { challenge: createHash('sha256').update(verifier).digest('base64url'), name: 'Fixture Mac' } });
    assert.equal(start.statusCode, 200); const request = start.json();
    const path = '/api/auth/desktop/' + request.id;
    assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: path + '/approve', headers, payload: { code: request.code } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: path + '/approve', headers: { ...headers, cookie: 'browser=authenticated', origin: 'https://evil.invalid' }, payload: { code: request.code } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: path + '/approve', headers: { ...headers, cookie: 'browser=authenticated' }, payload: { code: request.code } })).statusCode, 200);
    const poll = await app.inject({ method: 'POST', url: '/api/auth/desktop/poll', headers, payload: { id: request.id, verifier } });
    assert.deepEqual(poll.json(), { state: 'complete' });
    assert.match(String(poll.headers['set-cookie']), /^__Host-cw=desktop-secret; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=7200$/);
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/desktop/poll', headers, payload: { id: request.id, verifier } })).statusCode, 410);
  } finally { await app.close(); }
});
