import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { authKeys, KeyError } from './team/auth-keys.ts';
import { INVITE_TTL, TeamMembers } from './team/members.ts';

const config = { clientId: 'client-id', clientSecret: 'tskey-client-never-leak-this', tag: 'tag:ai-web-member' };
const key = 'tskey-auth-test-single-use-1234';
const base = 'https://api.tailscale.com/api/v2';
const url = base + '/tailnet/-/keys';
const signal = new AbortController().signal;

test('OAuth requests only the member tag and auth_keys. Minting uses one-off preapproved keys for ten minutes', async t => {
  const calls: { url: string; init: RequestInit }[] = [];
  const expires = new Date(Date.now() + 599_000).toISOString();
  const capabilities = { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [config.tag] } } };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (calls.length === 1) return Response.json({ access_token: 'private-token', scope: 'auth_keys' });
    if (calls.length === 2) return Response.json({ id: 'key-123', key, expires, capabilities });
    return new Response(null, { status: 404 });
  });
  const api = await authKeys(config, signal);
  const issued = await api.issue();
  assert.deepEqual(issued, { id: 'key-123', key, expiresAt: Date.parse(expires) });
  await api.revoke(issued.id);
  await assert.rejects(api.revoke('../other'), KeyError);
  assert.deepEqual(calls.map(c => [c.url, c.init.method]), [
    [base + '/oauth/token', 'POST'], [url, 'POST'], [url + '/key-123', 'DELETE'],
  ]);
  assert.deepEqual(Object.fromEntries(calls[0].init.body as URLSearchParams), {
    grant_type: 'client_credentials', client_id: config.clientId, client_secret: config.clientSecret,
    scope: 'auth_keys', tags: config.tag,
  });
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { expirySeconds: 600, description: 'AI-web invite', capabilities });
  for (const { init } of calls.slice(1)) assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private-token');
  assert.ok(calls.every(({ init }) => init.redirect === 'error' && init.signal));
});

test('reject invalid tags, leaked upstream errors, overprivileged tokens, reusable or long-lived keys', async t => {
  let round = 0;
  let deleted = 0;
  t.mock.method(globalThis, 'fetch', async (endpoint: string, init: RequestInit) => {
    if (endpoint.endsWith('/oauth/token')) {
      round++;
      if (round === 1) throw Error(config.clientSecret);
      if (round === 2) return Response.json({ error: config.clientSecret }, { status: 401 });
      return Response.json({ access_token: 'token', scope: round === 3 ? 'all' : 'auth_keys' });
    }
    if (init.method === 'DELETE') { deleted++; return new Response(null, { status: 204 }); }
    return Response.json({
      id: 'key-123', key, expires: new Date(Date.now() + (round === 5 ? 86_400_000 : 600_000)),
      capabilities: { devices: { create: { reusable: round === 4, ephemeral: false, preauthorized: true,
        tags: [round === 6 ? 'tag:admin' : config.tag] } } },
    });
  });
  await assert.rejects(authKeys({ ...config, tag: 'tag:dev tag:admin' }, signal), KeyError);
  assert.equal(round, 0);
  for (let i = 0; i < 6; i++) {
    await assert.rejects(authKeys(config, signal).then(api => api.issue()), (e: Error) =>
      e instanceof KeyError && !e.message.includes(config.clientSecret));
  }
  assert.equal(deleted, 3);
});

test('manual invitations survive migration, enrollment identifiers survive restart and expire with the key', t => {
  const dir = mkdtempSync('/tmp/aiw-keys-');
  const db = join(dir, 'members.sqlite');
  const legacy = new DatabaseSync(db);
  let now = Date.now();
  legacy.exec(`CREATE TABLE invitations (invitation TEXT PRIMARY KEY, telegram_id INTEGER UNIQUE NOT NULL,
    expires INTEGER NOT NULL, node_id TEXT UNIQUE, confirmation TEXT UNIQUE) STRICT;`);
  legacy.prepare('INSERT INTO invitations VALUES (?, ?, ?, NULL, NULL)').run('old', 42, now + 60_000);
  legacy.close();
  let members = new TeamMembers(db, () => now);
  t.after(() => { members.close(); rmSync(dir, { recursive: true, force: true }); });
  const expiresAt = now + INVITE_TTL - 10_000;
  const ticket = members.invite(43, { id: 'key-43', expiresAt });
  assert.equal(ticket.expiresAt, expiresAt);
  members.close();
  members = new TeamMembers(db, () => now);
  assert.equal(members.invitations().length, 2);
  assert.equal(members.cancel(42), null);
  assert.equal(members.cancel(42), undefined);
  assert.equal(members.invitations()[0].keyId, 'key-43');
  now = expiresAt;
  assert.deepEqual(members.invitations(), []);
  assert.throws(() => members.claim(ticket.code, members.nodeId));
});
