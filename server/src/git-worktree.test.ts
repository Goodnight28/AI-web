import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chatWorktreeBranch, createChatWorktree } from './git-worktree.ts';

async function repositoryFixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-worktree-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const src = path.join(repo, 'src');
  const storage = path.join(root, 'worktrees');
  await fs.mkdir(src, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '-b', 'original');
  const file = path.join(src, 'file.txt');
  await fs.writeFile(file, 'committed\n');
  git('add', '.');
  git('commit', '-m', 'base');
  return { repo, src, file, storage, git };
}

test('new worktree uses committed files and preserves the selected subfolder and source checkout', async (t) => {
  const { repo, src, file, storage, git } = await repositoryFixture(t);
  await fs.writeFile(file, 'staged\n');
  git('add', 'src/file.txt');
  await fs.writeFile(file, 'working\n');
  await fs.writeFile(path.join(src, 'local.txt'), 'untracked\n');
  const hooks = path.join(repo, 'hooks');
  await fs.mkdir(hooks);
  git('config', 'core.hooksPath', hooks);
  await fs.writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

  const branch = chatWorktreeBranch({});
  assert.match(branch, /^chat\/[a-f0-9-]{36}$/);
  const worktree = await createChatWorktree(src, branch, storage);
  assert.equal(path.basename(worktree.cwd), 'src');
  assert.equal(await fs.readFile(path.join(worktree.cwd, 'file.txt'), 'utf8'), 'committed\n');
  await assert.rejects(fs.stat(path.join(worktree.cwd, 'local.txt')), { code: 'ENOENT' });
  assert.equal(git('branch', '--show-current'), 'original');
  assert.equal(await fs.readFile(file, 'utf8'), 'working\n');
  await fs.writeFile(path.join(worktree.cwd, 'file.txt'), 'keep this work\n');
  await assert.rejects(worktree.rollback());
  assert.equal(await fs.readFile(path.join(worktree.cwd, 'file.txt'), 'utf8'), 'keep this work\n');
  assert.equal(git('branch', '--list', branch), '+ ' + branch);
});

test('concurrent requests cannot reuse a branch, and rollback only removes its own clean worktree and ref', async (t) => {
  const { src, storage, git } = await repositoryFixture(t);
  const branch = 'feature/chat';
  const results = await Promise.allSettled([createChatWorktree(src, branch, storage), createChatWorktree(src, branch, storage)]);
  const created = results.find(r => r.status === 'fulfilled');
  const rejected = results.find(r => r.status === 'rejected');
  assert.ok(created && rejected);
  assert.equal(rejected.reason.status, 409);
  assert.equal((await fs.readdir(storage)).length, 1);
  await created.value.rollback();
  assert.deepEqual(await fs.readdir(storage), []);
  assert.equal(git('branch', '--list', branch), '');
  await assert.rejects(createChatWorktree(src, 'original', storage), { status: 409 });
  assert.equal(git('branch', '--show-current'), 'original');
});

test('invalid branch or a subfolder absent from the current commit leaves no worktree', async (t) => {
  const { repo, storage, git } = await repositoryFixture(t);
  await assert.rejects(createChatWorktree(repo, 'bad name', storage), { status: 400 });
  const local = path.join(repo, 'local');
  await fs.mkdir(local);
  await assert.rejects(createChatWorktree(local, 'feature/local', storage), { status: 400 });
  await assert.rejects(fs.stat(storage), { code: 'ENOENT' });
  assert.equal(git('branch', '--list', 'feature/local'), '');
});
