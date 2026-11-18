import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes, randomInt } from 'node:crypto';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { Readable, Writable } from 'node:stream';
import { DATA_DIR } from './config.ts';
import { DevToolsPipe } from './browser-devtools.ts';
import { LoginBrowserError, type BrowserRuntime, type BrowserSize } from './login-browser.ts';

const exec = promisify(execFile);
export const LOGIN_BROWSER_DIR = path.join(DATA_DIR, 'login-browser');
interface RuntimeConfig { chrome: string; xvfb: string; x11vnc: string; xauth: string; xclip?: string; libraryPath?: string }
const PROVIDER_HOSTS = new Set(['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com', 'auth.openai.com', 'auth0.openai.com', 'chatgpt.com']);
export function validLoginUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && PROVIDER_HOSTS.has(u.hostname);
  } catch { return false; }
}
export function browserAvailability(dir = LOGIN_BROWSER_DIR): { available: boolean; reason?: string } {
  try {
    const cfg: RuntimeConfig = JSON.parse(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8'));
    if (![cfg.chrome, cfg.xvfb, cfg.x11vnc, cfg.xauth].every((p) => fs.existsSync(p))) throw new Error();
    if (fs.existsSync(path.join(dir, 'sandbox-required'))) return { available: false, reason: 'Браузер установлен. Администратору нужно разрешить его системную изоляцию.' };
    return { available: true };
  } catch { return { available: false, reason: 'Chromium пока не установлен на сервере.' }; }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve); });
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
async function waitUntil(check: () => Promise<boolean> | boolean, children: ChildProcess[], timeout = 8000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (children.some((p) => p.exitCode !== null || p.signalCode !== null)) throw new Error('Browser process exited');
    if (await check()) return;
    await pause(50);
  }
  throw new Error('Browser startup timed out');
}
const portReady = (port: number) => new Promise<boolean>((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  s.setTimeout(150);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => { s.destroy(); resolve(false); });
  s.once('timeout', () => { s.destroy(); resolve(false); });
});

/** Explicit allowlist: no chat credentials, desktop bus or normal browser profile. */
export function runtimeEnvironment(dir: string, display: string, libraryPath?: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']) if (inherited[key]) env[key] = inherited[key];
  return { ...env, DISPLAY: display, XAUTHORITY: path.join(dir, 'xauthority'),
    LD_LIBRARY_PATH: libraryPath || '', XDG_CONFIG_HOME: path.join(dir, 'config'),
    XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_DATA_HOME: path.join(dir, 'data'), XDG_RUNTIME_DIR: path.join(dir, 'run') };
}

/** Real graphical Chromium. All logs go to /dev/null: they may contain OAuth URLs. */
export async function createBrowserRuntime(size: BrowserSize, options: { dir?: string; workspace?: boolean; agent?: boolean } = {}): Promise<BrowserRuntime> {
  const root = options.dir ?? LOGIN_BROWSER_DIR;
  const cfg: RuntimeConfig = JSON.parse(fs.readFileSync(path.join(root, 'runtime.json'), 'utf8'));
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const workspaceHome = options.workspace && !options.agent ? path.join(root, 'workspace') : undefined;
  const xclip = workspaceHome && cfg.xclip;
  if (workspaceHome) fs.mkdirSync(workspaceHome, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(sessions, 'login-'));
  fs.chmodSync(dir, 0o700);
  const profile = path.join(workspaceHome ?? dir, 'profile');
  const authFile = path.join(dir, 'xauthority');
  const passwordFile = path.join(dir, 'vnc-password');
  const password = randomBytes(6).toString('base64'); // VNC uses eight bytes, never an account password
  fs.writeFileSync(authFile, '', { mode: 0o600 });
  fs.writeFileSync(passwordFile, password + '\n', { mode: 0o600 });
  let display: number;
  do { display = randomInt(1000, 16000); } while (fs.existsSync(`/tmp/.X11-unix/X${display}`) || fs.existsSync(`/tmp/.X${display}-lock`));
  const env = runtimeEnvironment(dir, `:${display}`, cfg.libraryPath);
  if (workspaceHome || options.agent) env.HOME = workspaceHome ?? dir;
  fs.mkdirSync(env.XDG_RUNTIME_DIR!, { mode: 0o700 });
  const children: ChildProcess[] = [];
  const exited = new Set<() => void>();
  let closing: Promise<void> | undefined;
  let opened = false;
  let chrome: ChildProcess | undefined;
  let devtools: DevToolsPipe | undefined;
  const child = (bin: string, args: string[], debug = false) => {
    const p = spawn('/usr/bin/prlimit', ['--core=0', '--', bin, ...args], {
      env, stdio: debug ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore', detached: true, cwd: dir,
    });
    // Attach immediately, including spawn failures; callers get a generic error.
    p.on('error', () => { for (const h of exited) h(); });
    p.on('exit', () => { if (!closing) for (const h of exited) h(); });
    children.push(p); return p;
  };
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      exited.clear();
      devtools?.close();
      const browser = chrome;
      if (workspaceHome && browser?.pid && browser.exitCode === null && browser.signalCode === null) {
        // Give Chromium a chance to save cookies and tabs before stopping its display.
        try { process.kill(browser.pid, 'SIGTERM'); } catch {}
        await Promise.race([new Promise<void>((r) => browser.once('exit', () => r())), pause(1200)]);
      }
      for (const p of [...children].reverse()) if (p.pid && p.exitCode === null) { try { process.kill(-p.pid, 'SIGTERM'); } catch {} }
      // Reap processes before deleting the profile; Chromium writes files while exiting.
      await Promise.all(children.map(async (p) => {
        if (p.exitCode !== null || p.signalCode !== null) return;
        await Promise.race([new Promise<void>((r) => p.once('exit', () => r())), pause(1500)]);
        if (p.pid) { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }
      }));
      // Crashpad daemons create separate process groups. Match only this
      // session's private database, never another browser's crash handler.
      const helpers: number[] = [];
      for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
        try {
          if (path.basename(fs.readlinkSync(`/proc/${pid}/exe`)) !== 'chrome_crashpad_handler') continue;
          const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
          if (!args.some((a) => a.startsWith(`--database=${dir}/`) || (workspaceHome && a.startsWith(`--database=${workspaceHome}/`)))) continue;
          const n = Number(pid); helpers.push(n); process.kill(n, 'SIGTERM');
        } catch { /* process already exited */ }
      }
      if (helpers.length) await pause(100);
      for (const pid of helpers) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      fs.rmSync(dir, { recursive: true, force: true });
    })();
    return closing;
  };
  try {
    await exec(cfg.xauth, ['-f', authFile, 'add', `:${display}`, '.', randomBytes(16).toString('hex')], { env });
    child(cfg.xvfb, [`:${display}`, '-screen', '0', `${size.width}x${size.height}x24`, '-nolisten', 'tcp', '-auth', authFile]);
    await waitUntil(() => fs.existsSync(`/tmp/.X11-unix/X${display}`), children);
    const port = await freePort();
    child(cfg.x11vnc, [
      '-display', `:${display}`, '-auth', authFile, '-localhost', '-listen', '127.0.0.1', '-rfbport', String(port),
      '-passwdfile', passwordFile, '-forever', '-shared', '-noxdamage', '-nosel', '-noclipboard', '-quiet',
      ...(options.agent ? ['-viewonly'] : []),
    ]);
    await waitUntil(() => portReady(port), children);
    return {
      port, password,
      onExit(h) { exited.add(h); },
      ...(xclip ? {
        async readClipboard() {
          try {
            const { stdout } = await exec('/usr/bin/prlimit', ['--core=0', '--', xclip, '-selection', 'clipboard', '-out', '-target', 'UTF8_STRING'], {
              env, cwd: dir, encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024,
            });
            return stdout;
          } catch (error) {
            const code = (error as { code?: number | string }).code;
            if (code === 1) return ''; // No text selection on this display.
            if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new LoginBrowserError(413, 'Текст слишком большой. Скопируйте его по частям.');
            throw new LoginBrowserError(502, 'Не удалось прочитать буфер Chromium.');
          }
        },
      } : {}),
      ...(options.agent ? {
        devtools: async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
          if (!devtools) throw new Error('Chromium не запущен');
          return devtools.request(method, params, sessionId);
        },
      } : {}),
      async open(url) {
        if (!workspaceHome && !options.agent && !validLoginUrl(url)) throw new Error('Недопустимая страница входа');
        if (opened || closing) throw new Error('Браузер уже открыт');
        opened = true;
        chrome = child(cfg.chrome, [
          `--user-data-dir=${profile}`, `--window-size=${size.width},${size.height}`, '--window-position=0,0',
          '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking',
          '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter', '--disable-extensions',
          '--disable-features=Translate,MediaRouter', '--password-store=basic', '--disable-save-password-bubble',
          '--disable-session-crashed-bubble', '--disable-dev-shm-usage',
          ...(options.agent ? ['--remote-debugging-pipe', '--new-window', url]
            : workspaceHome ? ['--restore-last-session'] : size.width < 600 ? [`--app=${url}`] : ['--new-window', url]),
        ], options.agent);
        if (options.agent) devtools = new DevToolsPipe(chrome.stdio[3] as Writable, chrome.stdio[4] as Readable);
        await pause(700);
        if (children.some((p) => !p.pid || p.exitCode !== null || p.signalCode !== null)) throw new Error('Не удалось запустить браузер');
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}
