import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { geminiEnvironment } from './transport.ts';

interface Window {
  utilization: number;
  resetsAt?: number;
}

export interface GeminiLimits {
  fiveHour: Window;
  sevenDay: Window;
  at: number;
}

const run = promisify(execFile);
const PROFILE = '.gemini/antigravity-cli';
const CREDENTIAL = 'antigravity-oauth-token';
const MAX_AGE = 5 * 60_000;

function resetAt(line: string, at: number): number | undefined {
  const timer = /^Refreshes in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s\s*)?$/.exec(line);
  if (!timer || !timer.slice(1).some(Boolean)) return undefined;
  const [, days, hours, minutes, seconds] = timer;
  return at + (Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000;
}

export function parseGeminiLimits(screen: string, at = Date.now()): GeminiLimits | null {
  const lines = screen.split('\n').map((line) => line.trim()).filter(Boolean);
  const heading = lines.indexOf('GEMINI MODELS');
  if (!lines.some((line) => /Models & Quota$/.test(line)) || heading < 0) return null;
  const end = lines.findIndex((line, i) => i > heading && /^[A-Z][A-Z &]+ MODELS$/.test(line));
  const group = lines.slice(heading + 1, end === -1 ? undefined : end);

  function window(label: string): Window | undefined {
    const title = group.indexOf(label);
    if (title < 0) return;
    const match = /^\[[^\]]+\]\s+(\d+(?:\.\d+)?)%$/.exec(group[title + 1] ?? '');
    const remaining = match ? Number(match[1]) : NaN;
    if (!(remaining >= 0 && remaining <= 100)) return;
    const refresh = group[title + 2] ?? '';
    const resetsAt = resetAt(refresh, at);
    if (resetsAt === undefined && refresh !== 'Quota available') return;
    return { utilization: Math.round((100 - remaining) * 100) / 100, resetsAt };
  }

  const fiveHour = window('Five Hour Limit Remaining');
  const sevenDay = window('Weekly Limit Remaining');
  return fiveHour && sevenDay ? { fiveHour, sevenDay, at } : null;
}

// ACP v1 exposes per-chat context, while the Antigravity CLI displays account
// quotas only in its interactive /usage panel. Run that command in a private
// tmux server with a disposable profile and workspace.
async function probeLimits(binary: string, credential: string): Promise<GeminiLimits | null> {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-web-gemini-quota-'));
  const home = path.join(directory, 'home');
  const workspace = path.join(directory, 'workspace');
  const config = path.join(directory, 'tmux.conf');
  const socket = path.join(directory, 'socket');
  const env: NodeJS.ProcessEnv = {
    ...geminiEnvironment(), HOME: home, SHELL: '/bin/sh', TERM: 'xterm-256color', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local/share'),
  };
  delete env.TMUX;
  const tmux = async (...args: string[]) => (await run('tmux', ['-u', '-S', socket, '-f', config, ...args], {
    cwd: workspace, env, timeout: 2000, maxBuffer: 128 * 1024,
  })).stdout;
  const press = (...keys: string[]) => tmux('send-keys', '-t', 'quota', ...keys);
  const deadline = Date.now() + 22_000;
  async function waitFor<T>(inspect: (screen: string) => T | null): Promise<T> {
    while (Date.now() < deadline) {
      const screen = await tmux('capture-pane', '-p', '-t', 'quota');
      if (screen.includes('Pane is dead')) break;
      const value = inspect(screen);
      if (value !== null) return value;
      await delay(150);
    }
    throw new Error('Antigravity quota panel did not load');
  }
  const waitForScreen = (...patterns: RegExp[]) => waitFor((screen) => patterns.some((pattern) => pattern.test(screen)) ? screen : null);
  const consent = /Terms of Service & Data Use/;
  const trusted = /Do you trust the contents of this project\?/;
  const ready = /^> *(?:Plan mode: research & plan only \(shift\+tab to cycle\))? *$/m;

  try {
    await Promise.all([
      mkdir(workspace),
      mkdir(path.join(home, PROFILE), { recursive: true, mode: 0o700 }),
      writeFile(config, 'set -g remain-on-exit on\nset -g default-shell /bin/sh\nset -g default-terminal tmux-256color\n', { mode: 0o600 }),
    ]);
    // The provider can refresh this copy without touching the logged-in profile.
    const authCopy = path.join(home, PROFILE, CREDENTIAL);
    await copyFile(credential, authCopy, constants.COPYFILE_EXCL);
    await chmod(authCopy, 0o600);
    await tmux('new-session', '-d', '-s', 'quota', '-x', '148', '-y', '48', '-c', workspace, binary, '--mode', 'plan');
    let screen = await waitForScreen(/Choose your color scheme:/, consent, trusted, ready);
    if (screen.includes('Choose your color scheme:')) {
      await press('Enter');
      screen = await waitForScreen(consent, trusted, ready);
    }
    if (consent.test(screen)) {
      if (/^\s*>\s*\[x\] Yes, I agree/m.test(screen)) await press('Enter');
      await waitForScreen(/^\s*>\s*\[ \] Yes, I agree/m);
      await press('Down', 'Right');
      const done = await waitForScreen(/^[^\n]*> +Done *$/m);
      if (!/^\s*\[ \] Yes, I agree/m.test(done)) return null;
      await press('Enter');
      screen = await waitForScreen(trusted, ready);
    }
    if (trusted.test(screen)) {
      if (!screen.includes(workspace) || !/^> Yes, I trust this folder *$/m.test(screen)) return null;
      await press('Enter');
    }
    await waitForScreen(ready);
    await press('Escape');
    // Keep Escape separate from the slash key so the CLI does not read Alt+/.
    await delay(450);
    await waitForScreen(ready);
    await press('/');
    await waitForScreen(/^> \/ *$/m);
    await press('-l', 'usage');
    await waitFor((pane) => /^> \/usage *$/m.test(pane) && /\/usage {2,}View model quota usage/.test(pane) ? true : null);
    await press('Enter');
    return await waitFor(parseGeminiLimits);
  } finally {
    const pane = await tmux('display-message', '-p', '-t', 'quota', '#{pane_dead} #{pane_pid}').catch(() => '');
    const pid = /^0 (\d+)$/.exec(pane.trim())?.[1];
    if (pid) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* The CLI already exited. */ }
    }
    await tmux('kill-server').catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}

let recent: { key: string; until: number; result: Promise<GeminiLimits | null> } | undefined;

export async function geminiLimits(binary: string): Promise<GeminiLimits | null> {
  const credential = path.join(homedir(), PROFILE, CREDENTIAL);
  try {
    const info = await stat(credential);
    if (!info.isFile()) return null;
    const key = `${binary}:${info.ino}:${info.mtimeMs}`;
    if (recent?.key === key && recent.until > Date.now()) return recent.result;
    const result = probeLimits(binary, credential).then(async (limits) => {
      const current = await stat(credential);
      return current.ino === info.ino && current.mtimeMs === info.mtimeMs ? limits : null;
    }).catch(() => null);
    recent = { key, until: Date.now() + MAX_AGE, result };
    return result;
  } catch {
    return null;
  }
}
