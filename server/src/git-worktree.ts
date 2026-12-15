import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.ts';
import { GitChangesError, git, repository } from './git-changes.ts';

const AUTO_CHAT_BRANCH_RE = /^chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFERRED_BASE_NAMES = ['main', 'master'];

export interface ChatWorktree {
  branch: string;
  cwd: string;
  rollback(): Promise<void>;
}

export interface ChatWorktreeSpec {
  branch: string;
  baseBranch?: string;
}

export interface GitBranch {
  /** Full Git ref, e.g. 'refs/heads/main' or 'refs/remotes/origin/main'. */
  ref: string;
  /** Short display name, e.g. 'main' or 'origin/main'. */
  name: string;
  kind: 'local' | 'remote';
  current?: boolean;
}

export interface GitBranchesResult {
  isRepo: boolean;
  branches: GitBranch[];
  defaultBranch: string | null;
  currentBranch: string | null;
  hasCommits: boolean;
}

export function chatWorktreeOptions(value: unknown): ChatWorktreeSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GitChangesError(400, 'Неверные параметры рабочей копии Git');
  }
  const { branch, baseBranch } = value as { branch?: unknown; baseBranch?: unknown };
  let parsedBranch: string;
  if (branch === undefined) {
    parsedBranch = `chat/${randomUUID()}`;
  } else if (typeof branch !== 'string' || !branch || Buffer.byteLength(branch) > 160 || branch.includes('\0') || branch.startsWith('refs/')) {
    throw new GitChangesError(400, 'Недопустимое имя ветки Git');
  } else {
    parsedBranch = branch;
  }

  let parsedBase: string | undefined;
  if (baseBranch !== undefined) {
    if (
      typeof baseBranch !== 'string' ||
      !baseBranch ||
      Buffer.byteLength(baseBranch) > 256 ||
      baseBranch.includes('\0') ||
      baseBranch.startsWith('-')
    ) {
      throw new GitChangesError(400, 'Недопустимая базовая ветка Git');
    }
    parsedBase = baseBranch;
  }

  return { branch: parsedBranch, baseBranch: parsedBase };
}

export function chatWorktreeBranch(value: unknown): string {
  return chatWorktreeOptions(value).branch;
}

function remoteShortName(ref: string): string | null {
  if (!ref.startsWith('refs/remotes/')) return null;
  const rest = ref.slice('refs/remotes/'.length);
  const slash = rest.indexOf('/');
  return slash > 0 && slash < rest.length - 1 ? rest.slice(slash + 1) : null;
}

async function inspectBranches(root: string): Promise<Omit<GitBranchesResult, 'isRepo'>> {
  const { stdout } = await git(root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%00%(symref)%00%(HEAD)',
    'refs/heads',
    'refs/remotes',
  ]);

  const local: GitBranch[] = [];
  const remote: GitBranch[] = [];
  const remoteHeads: { remote: string; target: string }[] = [];
  let currentRef: string | null = null;
  let currentBranch: string | null = null;

  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const [ref, symref, head] = line.split('\0');
    if (!ref) continue;
    if (ref.startsWith('refs/heads/')) {
      const name = ref.slice('refs/heads/'.length);
      const current = head === '*';
      if (current) {
        currentRef = ref;
        currentBranch = name;
      }
      local.push({ ref, name, kind: 'local', ...(current ? { current: true } : {}) });
    } else if (ref.startsWith('refs/remotes/')) {
      if (symref) {
        const rest = ref.slice('refs/remotes/'.length);
        const slash = rest.indexOf('/');
        if (slash > 0 && rest.slice(slash + 1) === 'HEAD') {
          remoteHeads.push({ remote: rest.slice(0, slash), target: symref });
        }
        continue;
      }
      remote.push({ ref, name: ref.slice('refs/remotes/'.length), kind: 'remote' });
    }
  }

  const localByName = new Map(local.map((b) => [b.name, b.ref]));
  const remoteByRef = new Set(remote.map((b) => b.ref));

  const pickRemoteHeadTarget = (target: string): string | null => {
    const short = remoteShortName(target);
    if (short && localByName.has(short)) return localByName.get(short)!;
    if (remoteByRef.has(target)) return target;
    return null;
  };

  let defaultBranch: string | null = null;
  const originHead = remoteHeads.find((h) => h.remote === 'origin');
  if (originHead) defaultBranch = pickRemoteHeadTarget(originHead.target);
  if (!defaultBranch) {
    for (const h of remoteHeads) {
      defaultBranch = pickRemoteHeadTarget(h.target);
      if (defaultBranch) break;
    }
  }
  if (!defaultBranch) {
    for (const name of PREFERRED_BASE_NAMES) {
      const localMatch = localByName.get(name);
      if (localMatch) { defaultBranch = localMatch; break; }
    }
  }
  if (!defaultBranch) {
    for (const name of PREFERRED_BASE_NAMES) {
      const originRef = `refs/remotes/origin/${name}`;
      if (remoteByRef.has(originRef)) { defaultBranch = originRef; break; }
    }
  }
  if (!defaultBranch) {
    for (const name of PREFERRED_BASE_NAMES) {
      const anyRemote = remote.find((b) => remoteShortName(b.ref) === name);
      if (anyRemote) { defaultBranch = anyRemote.ref; break; }
    }
  }
  if (!defaultBranch) {
    defaultBranch = currentRef ?? local[0]?.ref ?? remote[0]?.ref ?? null;
  }

  const rankLocal = (b: GitBranch) => {
    if (b.ref === defaultBranch) return 0;
    if (b.current) return 1;
    if (AUTO_CHAT_BRANCH_RE.test(b.name)) return 3;
    return 2;
  };
  const orderedLocal = [...local].sort((a, b) => rankLocal(a) - rankLocal(b));

  const originDefaultRef = originHead?.target ?? null;
  const rankRemote = (b: GitBranch) => {
    if (b.ref === defaultBranch) return 0;
    if (b.ref === originDefaultRef) return 1;
    const short = remoteShortName(b.ref);
    if (short && AUTO_CHAT_BRANCH_RE.test(short)) return 3;
    return 2;
  };
  const orderedRemote = [...remote].sort((a, b) => rankRemote(a) - rankRemote(b));

  const branches = [...orderedLocal, ...orderedRemote];
  const hasCommits = branches.length > 0
    ? true
    : await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).then(() => true, () => false);

  return { branches, defaultBranch, currentBranch, hasCommits };
}

export async function listGitBranches(cwd: string): Promise<GitBranchesResult> {
  const dir = await fs.stat(cwd).catch(() => null);
  if (!dir?.isDirectory()) {
    return { isRepo: false, branches: [], defaultBranch: null, currentBranch: null, hasCommits: false };
  }
  const root = await repository(cwd);
  if (!root) {
    return { isRepo: false, branches: [], defaultBranch: null, currentBranch: null, hasCommits: false };
  }
  try {
    const info = await inspectBranches(root);
    return { isRepo: true, ...info };
  } catch (err) {
    if (err instanceof GitChangesError) throw err;
    console.error('[git worktree] branches:', err);
    throw new GitChangesError(503, 'Не удалось получить список веток Git');
  }
}

async function resolveRefCommit(root: string, ref: string): Promise<string | null> {
  const shown = await git(root, ['show-ref', '--verify', '--', ref]).then((r) => r.stdout.trim(), () => null);
  if (!shown) return null;
  const oid = shown.split(/\s+/)[0];
  if (!oid) return null;
  return git(root, ['rev-parse', '--verify', '--end-of-options', `${oid}^{commit}`]).then((r) => r.stdout.trim(), () => null);
}

async function resolveBaseCommit(root: string, baseBranch?: string): Promise<string> {
  if (baseBranch !== undefined) {
    let commit: string | null = null;
    if (baseBranch.startsWith('refs/heads/') || baseBranch.startsWith('refs/remotes/')) {
      const valid = await git(root, ['check-ref-format', baseBranch]).then(() => true, () => false);
      if (!valid) throw new GitChangesError(400, 'Недопустимая базовая ветка Git');
      commit = await resolveRefCommit(root, baseBranch);
    } else if (baseBranch.startsWith('refs/')) {
      throw new GitChangesError(400, 'Недопустимая базовая ветка Git');
    } else {
      const valid = await git(root, ['check-ref-format', '--branch', baseBranch]).then((r) => r.stdout === `${baseBranch}\n`, () => false);
      if (!valid) throw new GitChangesError(400, 'Недопустимая базовая ветка Git');
      commit = await resolveRefCommit(root, `refs/heads/${baseBranch}`)
        ?? await resolveRefCommit(root, `refs/remotes/${baseBranch}`);
    }
    if (!commit) throw new GitChangesError(400, 'Выбранная базовая ветка не найдена в Git-репозитории');
    return commit;
  }

  const { defaultBranch } = await inspectBranches(root);
  const commit = defaultBranch
    ? await resolveRefCommit(root, defaultBranch)
    : await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).then((r) => r.stdout.trim(), () => null);
  if (!commit) throw new GitChangesError(400, 'Сначала создайте коммит в выбранном Git-репозитории');
  return commit;
}

export async function createChatWorktree(
  cwd: string,
  branchOrSpec: string | ChatWorktreeSpec,
  storage = path.join(DATA_DIR, 'worktrees'),
): Promise<ChatWorktree> {
  const spec: ChatWorktreeSpec = typeof branchOrSpec === 'string' ? { branch: branchOrSpec } : branchOrSpec;
  try {
    return await createWorktree(cwd, spec, storage);
  } catch (err) {
    if (err instanceof GitChangesError) throw err;
    console.error('[git worktree] create:', err);
    throw new GitChangesError(503, 'Не удалось создать рабочую копию Git');
  }
}

async function createWorktree(cwd: string, spec: ChatWorktreeSpec, storage: string): Promise<ChatWorktree> {
  const { branch, baseBranch } = spec;
  const root = await repository(cwd);
  if (!root) throw new GitChangesError(400, 'В выбранной папке нет Git-репозитория');
  const validBranch = await git(root, ['check-ref-format', '--branch', branch]).then(r => r.stdout === `${branch}\n`, () => false);
  if (!validBranch) throw new GitChangesError(400, 'Недопустимое имя ветки Git');
  const commit = await resolveBaseCommit(root, baseBranch);

  const relative = path.relative(await fs.realpath(root), await fs.realpath(cwd));
  if (relative) {
    const kind = await git(root, ['cat-file', '-t', `${commit}:${relative}`]).then(r => r.stdout.trim(), () => null);
    if (kind !== 'tree') throw new GitChangesError(400, 'Выбранной вложенной папки нет в выбранной базовой ветке Git');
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
