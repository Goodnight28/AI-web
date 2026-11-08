import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const MAX_FILES = 1500;
const MAX_PATCH_BYTES = 512 * 1024;
const MAX_SCAN_DEPTH = 5;
const MAX_SCAN_DIRS = 384;
const MAX_SCAN_ENTRIES = 12_000;
const MAX_NESTED_REPOS = 16;
const SKIP_DIRS = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'coverage', 'venv', '__pycache__', 'Pods']);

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

export function git(cwd: string, args: string[], { maxBuffer = 4 * 1024 * 1024, timeout = 10_000 } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  return exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, maxBuffer, timeout, env,
  });
}

export async function repository(cwd: string) {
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

async function readChanges(root: string) {
  const { branch, commit, files } = await readStatus(root);
  return { root, branch, commit, total: files.length, files: files.slice(0, MAX_FILES) };
}

export async function gitChanges(cwd: string) {
  const root = await repository(cwd);
  return root ? readChanges(root) : null;
}

function isScanDirectory(name: string) {
  return (!name.startsWith('.') || name === '.worktrees') && !SKIP_DIRS.has(name) && !name.includes('\\');
}

async function hasGitMarker(dir: string) {
  const marker = await fs.lstat(path.join(dir, '.git')).catch(() => null);
  return Boolean(marker?.isDirectory() || marker?.isFile());
}

/** Scan below the chat directory, even when its enclosing repository starts above it. */
async function nestedScopes(cwd: string, untilScope?: string) {
  const base = await fs.realpath(cwd).catch(() => null);
  if (!base) throw new GitChangesError(404, 'Рабочая папка чата недоступна');
  const scopes: string[] = [];
  const queue = [{ scope: '', depth: 0 }];
  let entries = 0;
  let truncated = false;
  for (const { scope, depth } of queue) {
    const dir = path.join(base, scope);
    if (await fs.realpath(dir).catch(() => null) !== dir) continue;
    if (scope && await hasGitMarker(dir)) {
      if (scopes.length === MAX_NESTED_REPOS) { truncated = true; break; }
      scopes.push(scope);
      if (scope === untilScope) break;
    }
    try {
      const children = await fs.opendir(dir);
      for await (const child of children) {
        if (++entries > MAX_SCAN_ENTRIES) { truncated = true; break; }
        if (!child.isDirectory() || !isScanDirectory(child.name)) continue;
        if (depth === MAX_SCAN_DEPTH || queue.length === MAX_SCAN_DIRS) { truncated = true; continue; }
        queue.push({ scope: scope ? `${scope}/${child.name}` : child.name, depth: depth + 1 });
      }
    } catch {
      truncated = true;
    }
    if (entries > MAX_SCAN_ENTRIES) break;
  }
  return { base, scopes, truncated };
}

async function nestedRepository(base: string, scope: string) {
  const dir = path.join(base, scope);
  if (await fs.realpath(dir).catch(() => null) !== dir || !await hasGitMarker(dir)) return null;
  const root = await repository(dir).catch(() => null);
  return root && await fs.realpath(root).catch(() => null) === dir ? dir : null;
}

export async function gitWorkspaceChanges(cwd: string) {
  const [repo, { base, scopes, truncated }] = await Promise.all([gitChanges(cwd), nestedScopes(cwd)]);
  const nested: (Awaited<ReturnType<typeof readChanges>> & { scope: string })[] = [];
  let scanTruncated = truncated;
  scopes.sort();
  for (let i = 0; i < scopes.length; i += 4) {
    const found = await Promise.all(scopes.slice(i, i + 4).map(async (scope) => {
      const root = await nestedRepository(base, scope);
      if (!root) return null;
      try { return { ...await readChanges(root), scope }; }
      catch { scanTruncated = true; return null; }
    }));
    for (const result of found) if (result) nested.push(result);
  }
  const nestedRoots = new Set(nested.map((item) => item.root));
  // Parent status may describe an untracked child checkout as one directory without a file diff.
  function hideNestedPlaceholders<T extends NonNullable<typeof repo>>(item: T): T {
    const files = item.files.filter((file) => file.worktree !== '?' || !file.path.endsWith('/') || !nestedRoots.has(path.join(item.root, file.path.slice(0, -1))));
    return { ...item, files, total: item.total - (item.files.length - files.length) };
  }
  return { repo: repo && hideNestedPlaceholders(repo), nested: nested.map(hideNestedPlaceholders), scanTruncated };
}

async function patch(root: string, label: string, args: string[], untracked = false) {
  let text: string;
  let truncated = false;
  try {
    ({ stdout: text } = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', ...args], { maxBuffer: MAX_PATCH_BYTES }));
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

function isRelativePath(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length < 4096 && !value.includes('\0') &&
    !path.isAbsolute(value) && value.split('/').every((part) => part && part !== '.' && part !== '..');
}

async function readFileDiff(root: string, filePath: unknown) {
  if (!isRelativePath(filePath)) throw new GitChangesError(400, 'Недопустимый путь к файлу');
  const { files } = await readStatus(root);
  const file = files.find((entry) => entry.path === filePath);
  if (!file) throw new GitChangesError(404, 'Файл больше не числится изменённым. Обновите список.');
  if (file.worktree === '?') {
    const parent = path.dirname(path.join(root, file.path));
    if (await fs.realpath(parent).catch(() => null) !== parent) throw new GitChangesError(404, 'Папка файла изменилась. Обновите список.');
    return [await patch(root, 'Новый файл', ['--no-index', '--', '/dev/null', './' + file.path], true)];
  }
  const paths = file.original ? [file.original, file.path] : [file.path];
  const patches = await Promise.all([
    file.index !== '.' && patch(root, 'В индексе', ['--cached', '--', ...paths]),
    file.worktree !== '.' && patch(root, 'В рабочей папке', ['--', ...paths]),
  ]);
  return patches.filter((item) => item !== false).filter(({ text, truncated }) => text || truncated);
}

export async function gitFileDiff(cwd: string, filePath: unknown) {
  if (!isRelativePath(filePath)) throw new GitChangesError(400, 'Недопустимый путь к файлу');
  const root = await repository(cwd);
  if (!root) throw new GitChangesError(404, 'В рабочей папке нет Git-репозитория');
  return readFileDiff(root, filePath);
}

export async function gitWorkspaceFileDiff(cwd: string, filePath: unknown, scope?: unknown) {
  if (scope === undefined) return gitFileDiff(cwd, filePath);
  if (!isRelativePath(filePath)) throw new GitChangesError(400, 'Недопустимый путь к файлу');
  if (!isRelativePath(scope)) throw new GitChangesError(400, 'Недопустимый путь к Git-репозиторию');
  const parts = scope.split('/');
  if (parts.length > MAX_SCAN_DEPTH || !parts.every(isScanDirectory)) {
    throw new GitChangesError(400, 'Недопустимый путь к Git-репозиторию');
  }
  const { base, scopes } = await nestedScopes(cwd, scope);
  const root = scopes.includes(scope) ? await nestedRepository(base, scope) : null;
  if (!root) throw new GitChangesError(404, 'Вложенный Git-репозиторий не найден. Обновите список.');
  return readFileDiff(root, filePath);
}
