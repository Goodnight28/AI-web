import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { git, repository } from '../git-changes.ts';
import { ProjectError } from './project-types.ts';

const exec = promisify(execFile);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCP_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([^:\s].*)$/;
const HOST_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/;
const CLONE_TIMEOUT_MS = 5 * 60_000;

export class RepoCloneError extends Error {
  readonly needsGitHub: boolean;
  constructor(message: string, needsGitHub = false) {
    super(message);
    this.needsGitHub = needsGitHub;
  }
}

export function safeTeamId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_RE.test(value.trim()) ? value.trim().toLowerCase() : undefined;
}

function isBlockedHost(host: string) {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower || lower === 'localhost' || lower.endsWith('.localhost')) return true;
  if (lower === '0.0.0.0' || lower === '::' || lower === '::1' || lower.startsWith('127.') || lower.startsWith('169.254.')) return true;
  if (lower.startsWith('::ffff:127.') || lower.startsWith('::ffff:0.') || lower.startsWith('::ffff:169.254.')) return true;
  return !HOST_RE.test(lower);
}

function cleanSegments(rawPath: string): string[] | null {
  if (!rawPath || rawPath.includes('\\') || rawPath.includes('?') || rawPath.includes('#')) return null;
  const segments = rawPath.split('/').filter(Boolean);
  if (!segments.length || segments.some(seg => seg === '.' || seg === '..' || /[\x00-\x1f\x7f]/.test(seg))) return null;
  return segments;
}

function normalizeGitHub(segments: string[]): string {
  if (segments.length !== 2) {
    throw new ProjectError('Укажите ссылку на репозиторий GitHub в формате https://github.com/owner/repo.');
  }
  const [owner, rawRepo] = segments;
  const repo = rawRepo.endsWith('.git') ? rawRepo : `${rawRepo}.git`;
  return `https://github.com/${owner}/${repo}`;
}

/** Validate and normalize a Git remote URL. Never allows local paths, credentials, or unsafe protocols. */
export function normalizeRemoteUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ProjectError('Укажите корректную ссылку на Git-репозиторий.');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 500 || /[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.startsWith('-')) {
    throw new ProjectError('Укажите корректный Git URL (например, https://github.com/org/repo.git).');
  }
  const scp = SCP_RE.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    const [, user, rawHost, rawPath] = scp;
    const host = rawHost.toLowerCase();
    if (isBlockedHost(host)) throw new ProjectError('Укажите публичный или доменный адрес Git-сервера.');
    const segments = cleanSegments(rawPath);
    if (!segments) throw new ProjectError('Проверьте путь к репозиторию в Git URL.');
    if (host === 'github.com') return normalizeGitHub(segments);
    return `${user}@${host}:${segments.join('/')}`;
  }
  let parsed: URL;
  try { parsed = new URL(trimmed); }
  catch { throw new ProjectError('Укажите корректный Git URL (например, https://github.com/org/repo.git).'); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') {
    throw new ProjectError('Поддерживаются только Git-ссылки по HTTPS или SSH.');
  }
  if (parsed.search || parsed.hash) {
    throw new ProjectError('Уберите параметры запроса и фрагмент из ссылки на репозиторий.');
  }
  const host = parsed.hostname.toLowerCase();
  if (isBlockedHost(host)) throw new ProjectError('Укажите публичный или доменный адрес Git-сервера.');
  const segments = cleanSegments(parsed.pathname);
  if (!segments) throw new ProjectError('Проверьте путь к репозиторию в Git URL.');
  if (host === 'github.com') return normalizeGitHub(segments);
  parsed.hostname = host;
  parsed.password = '';
  if (parsed.protocol === 'https:') parsed.username = '';
  parsed.pathname = '/' + segments.join('/');
  return parsed.toString();
}

export function isGitHubUrl(remoteUrl: string): boolean {
  try { return new URL(remoteUrl).hostname.toLowerCase() === 'github.com'; }
  catch { return false; }
}

export async function detectRemoteUrl(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await git(cwd, ['remote', 'get-url', 'origin'], { timeout: 5000 });
    return normalizeRemoteUrl(stdout.trim());
  } catch {
    return null;
  }
}

export function repoDirSlug(name: string, id: string): string {
  const base = name
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 60);
  if (!base || base === '.' || base === '..') return `repo-${id.slice(0, 8)}`;
  return base;
}

export async function resolveCloneDir(
  projectsDir: string,
  repo: { id: string; name: string; remoteUrl: string },
): Promise<{ dir: string; reuse: boolean }> {
  await fs.mkdir(projectsDir, { recursive: true, mode: 0o700 });
  const base = await fs.realpath(projectsDir);
  const slug = repoDirSlug(repo.name, repo.id);
  const expected = repo.remoteUrl.toLowerCase();
  const candidates = [slug, `${slug}-${repo.id.slice(0, 8)}`, `${slug}-${repo.id}`];

  for (const name of candidates) {
    const candidate = join(base, name);
    if (!candidate.startsWith(base + sep)) continue;
    const info = await fs.stat(candidate).catch(() => null);
    if (!info) return { dir: candidate, reuse: false };
    if (!info.isDirectory()) continue;
    const real = await fs.realpath(candidate).catch(() => null);
    if (!real || !real.startsWith(base + sep)) continue;
    const top = await repository(real).catch(() => null);
    if (top && await fs.realpath(top).catch(() => null) === real) {
      const origin = await detectRemoteUrl(real);
      if (origin && origin.toLowerCase() === expected) return { dir: top, reuse: true };
      continue;
    }
    const entries = await fs.readdir(real).catch(() => null);
    if (entries && entries.length === 0) return { dir: real, reuse: false };
  }
  throw new RepoCloneError('Не удалось подобрать свободную папку для клонирования репозитория.');
}

export function classifyCloneError(err: unknown, remoteUrl: string): RepoCloneError {
  if (err instanceof RepoCloneError) return err;
  const e = err as { stderr?: string; message?: string; code?: string | number; killed?: boolean; signal?: string; name?: string };
  const text = `${e?.stderr ?? ''}\n${e?.message ?? ''}`;
  const gh = isGitHubUrl(remoteUrl);
  if (e?.name === 'AbortError' || e?.killed || e?.signal === 'SIGTERM' || /timed out/i.test(text)) {
    return new RepoCloneError('Клонирование заняло слишком много времени. Повторите попытку.', false);
  }
  if (/Authentication failed|could not read Username|terminal prompts disabled|Repository not found|Permission denied|access rights|HTTP Basic|401|403/i.test(text)) {
    return new RepoCloneError(
      gh
        ? 'Нет доступа к репозиторию на GitHub. Подключите GitHub в настройках и проверьте права доступа.'
        : 'Нет доступа к удалённому репозиторию. Проверьте права доступа и авторизацию Git.',
      gh,
    );
  }
  if (/Could not resolve host|Failed to connect|unable to access|Connection refused|Network is unreachable/i.test(text)) {
    return new RepoCloneError('Не удалось подключиться к Git-серверу. Проверьте сеть и повторите.', false);
  }
  return new RepoCloneError('Не удалось склонировать репозиторий. Повторите или выберите папку вручную.', false);
}

export async function cloneRepository(
  remoteUrl: string,
  projectsDir: string,
  repo: { id: string; name: string },
  signal?: AbortSignal,
): Promise<string> {
  const cleanUrl = normalizeRemoteUrl(remoteUrl);
  if (!cleanUrl) throw new RepoCloneError('У репозитория не указана ссылка Git.');
  const { dir, reuse } = await resolveCloneDir(projectsDir, { ...repo, remoteUrl: cleanUrl });
  if (reuse) return dir;

  const base = await fs.realpath(projectsDir);
  const tmpDir = join(base, `.clone-${randomUUID()}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS: '/bin/false',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
  };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];

  try {
    await exec(
      'git',
      [
        '-c', 'core.fsmonitor=false',
        '-c', 'core.quotePath=false',
        '-c', 'core.hooksPath=/dev/null',
        '-c', 'protocol.file.allow=never',
        '-c', 'protocol.ext.allow=never',
        'clone', '--', cleanUrl, tmpDir,
      ],
      { cwd: base, env, timeout: CLONE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal },
    );
    await fs.rmdir(dir).catch(err => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; });
    await fs.rename(tmpDir, dir);
    const top = await repository(dir).catch(() => null);
    if (!top) throw new RepoCloneError('После клонирования не найден Git-репозиторий.');
    return top;
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw classifyCloneError(err, cleanUrl);
  }
}
