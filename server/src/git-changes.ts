import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const MAX_FILES = 1500;
const MAX_PATCH_BYTES = 512 * 1024;

interface ChangedFile {
  path: string;
  original?: string;
  index: string;
  worktree: string;
}

export class GitChangesError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function git(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024) {
  return exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args], {
    cwd, maxBuffer, timeout: 10_000,
    env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

async function repository(cwd: string) {
  const dir = await fs.stat(cwd).catch(() => null);
  if (!dir?.isDirectory()) throw new GitChangesError(404, 'Рабочая папка чата недоступна');
  try {
    const { stdout } = await git(cwd, ['rev-parse', '--show-toplevel']);
    return stdout.replace(/\n$/, '');
  } catch (error) {
    if (String((error as { stderr?: string }).stderr).includes('not a git repository')) return null;
    throw new GitChangesError(503, 'Не удалось открыть Git-репозиторий');
  }
}

async function readStatus(root: string) {
  const { stdout } = await git(root, ['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--untracked-files=all', '--ignore-submodules=none']);
  let branch = '';
  let commit = '';
  const files: ChangedFile[] = [];
  const records = stdout.split('\0');
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (row.startsWith('# branch.head ')) branch = row.slice(14);
    if (row.startsWith('# branch.oid ')) commit = row.slice(13);
    if (row.startsWith('? ')) files.push({ path: row.slice(2), index: '.', worktree: '?' });
    if (row[0] === '1' || row[0] === '2' || row[0] === 'u') {
      const fields = row.split(' ');
      const [index, worktree] = fields[1];
      const file = { path: fields.slice(row[0] === '1' ? 8 : row[0] === '2' ? 9 : 10).join(' '), index, worktree };
      files.push(row[0] === '2' ? { ...file, original: records[++i] } : file);
    }
  }
  return { branch: branch === '(detached)' ? null : branch, commit: commit === '(initial)' ? null : commit, files };
}

export async function gitChanges(cwd: string) {
  const root = await repository(cwd);
  if (!root) return null;
  const { branch, commit, files } = await readStatus(root);
  return { root, branch, commit, total: files.length, files: files.slice(0, MAX_FILES) };
}

async function patch(root: string, label: string, args: string[], untracked = false) {
  let text: string;
  let truncated = false;
  try {
    ({ stdout: text } = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', ...args], MAX_PATCH_BYTES));
  } catch (error) {
    const e = error as { code?: number | string; stdout?: string };
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') truncated = true;
    else if (!(untracked && e.code === 1)) throw error;
    text = e.stdout || '';
  }
  const lines = text.split('\n');
  if (lines.length > 3000) { text = lines.slice(0, 3000).join('\n'); truncated = true; }
  return { label, text, truncated };
}

export async function gitFileDiff(cwd: string, filePath: unknown) {
  if (typeof filePath !== 'string' || !filePath || filePath.length >= 4096 || filePath.includes('\0') ||
      path.isAbsolute(filePath) || filePath.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new GitChangesError(400, 'Недопустимый путь к файлу');
  }
  const root = await repository(cwd);
  if (!root) throw new GitChangesError(404, 'В рабочей папке нет Git-репозитория');
  const { files } = await readStatus(root);
  const file = files.find((entry) => entry.path === filePath);
  if (!file) throw new GitChangesError(404, 'Файл больше не числится изменённым. Обновите список.');
  if (file.worktree === '?') {
    return [await patch(root, 'Новый файл', ['--no-index', '--', '/dev/null', './' + file.path], true)];
  }
  const paths = file.original ? [file.original, file.path] : [file.path];
  const patches = await Promise.all([
    file.index !== '.' && patch(root, 'В индексе', ['--cached', '--', ...paths]),
    file.worktree !== '.' && patch(root, 'В рабочей папке', ['--', ...paths]),
  ]);
  return patches.filter((item) => item !== false).filter(({ text, truncated }) => text || truncated);
}
