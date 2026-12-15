import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chatWorktreeBranch, chatWorktreeOptions, createChatWorktree, listGitBranches } from './git-worktree.ts';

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

test('defaults to main/master over current checkout and allows choosing any local branch as base', async (t) => {
  const { repo, src, file, storage, git } = await repositoryFixture(t);
  git('branch', '-M', 'main');
  await fs.writeFile(file, 'from-main\n');
  git('add', 'src/file.txt');
  git('commit', '-m', 'main commit');

  const autoBranch = 'chat/11111111-1111-4111-8111-111111111111';
  git('branch', autoBranch);
  git('checkout', '-b', 'feat/other');
  await fs.writeFile(file, 'from-other\n');
  git('add', 'src/file.txt');
  git('commit', '-m', 'other commit');

  git('checkout', '-b', 'feat/wip');
  await fs.writeFile(file, 'from-wip\n');
  git('add', 'src/file.txt');
  git('commit', '-m', 'wip commit');

  const info = await listGitBranches(src);
  assert.equal(info.isRepo, true);
  assert.equal(info.hasCommits, true);
  assert.equal(info.defaultBranch, 'refs/heads/main');
  assert.equal(info.currentBranch, 'feat/wip');
  assert.deepEqual(
    info.branches.map((b) => b.name),
    ['main', 'feat/wip', 'feat/other', autoBranch],
  );
  assert.equal(info.branches[1].current, true);

  // Without explicit baseBranch, worktree starts from default base branch (main), not current HEAD (feat/wip).
  const fromDefault = await createChatWorktree(src, chatWorktreeOptions({ branch: 'work/default' }), storage);
  assert.equal(await fs.readFile(path.join(fromDefault.cwd, 'file.txt'), 'utf8'), 'from-main\n');

  // With explicit full ref, worktree starts from that branch.
  const fromWip = await createChatWorktree(src, chatWorktreeOptions({ branch: 'work/wip', baseBranch: 'refs/heads/feat/wip' }), storage);
  assert.equal(await fs.readFile(path.join(fromWip.cwd, 'file.txt'), 'utf8'), 'from-wip\n');

  // With short branch name, worktree starts from that branch.
  const fromOther = await createChatWorktree(src, chatWorktreeOptions({ branch: 'work/other', baseBranch: 'feat/other' }), storage);
  assert.equal(await fs.readFile(path.join(fromOther.cwd, 'file.txt'), 'utf8'), 'from-other\n');

  // Source checkout stays on feat/wip untouched.
  assert.equal(git('branch', '--show-current'), 'feat/wip');
});

test('picks master when main is absent, respects origin/HEAD, and creates worktree from a remote branch', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-worktree-remote-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], {
      cwd, stdio: 'pipe', encoding: 'utf8',
    }).trim();

  // Case 1: local repo with master (no main)
  const localRepo = path.join(root, 'local-master');
  await fs.mkdir(localRepo);
  runGit(localRepo, 'init', '-b', 'master');
  await fs.writeFile(path.join(localRepo, 'a.txt'), 'master\n');
  runGit(localRepo, 'add', '.');
  runGit(localRepo, 'commit', '-m', 'init');
  runGit(localRepo, 'checkout', '-b', 'topic');
  const masterInfo = await listGitBranches(localRepo);
  assert.equal(masterInfo.defaultBranch, 'refs/heads/master');

  // Case 2: repo with origin/HEAD -> origin/develop and a remote-only release branch
  const remote = path.join(root, 'origin.git');
  await fs.mkdir(remote);
  runGit(remote, 'init', '--bare', '-b', 'develop');

  const seed = path.join(root, 'seed');
  await fs.mkdir(seed);
  runGit(seed, 'init', '-b', 'develop');
  await fs.writeFile(path.join(seed, 'v.txt'), 'develop\n');
  runGit(seed, 'add', '.');
  runGit(seed, 'commit', '-m', 'dev');
  runGit(seed, 'remote', 'add', 'origin', remote);
  runGit(seed, 'push', 'origin', 'develop');
  runGit(seed, 'checkout', '-b', 'release');
  await fs.writeFile(path.join(seed, 'v.txt'), 'release\n');
  runGit(seed, 'add', '.');
  runGit(seed, 'commit', '-m', 'rel');
  runGit(seed, 'push', 'origin', 'release');

  const clone = path.join(root, 'clone');
  runGit(root, 'clone', remote, clone);
  runGit(clone, 'checkout', '-b', 'my-feature');

  const info = await listGitBranches(clone);
  assert.equal(info.isRepo, true);
  assert.equal(info.defaultBranch, 'refs/heads/develop');
  assert.ok(info.branches.some((b) => b.ref === 'refs/remotes/origin/release' && b.kind === 'remote'));
  assert.ok(!info.branches.some((b) => b.ref === 'refs/remotes/origin/HEAD'));

  const storage = path.join(root, 'worktrees');
  const wt = await createChatWorktree(clone, { branch: 'work/from-release', baseBranch: 'refs/remotes/origin/release' }, storage);
  assert.equal(await fs.readFile(path.join(wt.cwd, 'v.txt'), 'utf8'), 'release\n');
});

test('listGitBranches handles non-repo, missing, and empty dirs; invalid baseBranch is rejected', async (t) => {
  const { repo, storage } = await repositoryFixture(t);
  const nonRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-nonrepo-'));
  t.after(() => fs.rm(nonRepo, { recursive: true, force: true }));

  const nonRepoInfo = await listGitBranches(nonRepo);
  assert.deepEqual(nonRepoInfo, { isRepo: false, branches: [], defaultBranch: null, currentBranch: null, hasCommits: false });

  const missingInfo = await listGitBranches(path.join(nonRepo, 'does-not-exist'));
  assert.deepEqual(missingInfo, { isRepo: false, branches: [], defaultBranch: null, currentBranch: null, hasCommits: false });

  const emptyRepo = path.join(nonRepo, 'empty-git');
  await fs.mkdir(emptyRepo);
  execFileSync('git', ['init', '-b', 'main'], { cwd: emptyRepo, stdio: 'pipe' });
  const emptyInfo = await listGitBranches(emptyRepo);
  assert.deepEqual(emptyInfo, { isRepo: true, branches: [], defaultBranch: null, currentBranch: null, hasCommits: false });

  assert.throws(() => chatWorktreeOptions({ baseBranch: '' }), { status: 400 });
  assert.throws(() => chatWorktreeOptions({ baseBranch: '--flag' }), { status: 400 });
  await assert.rejects(createChatWorktree(repo, { branch: 'work/bad1', baseBranch: 'HEAD~0' }, storage), { status: 400 });
  await assert.rejects(createChatWorktree(repo, { branch: 'work/bad2', baseBranch: 'refs/tags/v1' }, storage), { status: 400 });
  await assert.rejects(createChatWorktree(repo, { branch: 'work/bad3', baseBranch: 'refs/heads/missing' }, storage), { status: 400 });
  await assert.rejects(fs.stat(storage), { code: 'ENOENT' });
});
