import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiweb-google-'));
process.env.CLAUDE_WEB_CONFIG_DIR = dir;
const { googleStatus, googleAccessToken, saveGoogleClient, googleLogin, disconnectGoogle } = await import('./google-auth.ts');
const file = path.join(dir, 'google-workspace.json');
const clientId = 'unit-test.apps.googleusercontent.com';
const request = globalThis.fetch;
const read = 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/documents.readonly';
const write = read.replace('documents.readonly', 'documents');
const tokens = (scope = read, expires_in = 3600) => Response.json({
  access_token: 'test-access', refresh_token: 'test-refresh', scope, expires_in,
});
beforeEach(() => {
  fs.rmSync(file, { force: true });
  globalThis.fetch = async () => { throw new Error('Unexpected network request'); };
});
after(() => { globalThis.fetch = request; fs.rmSync(dir, { recursive: true, force: true }); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(ok => { resolve = ok; });
  return { promise, resolve };
}

async function begin(edit = false, verify = async (_access: string, _edit: boolean) => {}, sheets = false) {
  let url!: URL;
  const controller = new AbortController();
  const attempt = await googleLogin(edit, sheets, verify).begin(async value => { url = new URL(value); }, controller.signal);
  const callback = new URL(url.searchParams.get('redirect_uri')!);
  callback.searchParams.set('state', url.searchParams.get('state')!);
  callback.searchParams.set('code', 'test-code');
  return { url, callback, attempt, controller };
}

test('Desktop OAuth binds loopback, verifies state, PKCE and MCP before publishing credentials', async t => {
  assert.deepEqual(googleStatus(), { configured: false, connected: false, write: false, sheets: false });
  assert.throws(() => saveGoogleClient('https://invalid.example', 'secret'), { status: 400 });
  saveGoogleClient(clientId, 'secret');
  let checked = false;
  const { url, callback, attempt } = await begin(true, async (token, edit) => {
    assert.equal(token, 'test-access');
    assert.equal(edit, true);
    assert.equal(googleStatus().connected, false);
    checked = true;
  });
  t.after(attempt.cancel);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('scope'), write);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(!url.href.includes('secret'));
  assert.equal(callback.hostname, '127.0.0.1');
  assert.equal(callback.pathname, '/oauth/callback');
  const wrong = new URL(callback);
  wrong.searchParams.set('state', 'wrong');
  assert.equal((await request(wrong)).status, 400);
  globalThis.fetch = async (target, init) => {
    assert.equal(String(target), 'https://oauth2.googleapis.com/token');
    assert.equal(init?.redirect, 'error');
    const fields = init?.body as URLSearchParams;
    assert.equal(fields.get('code'), 'test-code');
    assert.equal(fields.get('redirect_uri'), callback.origin + callback.pathname);
    assert.equal(createHash('sha256').update(fields.get('code_verifier')!).digest('base64url'), url.searchParams.get('code_challenge'));
    return tokens(write);
  };
  assert.equal((await request(callback)).status, 200);
  await attempt.done;
  assert.equal(checked, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(googleStatus(), { configured: true, connected: true, write: true, sheets: false });
  assert.equal(await googleAccessToken(), 'test-access');
  assert.throws(() => saveGoogleClient(clientId, 'other'), { status: 409 });
  let revoked = false;
  globalThis.fetch = async (target, init) => {
    revoked = String(target) === 'https://oauth2.googleapis.com/revoke' && (init?.body as URLSearchParams).get('token') === 'test-refresh';
    throw new Error('offline');
  };
  await disconnectGoogle();
  assert.ok(revoked);
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(googleAccessToken(), { status: 409 });
});

test('denied consent, partial scopes and failed tool checks never publish tokens or leak errors', async t => {
  saveGoogleClient(clientId, 'secret');
  for (const mode of ['denied', 'partial', 'verification']) {
    const { callback, attempt } = await begin(true, async () => { throw new Error('SECRET'); });
    t.after(attempt.cancel);
    if (mode === 'denied') callback.searchParams.set('error', 'SECRET');
    globalThis.fetch = async () => tokens(mode === 'partial' ? read : write);
    const rejected = assert.rejects(attempt.done, (error: Error) => !error.message.includes('SECRET'));
    await request(callback);
    await rejected;
    assert.equal(googleStatus().connected, false);
  }
});

test('abort during verification closes listener and blocks late token persistence', async t => {
  saveGoogleClient(clientId, 'secret');
  const verifying = deferred<void>(), release = deferred<void>();
  const { callback, attempt, controller } = await begin(false, async () => { verifying.resolve(); await release.promise; });
  t.after(attempt.cancel);
  globalThis.fetch = async () => tokens();
  await request(callback);
  await verifying.promise;
  controller.abort();
  release.resolve();
  await assert.rejects(attempt.done, { status: 409 });
  await assert.rejects(request(callback));
  assert.equal(googleStatus().connected, false);
});

test('refresh is shared, rotation is saved, and revoked access requires reauthorization', async t => {
  saveGoogleClient(clientId, 'secret');
  const { callback, attempt } = await begin();
  t.after(attempt.cancel);
  globalThis.fetch = async () => tokens(read, 1);
  await request(callback);
  await attempt.done;
  let count = 0;
  globalThis.fetch = async (_target, init) => {
    count++;
    const fields = init?.body as URLSearchParams;
    assert.equal(fields.get('grant_type'), 'refresh_token');
    assert.equal(fields.get('refresh_token'), 'test-refresh');
    return Response.json({ access_token: 'new', refresh_token: 'rotated', expires_in: 1 });
  };
  assert.deepEqual(await Promise.all([googleAccessToken(), googleAccessToken()]), ['new', 'new']);
  assert.equal(count, 1);
  globalThis.fetch = async (_target, init) => {
    assert.equal((init?.body as URLSearchParams).get('refresh_token'), 'rotated');
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  };
  await assert.rejects(googleAccessToken(), { status: 409 });
  assert.deepEqual(googleStatus(), { configured: true, connected: false, write: false, sheets: false });
});

test('disconnect during refresh prevents resurrection even if the same OAuth client is saved again', async t => {
  saveGoogleClient(clientId, 'secret');
  const { callback, attempt } = await begin();
  t.after(attempt.cancel);
  globalThis.fetch = async () => tokens(read, 1);
  await request(callback);
  await attempt.done;
  const response = deferred<Response>();
  globalThis.fetch = async target => String(target).endsWith('/revoke') ? new Response() : response.promise;
  const pending = googleAccessToken();
  await disconnectGoogle();
  saveGoogleClient(clientId, 'secret');
  response.resolve(tokens());
  await assert.rejects(pending, { status: 409 });
  assert.equal(googleStatus().connected, false);
});

test('Sheets needs separate consent, preserves the old grant on failure, and stays independent of Docs edits', async t => {
  saveGoogleClient(clientId, 'secret');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Existing deployments have no sheets field. A failed upgrade must leave them usable.
  stored.grant = { access: 'old-access', refresh: 'old-refresh', expires: Date.now() + 3600000, write: true };
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.equal(googleStatus().sheets, false);
  const sheetScope = 'https://www.googleapis.com/auth/spreadsheets';
  const upgrade = await begin(true, undefined, true);
  t.after(upgrade.attempt.cancel);
  assert.equal(upgrade.url.searchParams.get('scope'), write + ' ' + sheetScope);
  globalThis.fetch = async () => tokens(write);
  const rejected = assert.rejects(upgrade.attempt.done, { status: 403 });
  await request(upgrade.callback);
  await rejected;
  assert.equal(await googleAccessToken(), 'old-access');
  assert.deepEqual(googleStatus(), { configured: true, connected: true, write: true, sheets: false });

  const sheetsOnly = await begin(false, undefined, true);
  t.after(sheetsOnly.attempt.cancel);
  assert.equal(sheetsOnly.url.searchParams.get('scope'), read + ' ' + sheetScope);
  globalThis.fetch = async () => tokens(read + ' ' + sheetScope, 1);
  await request(sheetsOnly.callback);
  await sheetsOnly.attempt.done;
  assert.deepEqual(googleStatus(), { configured: true, connected: true, write: false, sheets: true });
  globalThis.fetch = async () => tokens(read);
  await assert.rejects(googleAccessToken(), { status: 403 });
  globalThis.fetch = async () => Response.json({ access_token: 'rotated', expires_in: 3600 });
  assert.equal(await googleAccessToken(), 'rotated');
  assert.equal(googleStatus().sheets, true);

  // Ignore extra permissions Google may return from an earlier grant.
  const downgrade = await begin(true);
  t.after(downgrade.attempt.cancel);
  globalThis.fetch = async () => tokens(write + ' ' + sheetScope);
  await request(downgrade.callback);
  await downgrade.attempt.done;
  assert.deepEqual(googleStatus(), { configured: true, connected: true, write: true, sheets: false });
});
