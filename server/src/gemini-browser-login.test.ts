import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { geminiLoginAdapter } from './gemini/browser-login.ts';
import { registerGeminiAccount } from './gemini/login.ts';
import Fastify from 'fastify';

test('Gemini manual and VPS logins cannot start over one another or log out in the middle', async () => {
  const app = Fastify();
  const stop = registerGeminiAccount(app, {
    binary: () => assert.fail('must not launch the CLI'),
    owner: () => 'owner', isAlive: () => true, loginInProgress: () => true,
    closeRunners: () => assert.fail('must not close runners'),
  });
  try {
    for (const url of ['/api/gemini/login', '/api/gemini/logout']) {
      assert.equal((await app.inject({ method: 'POST', url })).statusCode, 409);
    }
    assert.equal(stop.isLoggingIn(), false);
    const adapter = geminiLoginAdapter(() => assert.fail('must not launch the CLI'), () => {}, () => true);
    await assert.rejects(adapter.begin(async () => {}, new AbortController().signal, ':87'), { status: 409 });
  } finally { stop(); await app.close(); }
});

function installFixture(t: TestContext, mode: 'browser' | 'hang' | 'cached') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-agy-browser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'agy');
  const marker = path.join(dir, 'opener');
  fs.writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const send = response => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...response }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (process.argv.slice(2).join(' ') !== 'acp') process.exit(1);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'oauth-personal', name: 'Google' }] } });
  if (method !== 'authenticate' || params.methodId !== 'oauth-personal' || process.env.DISPLAY !== ':87') process.exit(1);
  fs.writeFileSync(${JSON.stringify(marker)}, process.env.BROWSER);
  if (${JSON.stringify(mode)} === 'hang') return;
  if (${JSON.stringify(mode)} === 'cached') return send({ id, result: {} });
  const server = http.createServer((request, response) => {
    response.end('ok');
    server.close();
    if (request.url === '/auth/callback?code=fixture-code') send({ id, result: {} });
    else send({ id, error: { code: -32800, message: 'User declined.' } });
  }).listen(0, '127.0.0.1', () => {
    const url = new URL('https://accounts.google.com/o/oauth2/auth');
    url.searchParams.set('redirect_uri', 'http://127.0.0.1:' + server.address().port + '/auth/callback');
    execFileSync('xdg-open', [url.href]);
  });
});
`, { mode: 0o700 });
  return { binary, marker };
}

for (const allowed of [true, false]) {
  test(`Gemini browser login completes via the CLI loopback callback (consent ${allowed ? 'granted' : 'denied'})`, async (t) => {
    const { binary, marker } = installFixture(t, 'browser');
    let updated = false;
    const adapter = geminiLoginAdapter(() => binary, () => { updated = true; });
    let callback: URL | undefined;
    const attempt = await adapter.begin(async (url) => {
      const google = new URL(url);
      assert.equal(google.origin, 'https://accounts.google.com');
      callback = new URL(google.searchParams.get('redirect_uri')!);
    }, new AbortController().signal, ':87');
    t.after(() => attempt.cancel());
    assert.equal(updated, false);
    assert.equal(attempt.submitCode, undefined);
    assert.ok(callback);
    callback.search = allowed ? '?code=fixture-code' : '?error=access_denied';
    const settled = allowed ? attempt.done : assert.rejects(attempt.done);
    assert.equal((await fetch(callback)).status, 200);
    await settled;
    assert.equal(updated, allowed);
    assert.equal(fs.existsSync(fs.readFileSync(marker, 'utf8')), false);
  });
}

test('cancelling startup stops the Gemini CLI and removes its private browser launcher', async (t) => {
  const { binary, marker } = installFixture(t, 'hang');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const adapter = geminiLoginAdapter(() => binary, () => assert.fail('Unexpected authorization'));
  const pending = adapter.begin(() => assert.fail('Unexpected browser launch'), controller.signal, ':87');
  const rejected = assert.rejects(pending);
  for (let i = 0; i < 250 && !fs.existsSync(marker); i++) await delay(10);
  const opener = fs.readFileSync(marker, 'utf8');
  controller.abort();
  await rejected;
  assert.equal(fs.existsSync(opener), false);
});

test('a cached ACP response without a browser never reports an account switch', async (t) => {
  const { binary, marker } = installFixture(t, 'cached');
  const adapter = geminiLoginAdapter(() => binary, () => assert.fail('Unexpected account switch'));
  await assert.rejects(adapter.begin(() => assert.fail('Unexpected browser launch'), new AbortController().signal, ':87'), /без открытия браузера/);
  assert.equal(fs.existsSync(fs.readFileSync(marker, 'utf8')), false);
});
