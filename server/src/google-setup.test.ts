import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { googleSetup, sheetsSetup, SHEETS_SETUP_URL, GOOGLE_SETUP_URL, readClientDownload } from './google-setup.ts';
import { LoginBrowser } from './login-browser.ts';
import { registerLoginBrowserRoutes } from './login-browser-routes.ts';
import { validLoginUrl } from './login-browser-runtime.ts';

test('Google setup is pinned to personal desktop onboarding and OAuth to VPS loopback', () => {
  assert.ok(validLoginUrl(GOOGLE_SETUP_URL, 'google-setup'));
  assert.ok(!validLoginUrl(GOOGLE_SETUP_URL + '&next=evil', 'google-setup'));
  const auth = 'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=';
  for (const provider of ['google-read', 'google-write', 'google-sheets-read', 'google-sheets-write'] as const) {
    assert.ok(validLoginUrl(auth + encodeURIComponent('http://127.0.0.1:53123/oauth/callback'), provider));
    for (const bad of ['http://127.0.0.1.evil.test:123/oauth/callback', 'https://example.com', 'http://127.0.0.1:8/not-callback']) {
      assert.ok(!validLoginUrl(auth + encodeURIComponent(bad), provider));
    }
    assert.ok(!validLoginUrl(GOOGLE_SETUP_URL, provider));
    assert.ok(!validLoginUrl('https://claude.ai/', provider));
  }
});

test('only one regular JSON file in the disposable downloads directory can be imported', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'google-download-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'client.json');
  fs.writeFileSync(file, 'example');
  assert.equal(readClientDownload(root), 'example');
  fs.symlinkSync(file, path.join(root, 'other.json'));
  assert.throws(() => readClientDownload(root));
  fs.renameSync(file, path.join(root, 'original'));
  fs.unlinkSync(path.join(root, 'other.json'));
  fs.symlinkSync(path.join(root, 'original'), file);
  assert.throws(() => readClientDownload(root));
});

for (const method of ['download', 'clipboard']) test('Google setup keeps ' + method + ' credentials inside the owning VPS session', async t => {
  const id = '123-test.apps.googleusercontent.com', secret = 'private-test-secret';
  let clipboard = '', download = '{}', closed = false;
  const saved: string[][] = [];
  const setup = googleSetup(() => ({ configured: false, connected: false, write: false }), (...args) => { saved.push(args); });
  const manager = new LoginBrowser({
    providers: { claude: setup, codex: setup, gemini: setup, 'google-setup': setup },
    createRuntime: async () => ({ port: 1, password: 'fake', async open(url) { assert.equal(url, GOOGLE_SETUP_URL); },
      async readClipboard() { return clipboard; }, readClientDownload: () => download, async close() { closed = true; } }),
  });
  const app = Fastify();
  await app.register(websocket);
  registerLoginBrowserRoutes(app, { manager, owner: req => String(req.headers.owner), isAlive: () => true, origins: () => new Set(),
    available: () => ({ available: true }), claude: { status: async () => ({ installed: false, loggedIn: false }), logout: async () => {} } });
  t.after(async () => { await manager.stop(); await app.close(); });
  const start = await app.inject({ method: 'POST', url: '/api/login-browser', headers: { owner: 'a' }, payload: { provider: 'google-setup' } });
  assert.equal(start.statusCode, 200);
  const url = '/api/login-browser/' + start.json().id;
  const send = (field: string, owner = 'a') => app.inject({ method: 'POST', url: url + '/google-client', headers: { owner }, payload: { field, secret, id } });
  assert.equal((await send('download', 'b')).statusCode, 404);
  assert.equal((await send('download')).statusCode, 400);
  assert.equal((await send('id')).statusCode, 400);
  assert.deepEqual(saved, []);
  if (method === 'download') {
    download = JSON.stringify({ installed: { client_id: id, client_secret: secret } });
    assert.deepEqual((await send('download')).json(), { ok: true });
  } else {
    clipboard = id;
    assert.deepEqual((await send('id')).json(), { ok: true });
    assert.equal(manager.current('a')?.googleClientIdReady, true);
    assert.ok(!JSON.stringify(manager.current('a')).includes(id));
    clipboard = secret;
    assert.deepEqual((await send('secret')).json(), { ok: true });
  }
  assert.deepEqual(saved, [[id, secret]]);
  const result = await app.inject({ url, headers: { owner: 'a' } });
  assert.equal(result.json().state, 'success');
  assert.ok(!result.body.includes(secret));
  assert.equal(closed, true);
});

test('Sheets setup opens only the pinned Cloud page and closes without replacing credentials', async () => {
  assert.ok(validLoginUrl(SHEETS_SETUP_URL, 'google-sheets-setup'));
  assert.ok(!validLoginUrl(SHEETS_SETUP_URL + '&next=evil', 'google-sheets-setup'));
  assert.ok(!validLoginUrl(SHEETS_SETUP_URL, 'google-sheets-write'));
  const attempt = await sheetsSetup().begin(async url => { assert.equal(url, SHEETS_SETUP_URL); }, new AbortController().signal);
  await attempt.cancel();
  await attempt.done;
});
