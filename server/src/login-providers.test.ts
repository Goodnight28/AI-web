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

test('Claude CLI opens URL privately, accepts optional code and completes only on process success', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-fake-login-'));
  const fake = path.join(dir, 'fake.mjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nconsole.log('Opening browser\\nhttps://claude.com/oauth/authorize?state=test'); process.stdin.once('data', b => process.exit(b.toString().trim()==='TEST-CODE' ? 0 : 2));\n`, { mode: 0o700 });
  const urls: string[] = [];
  const provider = new ClaudeLogin(() => fake);
  try {
    const attempt = await provider.begin(async (url) => { urls.push(url); });
    assert.deepEqual(urls, ['https://claude.com/oauth/authorize?state=test']);
    attempt.submitCode!('TEST-CODE');
    await attempt.done;
    await attempt.cancel();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('canceling Codex login stops its waiter and cancels the same loginId', async () => {
  const canceled: string[] = [];
  const account = { startBrowserLogin: async () => ({ loginId: 'B1', authUrl: 'https://auth.openai.com/test' }), loginStatus: () => ({ loginId: 'B1', state: 'pending' }), cancelLogin: async (id: string) => { canceled.push(id); } };
  const adapter = codexLoginAdapter(async () => account as any);
  const a = await adapter.begin(async () => {});
  const failed = assert.rejects(a.done);
  await a.cancel(); await failed;
  assert.deepEqual(canceled, ['B1']);
});

test('Codex reconnecting an existing account is not mistaken for a fresh login success', async () => {
  let state = 'pending';
  const account = { startBrowserLogin: async () => ({ loginId: 'B1', authUrl: 'https://auth.openai.com/test' }), loginStatus: () => ({ loginId: 'B1', state }), cancelLogin: async () => {} };
  const a = await codexLoginAdapter(async () => account as any).begin(async () => {});
  let finished = false; void a.done.then(() => { finished = true; });
  await new Promise((r) => setTimeout(r, 300)); assert.equal(finished, false);
  state = 'success'; await a.done; assert.equal(finished, true);
});

test('Claude login waits for the full URL when stdout splits it across chunks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-fake-split-login-'));
  const fake = path.join(dir, 'fake.mjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nprocess.stdout.write('https://claude.');setTimeout(()=>{console.log('com/oauth/authorize?state=test');},30);process.stdin.once('data',()=>process.exit(0));\n`, { mode: 0o700 });
  const urls: string[] = [];
  try {
    const a = await new ClaudeLogin(() => fake).begin(async (url) => { urls.push(url); });
    assert.deepEqual(urls, ['https://claude.com/oauth/authorize?state=test']);
    a.submitCode!('test'); await a.done;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
