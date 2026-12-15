// Site and Tailscale access toggles (deploy/claude-web-access). State is read straight from the
// root-owned files the helper maintains; switching goes through the helper via a sudoers rule.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.ts';

export type AccessPaths = Config['access'];

export interface AccessToggle {
  /** Site id from the registry, or 'tailscale'. */
  id: string;
  kind: 'site' | 'tailscale';
  name: string;
  port?: number;
  url?: string;
  tailscaleUrl?: string;
  on: boolean;
  /** ms */
  since?: number;
  /** ms: when the expiry timer switches it off */
  until?: number;
  /** a failed "off" the helper could not finish: access may still be partly open */
  error?: string;
}

export type Runner = (cmd: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const ACCESS_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// Same rules as the helper: anything else is not a site it would switch.
const UPSTREAM_RE = /^127\.0\.0\.1:[0-9]{2,5}$/;
const IP_RE = /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/;
const TS_HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/;

function readKv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

/**
 * null without a flag. Caddy serves while the file exists, so an expired flag still means "on"
 * until the timer removes it; since/until are left out when the file is unreadable.
 */
function readFlag(p: AccessPaths, id: string): { since?: number; until?: number } | null {
  const file = path.join(p.stateDir, `${id}.on`);
  if (!fs.existsSync(file)) return null;
  const kv = readKv(file);
  const since = Number(kv.since) * 1000;
  const until = Number(kv.until) * 1000;
  return kv.since && kv.until && Number.isFinite(since) && Number.isFinite(until) ? { since, until } : {};
}

function readError(p: AccessPaths, id: string): string | undefined {
  try {
    return fs.readFileSync(path.join(p.stateDir, `${id}.err`), 'utf8').split('\n')[0].trim().slice(0, 300) || undefined;
  } catch {
    return undefined;
  }
}

export function listAccess(p: AccessPaths): AccessToggle[] {
  const hosts = readKv(p.hostsFile);
  const ip = IP_RE.test(hosts.PUBLIC_IP || '') ? hosts.PUBLIC_IP : '';
  const tsHost = TS_HOST_RE.test(hosts.TAILSCALE_HOST || '') ? hosts.TAILSCALE_HOST : '';
  let files: string[] = [];
  try {
    files = fs.readdirSync(p.registryDir);
  } catch {
    /* no registry yet */
  }

  const sites: AccessToggle[] = [];
  for (const file of files) {
    if (!file.endsWith('.conf')) continue;
    const id = file.slice(0, -5);
    if (!ACCESS_ID_RE.test(id) || id === 'tailscale') continue;
    const kv = readKv(path.join(p.registryDir, file));
    const port = Number(kv.PORT);
    if (!kv.NAME || !Number.isInteger(port) || port < 1024 || port > 65535 || port === 8787 || !UPSTREAM_RE.test(kv.UPSTREAM || '')) continue;
    const t: AccessToggle = { id, kind: 'site', name: kv.NAME, port, on: false };
    if (ip) t.url = `https://${ip}:${port}`;
    if (tsHost) t.tailscaleUrl = `https://${tsHost}:${port}`;
    const f = readFlag(p, id);
    if (f) Object.assign(t, { on: true }, f);
    const error = readError(p, id);
    if (error) t.error = error;
    sites.push(t);
  }
  sites.sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  if (fs.existsSync(p.tailscaleBin)) {
    const t: AccessToggle = { id: 'tailscale', kind: 'tailscale', name: 'Tailscale', on: fs.existsSync(p.tailscaleNet) };
    const f = t.on ? readFlag(p, 'tailscale') : null;
    if (f) Object.assign(t, f);
    const error = readError(p, 'tailscale');
    if (error) t.error = error;
    sites.push(t);
  }
  return sites;
}

// stderr is what the user sees: keep Node's "Command failed: …" out of it.
const execRunner: Runner = ([file, ...args]) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000 }, (err, stdout, stderr) => {
      let out = String(stderr || '');
      if (err && typeof err.code === 'string') out = `Не удалось запустить ${file}: ${err.code}`;
      else if (err?.killed) out = 'Переключение не завершилось за 30 секунд';
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: out });
    });
  });

/** The privileged helper is installed separately by root. Never run a script from the app tree. */
export async function enableMobileAccess(run: Runner = execRunner): Promise<void> {
  const result = await run(['sudo', '-n', '/usr/local/sbin/claude-web-access', 'on', '@mobile']);
  if (result.code !== 0) {
    const message = result.stderr.match(/^AIWEB_ERROR (.+)$/m)?.[1];
    throw new Error(message || 'На этом VPS требуется обновить системные компоненты AI-web с правами администратора.');
  }
}

export async function setAccess(p: AccessPaths, id: string, on: boolean, run: Runner = execRunner): Promise<void> {
  if (!ACCESS_ID_RE.test(id)) throw new Error('Неверный id');
  const r = await run([...p.helper, on ? 'on' : 'off', id]);
  if (r.code !== 0) {
    const last = r.stderr.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
    throw new Error(last || 'Не удалось переключить доступ');
  }
}

export function registerAccessRoutes(app: FastifyInstance, paths: () => AccessPaths, onChange: (toggles: AccessToggle[]) => void, run?: Runner) {
  app.get('/api/access', async () => ({ toggles: listAccess(paths()) }));

  app.post('/api/access/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'Нужно поле on: true | false' });
    if (!ACCESS_ID_RE.test(id) || !listAccess(paths()).some((t) => t.id === id)) return reply.code(404).send({ error: 'Нет такого переключателя' });
    try {
      await setAccess(paths(), id, on, run);
    } catch (err) {
      onChange(listAccess(paths()));
      return reply.code(500).send({ error: (err as Error).message });
    }
    const toggles = listAccess(paths());
    onChange(toggles);
    return { toggles };
  });
}
