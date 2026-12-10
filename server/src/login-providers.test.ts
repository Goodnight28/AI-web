import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeLogin, claudeAccountInfo, codexLoginAdapter } from './login-providers.ts';

test('Claude status exposes only connection and plan, never raw credentials', () => {
  assert.deepEqual(claudeAccountInfo({ loggedIn: true, subscriptionType: 'max', accessToken: 'secret' }), { installed: true, loggedIn: true, plan: 'Max' });
  assert.deepEqual(claudeAccountInfo({ loggedIn: false }), { installed: true, loggedIn: false });
  assert.throws(() => claudeAccountInfo({}), /проверить/);
});

test('Claude rejects partial and stale codes before stdin, allowing the full current code to complete login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-fake-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'fake.mjs');
  const url = 'https://claude.com/cai/oauth/authorize?state=current&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback';
  fs.writeFileSync(fake, `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') === 'auth status --json') {
  console.log(JSON.stringify({ loggedIn: true }));
  process.exit(0);
}
console.log('If the browser did not open, visit: ${url}');
process.stdin.once('data', b => process.exit(b.toString() === 'TEST-CODE#current\\n' ? 0 : 2));
`, { mode: 0o700 });
  const urls: string[] = [];
  const attempt = await new ClaudeLogin(() => fake).begin(async (value) => { urls.push(value); });
  t.after(() => attempt.cancel());
  assert.deepEqual(urls, [url]);
  assert.throws(() => attempt.submitCode!('TEST-CODE'), { status: 400, message: /целиком/ });
  assert.throws(() => attempt.submitCode!('TEST-CODE#old'), { status: 400, message: /этого входа/ });
  attempt.submitCode!('TEST-CODE#current');
  assert.throws(() => attempt.submitCode!('TEST-CODE#current'), { status: 409 });
  await attempt.done;
});

test('Claude does not report success if the CLI exits zero but no account was saved', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-fake-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'fake.mjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node
if (process.argv[3] === 'status') {
  console.log(JSON.stringify({ loggedIn: false, secret: 'private' }));
  process.exit(1);
}
console.log('https://claude.com/oauth/authorize?state=current');
process.stdin.once('data', () => process.exit(0));
`, { mode: 0o700 });
  const attempt = await new ClaudeLogin(() => fake).begin(async () => {});
  t.after(() => attempt.cancel());
  attempt.submitCode!('TEST-CODE#current');
  await assert.rejects(attempt.done, { status: 502, message: /^Не удалось подтвердить подключение Claude\. Обновите статус аккаунта\.$/ });
});

test('canceling Codex login stops its waiter and cancels the same loginId', async () => {
  const canceled: string[] = [];
  const account = { startBrowserLogin: async () => ({ loginId: 'B1', authUrl: 'https://auth.openai.com/test' }), loginStatus: () => ({ loginId: 'B1', state: 'pending' }), cancelLogin: async (id: string) => { canceled.push(id); } };
  const adapter = codexLoginAdapter(async () => account as any);
  const a = await adapter.begin(async () => {}, new AbortController().signal);
  const failed = assert.rejects(a.done);
  await a.cancel(); await failed;
  assert.deepEqual(canceled, ['B1']);
});

test('Codex reconnecting an existing account is not mistaken for a fresh login success', async () => {
  let state = 'pending';
  const account = { startBrowserLogin: async () => ({ loginId: 'B1', authUrl: 'https://auth.openai.com/test' }), loginStatus: () => ({ loginId: 'B1', state }), cancelLogin: async () => {} };
  const a = await codexLoginAdapter(async () => account as any).begin(async () => {}, new AbortController().signal);
  let finished = false; void a.done.then(() => { finished = true; });
  await new Promise((r) => setTimeout(r, 300)); assert.equal(finished, false);
  state = 'success'; await a.done; assert.equal(finished, true);
});

test('Claude login waits for the full URL when stdout splits it across chunks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-fake-split-login-'));
  const fake = path.join(dir, 'fake.mjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nif(process.argv[3]==='status'){console.log(JSON.stringify({loggedIn:true}));process.exit(0)}\nprocess.stdout.write('https://claude.');setTimeout(()=>{console.log('com/oauth/authorize?state=test');},30);process.stdin.once('data',()=>process.exit(0));\n`, { mode: 0o700 });
  const urls: string[] = [];
  try {
    const a = await new ClaudeLogin(() => fake).begin(async (url) => { urls.push(url); });
    assert.deepEqual(urls, ['https://claude.com/oauth/authorize?state=test']);
    a.submitCode!('test'); await a.done;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
