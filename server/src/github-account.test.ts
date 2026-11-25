import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { registerGitHubAccount } from './github-account.ts';

test('GitHub device login isolates codes, supports cancel and sets up Git on success', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ai-web-gh-test-'));
  const cli = path.join(dir, 'gh');
  const app = Fastify();
  const stop = registerGitHubAccount(app, {
    owner: (req) => String(req.headers['x-owner'] ?? 'owner'),
    isAlive: () => true,
  }, cli);
  t.after(async () => { stop(); await app.close(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const file = (name) => path.join(${JSON.stringify(dir)}, name);
const [command, subcommand, ...args] = process.argv.slice(2);
if (command === 'api') {
  if (fs.existsSync(file('connected'))) console.log('demo-user');
  else process.exitCode = 4;
} else if (subcommand === 'login') {
  process.stderr.write('! First copy your one-time code: ABCD-');
  setTimeout(() => process.stderr.write('1234\\n'), 20);
  const timer = setInterval(() => {
    if (!fs.existsSync(file('authorised'))) return;
    clearInterval(timer);
    fs.writeFileSync(file('connected'), 'yes');
  }, 30);
} else if (subcommand === 'setup-git') {
  fs.writeFileSync(file('helper'), args.join(' '));
} else if (subcommand === 'logout') {
  fs.unlinkSync(file('connected'));
} else process.exitCode = 1;
`, { mode: 0o700 });

  async function until(url: string, state: string) {
    for (let i = 0; i < 80; i++) {
      const response = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      if (response.json().state === state) return response.json();
      await delay(30);
    }
    assert.fail(`Did not reach ${state}`);
  }
  const start = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/github/login' });
    assert.equal(response.statusCode, 202);
    return `/api/github/login/${response.json().id}`;
  };
  const first = await start();
  const code = await until(first, 'code');
  assert.equal(code.code, 'ABCD-1234');
  assert.equal((await app.inject({ method: 'GET', url: first, headers: { 'x-owner': 'other' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `${first}/cancel` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: first })).statusCode, 404);

  const second = await start();
  await until(second, 'code');
  await writeFile(path.join(dir, 'authorised'), 'yes');
  assert.equal((await until(second, 'success')).code, undefined);
  assert.equal(await readFile(path.join(dir, 'helper'), 'utf8'), '--hostname github.com');
  assert.deepEqual((await app.inject('/api/github/account')).json(), { installed: true, login: 'demo-user' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/github/logout' })).statusCode, 200);
  assert.deepEqual((await app.inject('/api/github/account')).json(), { installed: true });
});
