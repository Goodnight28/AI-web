import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gitChanges, gitFileDiff, gitWorkspaceChanges, gitWorkspaceFileDiff } from './git-changes.ts';

test('changes use the repository of a nested chat folder and keep staged and unstaged patches separate', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-git-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  assert.equal(await gitChanges(dir), null);
  git('init', '-b', 'test-branch');
  const chat = path.join(dir, 'src');
  await fs.mkdir(chat);
  await fs.writeFile(path.join(chat, 'tracked.txt'), 'base\n');
  await fs.writeFile(path.join(chat, 'old name.txt'), 'rename me\n');
  git('add', '.');
  assert.equal((await gitChanges(chat))?.commit, null);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'base');
  await fs.writeFile(path.join(chat, 'tracked.txt'), 'staged\n');
  git('add', 'src/tracked.txt');
  await fs.writeFile(path.join(chat, 'tracked.txt'), 'worktree\n');
  git('mv', 'src/old name.txt', 'src/new name.txt');
  await fs.writeFile(path.join(dir, 'literal[1]*.txt'), 'untracked\n');

  const repo = await gitChanges(chat);
  assert.equal(repo?.branch, 'test-branch');
  assert.equal(repo.total, 3);
  assert.ok(repo.files.some((f) => f.path === 'src/new name.txt' && f.original === 'src/old name.txt'));
  const patches = await gitFileDiff(chat, 'src/tracked.txt');
  assert.deepEqual(patches.map((p) => p.label), ['В индексе', 'В рабочей папке']);
  assert.match(patches[0].text, /-base\n\+staged/);
  assert.match(patches[1].text, /-staged\n\+worktree/);
  assert.match((await gitFileDiff(chat, 'src/new name.txt'))[0].text, /rename from src\/old name\.txt/);
  assert.match((await gitFileDiff(chat, 'literal[1]*.txt'))[0].text, /\+untracked/);
  await assert.rejects(gitFileDiff(chat, '../not-a-repo-file'), { status: 400 });
  await assert.rejects(gitFileDiff(chat, ':(glob)*.txt'), { status: 404 });
  git('checkout', '--detach', 'HEAD');
  assert.equal((await gitChanges(chat))?.branch, null);
});

test('workspace changes keep nested repositories and linked Git worktrees separate from a clean parent', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-nested-git-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
  const chat = path.join(dir, 'projects');
  const repo = path.join(chat, 'backend');
  const linked = path.join(chat, 'modules', 'linked');
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(path.dirname(linked), { recursive: true });
  git(dir, 'init', '-b', 'parent');
  await fs.writeFile(path.join(dir, '.gitignore'), 'projects/\nsibling/\n');
  git(dir, 'add', '.gitignore');
  git(dir, 'commit', '-m', 'base');
  git(repo, 'init', '-b', 'nested');
  await fs.writeFile(path.join(repo, 'same.txt'), 'base\n');
  git(repo, 'add', 'same.txt');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'worktree', 'add', '-b', 'linked', linked);
  await fs.writeFile(path.join(repo, 'same.txt'), 'backend change\n');
  await fs.writeFile(path.join(linked, 'same.txt'), 'linked change\n');
  await fs.symlink(repo, path.join(chat, 'alias'));
  const sibling = path.join(dir, 'sibling');
  await fs.mkdir(sibling);
  git(sibling, 'init', '-b', 'sibling');

  const status = await gitWorkspaceChanges(chat);
  assert.equal(status.repo?.branch, 'parent');
  assert.equal(status.repo.total, 0);
  assert.deepEqual(status.nested.map(({ scope, branch, total }) => ({ scope, branch, total })), [
    { scope: 'backend', branch: 'nested', total: 1 },
    { scope: 'modules/linked', branch: 'linked', total: 1 },
  ]);
  assert.match((await gitWorkspaceFileDiff(chat, 'same.txt', 'backend'))[0].text, /\+backend change/);
  assert.match((await gitWorkspaceFileDiff(chat, 'same.txt', 'modules/linked'))[0].text, /\+linked change/);
  await assert.rejects(gitWorkspaceFileDiff(chat, 'same.txt', 'alias'), { status: 404 });
  await assert.rejects(gitWorkspaceFileDiff(chat, 'same.txt', '../sibling'), { status: 400 });
  await fs.mkdir(path.join(repo, 'subfolder'));
  await assert.rejects(gitWorkspaceFileDiff(chat, 'same.txt', 'backend/subfolder'), { status: 404 });

  await fs.writeFile(path.join(dir, '.gitignore'), 'sibling/\n');
  const unignored = await gitWorkspaceChanges(chat);
  assert.deepEqual(unignored.repo?.files.map(({ path: file }) => file).sort(), ['.gitignore', 'projects/alias']);
  assert.equal(unignored.repo?.total, 2);
});

test('workspace without its own Git repository discovers children and skips heavy or invalid directories', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-workspace-git-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (cwd: string) => execFileSync('git', ['init', '-b', 'child'], { cwd, stdio: 'pipe' });
  const project = path.join(dir, 'project');
  const vendor = path.join(dir, 'node_modules', 'hidden-project');
  const broken = path.join(dir, 'broken');
  const symlinkMarker = path.join(dir, 'symlink-marker');
  const deep = path.join(dir, 'a', 'b', 'c', 'd', 'e', 'f');
  for (const folder of [project, vendor, broken, symlinkMarker, deep]) await fs.mkdir(folder, { recursive: true });
  git(project);
  git(vendor);
  git(deep);
  await fs.writeFile(path.join(broken, '.git'), 'not a gitfile\n');
  await fs.symlink(path.join(project, '.git'), path.join(symlinkMarker, '.git'));

  const status = await gitWorkspaceChanges(dir);
  assert.equal(status.repo, null);
  assert.deepEqual(status.nested.map(({ scope }) => scope), ['project']);
  assert.equal(status.scanTruncated, true);
  await assert.rejects(gitWorkspaceFileDiff(dir, 'file.txt', 'node_modules/hidden-project'), { status: 400 });
  await assert.rejects(gitWorkspaceFileDiff(dir, 'file.txt', 'broken'), { status: 404 });
  await assert.rejects(gitWorkspaceFileDiff(dir, 'file.txt', 'symlink-marker'), { status: 404 });
});
