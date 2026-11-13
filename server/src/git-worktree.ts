import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.ts';
import { GitChangesError, git, repository } from './git-changes.ts';

export interface ChatWorktree {
  branch: string;
  cwd: string;
  rollback(): Promise<void>;
}

export function chatWorktreeBranch(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GitChangesError(400, 'Неверные параметры рабочей копии Git');
  }
  const { branch } = value as { branch?: unknown };
  if (branch === undefined) return `chat/${randomUUID()}`;
  if (typeof branch !== 'string' || !branch || Buffer.byteLength(branch) > 160 || branch.includes('\0') || branch.startsWith('refs/')) {
    throw new GitChangesError(400, 'Недопустимое имя ветки Git');
  }
  return branch;
}

export async function createChatWorktree(cwd: string, branch: string, storage = path.join(DATA_DIR, 'worktrees')): Promise<ChatWorktree> {
  try {
    return await createWorktree(cwd, branch, storage);
  } catch (err) {
    if (err instanceof GitChangesError) throw err;
    console.error('[git worktree] create:', err);
    throw new GitChangesError(503, 'Не удалось создать рабочую копию Git');
  }
}

async function createWorktree(cwd: string, branch: string, storage: string): Promise<ChatWorktree> {
  const root = await repository(cwd);
  if (!root) throw new GitChangesError(400, 'В выбранной папке нет Git-репозитория');
  const validBranch = await git(root, ['check-ref-format', '--branch', branch]).then(r => r.stdout === `${branch}\n`, () => false);
  if (!validBranch) throw new GitChangesError(400, 'Недопустимое имя ветки Git');
  const commit = await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).then(r => r.stdout.trim(), () => null);
  if (!commit) throw new GitChangesError(400, 'Сначала создайте коммит в выбранном Git-репозитории');

  const relative = path.relative(await fs.realpath(root), await fs.realpath(cwd));
  if (relative) {
    const kind = await git(root, ['cat-file', '-t', `${commit}:${relative}`]).then(r => r.stdout.trim(), () => null);
    if (kind !== 'tree') throw new GitChangesError(400, 'Выбранной вложенной папки нет в текущем коммите Git');
  }

  await fs.mkdir(storage, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(await fs.realpath(storage), 'chat-'));
  const ref = `refs/heads/${branch}`;
  try {
    // Create the reference only if it does not exist, including concurrent requests for the same name.
    await git(root, ['update-ref', '--create-reflog', ref, commit, '']);
  } catch (err) {
    await fs.rmdir(dir);
    const stderr = String((err as { stderr?: string }).stderr || '');
    if (/reference already exists|exists; cannot create/.test(stderr)) {
      throw new GitChangesError(409, 'Ветка с таким именем уже существует');
    }
    throw err;
  }

  const worktrees = () => git(root, ['worktree', 'list', '--porcelain', '-z']).then(r => r.stdout.split('\0'));
  const rollback = async () => {
    const entries = await worktrees();
    if (entries.includes(`worktree ${dir}`)) await git(root, ['worktree', 'remove', '--', dir]);
    else await fs.rmdir(dir).catch(err => { if (err.code !== 'ENOENT') throw err; });
    // Leave the ref if it was moved or checked out elsewhere after creation.
    if (!(await worktrees()).includes(`branch ${ref}`)) await git(root, ['update-ref', '-d', ref, commit]);
  };

  try {
    await git(root, ['worktree', 'add', '--', dir, branch], { timeout: 60_000 });
    const target = path.join(dir, relative);
    const head = await git(dir, ['symbolic-ref', 'HEAD']);
    if (head.stdout.trimEnd() !== ref || !(await fs.stat(target)).isDirectory()) throw new Error('Рабочая папка Git не найдена');
    return { branch, cwd: target, rollback };
  } catch (err) {
    await rollback().catch(error => console.error('[git worktree] cleanup:', error));
    throw err;
  }
}
