import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { currentStep, generateTotpSecret, totpAt, verifyPassword } from './crypto.ts';

test('first-run CLI validates TOTP and publishes a single complete account across retries', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'ai-web-first-account-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const auth = path.join(dir, 'auth.json');
  const secret = generateTotpSecret();
  const account = { username: 'admin', password: 'a long test password', totpSecret: secret, code: totpAt(secret, currentStep()) };
  function submit(input: string) {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'cli.ts'), 'setup-first'], {
      env: { ...process.env, CLAUDE_WEB_CONFIG_DIR: dir, CLAUDE_WEB_DATA_DIR: dir },
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdin.end(input);
    return new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => {
        try {
          assert.ok(!output.includes(secret) && !output.includes(account.password), 'credentials reached CLI output');
          resolve(code);
        } catch (error) { reject(error); }
      });
    });
  }
  assert.equal(await submit(JSON.stringify({ ...account, code: 'bad' })), 1);
  assert.equal(await submit('invalid ' + account.password), 1);
  await assert.rejects(fs.stat(auth), { code: 'ENOENT' });
  const attempts = await Promise.all(['one', 'two'].map(username => submit(JSON.stringify({ ...account, username }))));
  assert.deepEqual(attempts.toSorted(), [0, 3]);
  const content = await fs.readFile(auth, 'utf8');
  const created = JSON.parse(content);
  assert.ok(await verifyPassword(account.password, created.passwordHash));
  assert.equal(created.totpSecret, secret);
  assert.equal((await fs.stat(auth)).mode & 0o777, 0o600);
  assert.equal(await submit(JSON.stringify(account)), 3);
  assert.equal(await fs.readFile(auth, 'utf8'), content);
});
