import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes, randomInt } from 'node:crypto';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { DATA_DIR } from './config.ts';
import { GOOGLE_SETUP_URL, SHEETS_SETUP_URL, readClientDownload } from './google-setup.ts';
import { DevToolsPipe } from './browser-devtools.ts';
import { isGoogleProvider, LoginBrowserError, type BrowserRuntime, type BrowserSize, type LoginProvider } from './login-browser.ts';

const exec = promisify(execFile);
export const LOGIN_BROWSER_DIR = path.join(DATA_DIR, 'login-browser');

// Separate from the work browser, agent and every other login provider.
const googleHome = (root: string) => path.join(root, 'google-login');
export function remembersGoogle(root = LOGIN_BROWSER_DIR) {
  return fs.lstatSync(googleHome(root), { throwIfNoEntry: false })?.isDirectory() === true;
}
export function setGoogleProfile(enabled: boolean, root = LOGIN_BROWSER_DIR) {
  const home = googleHome(root);
  if (!enabled) return fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!remembersGoogle(root)) throw new Error('Invalid browser profile');
  fs.chmodSync(home, 0o700);
}

export function prepareGoogleProfile(profile: string, downloads: string) {
  fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
  const prefs = path.join(profile, 'Default', 'Preferences');
  fs.mkdirSync(path.dirname(prefs), { recursive: true, mode: 0o700 });
  const current = fs.existsSync(prefs) ? JSON.parse(fs.readFileSync(prefs, 'utf8')) : {};
  // Keep Chromium settings across launches, but never reuse a previous OAuth download.
  current.download = { ...current.download, default_directory: downloads, prompt_for_download: false };
  current.credentials_enable_service = false;
  current.profile = { ...current.profile, password_manager_enabled: false };
  fs.writeFileSync(prefs + '.tmp', JSON.stringify(current), { mode: 0o600 });
  fs.renameSync(prefs + '.tmp', prefs);
}

// SIGTERM can drop freshly issued cookies. Ask Chromium to close its windows
// normally on this login's private Xvfb display, without enabling DevTools.
// There is no window manager on Xvfb, so the windows are direct children.
const closeLoginWindows = `
import ctypes as c
x = c.CDLL('libX11.so.6')
x.XOpenDisplay.restype = c.c_void_p
display = c.c_void_p(x.XOpenDisplay(None))
if not display: raise SystemExit(1)
window = c.c_ulong
class ClientMessage(c.Structure):
    _fields_ = [('type', c.c_int), ('serial', c.c_ulong), ('sent', c.c_int),
                ('display', c.c_void_p), ('window', window), ('message', c.c_ulong),
                ('format', c.c_int), ('data', c.c_long * 5)]
class Event(c.Union):
    _fields_ = [('client', ClientMessage), ('padding', c.c_long * 24)]
root, parent, children, count = window(), window(), c.POINTER(window)(), c.c_uint()
if not x.XQueryTree(display, window(x.XDefaultRootWindow(display)), c.byref(root),
                    c.byref(parent), c.byref(children), c.byref(count)): raise SystemExit(1)
event = Event()
event.client.type = 33  # ClientMessage
event.client.display = display
event.client.message = x.XInternAtom(display, b'WM_PROTOCOLS', 0)
event.client.format = 32
event.client.data[0] = x.XInternAtom(display, b'WM_DELETE_WINDOW', 0)
for target in children[:count.value]:
    event.client.window = target
    x.XSendEvent(display, window(target), 0, 0, c.byref(event))
x.XFlush(display)
x.XCloseDisplay(display)
`;

export function browserDisplay({ width, height, devicePixelRatio = 1 }: BrowserSize) {
  // Xvfb allocates physical pixels. Bound each edge and the total framebuffer to a 4K pixel budget.
  const density = Math.min(
    Number.isFinite(devicePixelRatio) ? Math.max(1, devicePixelRatio) : 1,
    3, 4096 / Math.max(width, height), Math.sqrt((3840 * 2160) / (width * height)),
  );
  return { density, pixelWidth: Math.floor(width * density), pixelHeight: Math.floor(height * density) };
}

interface RuntimeConfig { chrome: string; xvfb: string; x11vnc: string; xauth: string; xclip?: string; libraryPath?: string }
const CLAUDE_HOSTS = new Set(['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com']);
const PROVIDER_HOSTS = new Set([...CLAUDE_HOSTS, 'auth.openai.com', 'auth0.openai.com', 'chatgpt.com']);
export function validLoginUrl(value: string, provider?: LoginProvider): boolean {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    if (provider === 'connector') {
      // The OAuth adapter separately validates the discovered public host.
      const redirects = u.searchParams.getAll('redirect_uri');
      return redirects.length === 1 && /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/.test(redirects[0])
        && u.searchParams.get('response_type') === 'code' && u.searchParams.get('code_challenge_method') === 'S256'
        && !!u.searchParams.get('state') && !!u.searchParams.get('code_challenge');
    }
    if (provider === 'google-setup') return value === GOOGLE_SETUP_URL;
    if (provider === 'google-sheets-setup') return value === SHEETS_SETUP_URL;
    if (isGoogleProvider(provider)) {
      const redirects = u.searchParams.getAll('redirect_uri');
      return u.hostname === 'accounts.google.com' && u.pathname === '/o/oauth2/v2/auth'
        && redirects.length === 1 && /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/.test(redirects[0]);
    }
    if (provider === 'gemini') {
      if (u.hostname !== 'accounts.google.com' || (u.pathname !== '/o/oauth2/auth' && u.pathname !== '/o/oauth2/v2/auth')) return false;
      const redirects = u.searchParams.getAll('redirect_uri');
      if (redirects.length !== 1) return false;
      const callback = new URL(redirects[0]);
      return callback.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname)
        && !!callback.port && callback.pathname === '/auth/callback' && !callback.username && !callback.password;
    }
    return (provider === 'claude' ? CLAUDE_HOSTS : PROVIDER_HOSTS).has(u.hostname);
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

// Login can consume a copied code on this isolated X display. Only the interactive
// workspace supports writing to the clipboard. Agent displays get neither operation.
export function browserClipboard(mode: 'login' | 'workspace' | 'agent', xclip: string | undefined, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Pick<BrowserRuntime, 'readClipboard' | 'setClipboard'> {
  if (mode === 'agent' || !xclip) return {};
  const args = ['--core=0', '--', xclip, '-selection', 'clipboard', '-target', 'UTF8_STRING'];
  const readClipboard = async () => {
    try {
      const { stdout } = await exec('/usr/bin/prlimit', [...args, '-out'], {
        env, cwd, signal, encoding: 'utf8', timeout: 2000, maxBuffer: mode === 'login' ? 8192 : 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      const code = (error as { code?: number | string }).code;
      if (code === 1) return ''; // No text selection on this display.
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new LoginBrowserError(413, mode === 'login' ? 'Скопируйте только код входа в браузере на сервере.' : 'Текст слишком большой. Скопируйте его по частям.');
      throw new LoginBrowserError(502, 'Не удалось прочитать буфер Chromium.');
    }
  };
  if (mode === 'login') return { readClipboard };
  return {
    readClipboard,
    async setClipboard(text: string) {
      const writer = spawn('/usr/bin/prlimit', [...args, '-in', '-quiet'], {
        cwd, env, signal, stdio: ['pipe', 'ignore', 'ignore'],
      });
      let failed = false;
      writer.on('error', () => { failed = true; });
      writer.stdin.on('error', () => { failed = true; });
      writer.stdin.end(text, 'utf8');
      try {
        // A foreground xclip owns CLIPBOARD until another application claims it or this session closes.
        await waitUntil(async () => {
          if (failed || signal.aborted) throw new Error();
          try { return await readClipboard() === text; } catch { return false; }
        }, [writer], 2500);
      } catch {
        writer.kill();
        throw new LoginBrowserError(502, 'Не удалось передать текст в Chromium.');
      }
    },
  };
}

/** Explicit allowlist: no chat credentials, desktop bus or normal browser profile. */
export function runtimeEnvironment(dir: string, display: string, libraryPath?: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']) if (inherited[key]) env[key] = inherited[key];
  return { ...env, DISPLAY: display, XAUTHORITY: path.join(dir, 'xauthority'),
    LD_LIBRARY_PATH: libraryPath || '', XDG_CONFIG_HOME: path.join(dir, 'config'),
    XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_DATA_HOME: path.join(dir, 'data'), XDG_RUNTIME_DIR: path.join(dir, 'run') };
}

// A new VNC server and password for each controller, on the agent's existing X display.
// Its lifetime is independent of the view-only server, Chromium and Xvfb.
function agentController(bin: string, dir: string, env: NodeJS.ProcessEnv) {
  let stopped = false;
  let current: { close(): Promise<void> } | undefined;
  return {
    async open() {
      if (stopped || current) throw new LoginBrowserError(409, 'Управление браузером сейчас недоступно.');
      const password = randomBytes(6).toString('base64');
      const file = path.join(dir, 'control-' + randomBytes(12).toString('hex'));
      fs.writeFileSync(file, password + '\n', { mode: 0o600, flag: 'wx' });
      // -autoport asks this child to bind and report its own available port.
      // Never discover the controller by probing an address that another process could occupy.
      const child = spawn('/usr/bin/prlimit', ['--core=0', '--', bin,
        '-display', env.DISPLAY!, '-auth', env.XAUTHORITY!, '-localhost', '-listen', '127.0.0.1', '-no6',
        '-autoport', String(randomInt(20000, 48000)), '-passwdfile', file, '-noremote', '-forever',
        '-nosel', '-noclipboard', '-noxdamage', '-quiet',
      ], { cwd: dir, env, stdio: ['ignore', 'pipe', 'ignore'] });
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      let closing: Promise<void> | undefined;
      function close(): Promise<void> {
        return closing ??= (async () => {
          if (child.exitCode === null && child.signalCode === null && child.pid) child.kill('SIGTERM');
          const force = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null && child.pid) child.kill('SIGKILL');
          }, 1200).unref();
          try { await closed; } finally {
            clearTimeout(force);
            fs.rmSync(file, { force: true });
            if (current === slot) current = undefined;
          }
        })();
      }
      const slot = current = { close };
      void closed.then(close);
      try {
        const port = await new Promise<number>((resolve, reject) => {
          const fail = () => reject(new LoginBrowserError(503, 'Не удалось открыть управление браузером.'));
          const timer = setTimeout(fail, 8000).unref();
          let output = '';
          const read = (chunk: Buffer) => {
            output = (output + chunk.toString('ascii')).slice(-1024);
            const value = Number(output.match(/(?:^|\n)PORT=(\d+)\r?\n/)?.[1]);
            if (value > 0 && value <= 65535) { clearTimeout(timer); child.stdout.off('data', read); resolve(value); }
          };
          child.stdout.on('data', read);
          child.on('error', fail);
          void closed.then(() => { clearTimeout(timer); fail(); });
        });
        if (stopped || closing || child.exitCode !== null || child.signalCode !== null) throw new LoginBrowserError(409, 'Браузер закрывается.');
        return { port, password, close };
      } catch (error) {
        await close();
        throw error;
      }
    },
    async stop() { stopped = true; await current?.close(); },
  };
}

/** Real graphical Chromium. All logs go to /dev/null: they may contain OAuth URLs. */
export async function createBrowserRuntime(size: BrowserSize, options: { dir?: string; workspace?: boolean; agent?: boolean } = {}): Promise<BrowserRuntime> {
  const displaySize = browserDisplay(size);
  const root = options.dir ?? LOGIN_BROWSER_DIR;
  const cfg: RuntimeConfig = JSON.parse(fs.readFileSync(path.join(root, 'runtime.json'), 'utf8'));
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const workspaceHome = options.workspace && !options.agent ? path.join(root, 'workspace') : undefined;
  const xclip = [cfg.xclip, path.join(root, 'runtime/usr/bin/xclip'), '/usr/bin/xclip']
    .find((file) => file && fs.existsSync(file));
  if (workspaceHome) fs.mkdirSync(workspaceHome, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(sessions, 'login-'));
  fs.chmodSync(dir, 0o700);
  let profile = path.join(workspaceHome ?? dir, 'profile');
  let savedGoogle = false;
  const authFile = path.join(dir, 'xauthority');
  const passwordFile = path.join(dir, 'vnc-password');
  const password = randomBytes(6).toString('base64'); // VNC uses eight bytes, never an account password
  fs.writeFileSync(authFile, '', { mode: 0o600 });
  fs.writeFileSync(passwordFile, password + '\n', { mode: 0o600 });
  let display: number;
  do { display = randomInt(1000, 16000); } while (fs.existsSync(`/tmp/.X11-unix/X${display}`) || fs.existsSync(`/tmp/.X${display}-lock`));
  const env = runtimeEnvironment(dir, `:${display}`, cfg.libraryPath);
  if (workspaceHome || options.agent) env.HOME = workspaceHome ?? dir;
  const controller = options.agent ? agentController(cfg.x11vnc, dir, env) : undefined;
  fs.mkdirSync(env.XDG_RUNTIME_DIR!, { mode: 0o700 });
  const children: ChildProcess[] = [];
  const sessionActions = new AbortController();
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
      sessionActions.abort();
      devtools?.close();
      await controller?.stop();
      const browser = chrome;
      if ((workspaceHome || savedGoogle) && browser?.pid && browser.exitCode === null && browser.signalCode === null) {
        // Give Chromium a chance to save cookies and tabs before stopping its display.
        const stopped = new Promise<void>((resolve) => browser.once('exit', () => resolve()));
        try {
          if (savedGoogle) await exec('/usr/bin/python3', ['-I', '-c', closeLoginWindows], { env, timeout: 1000 });
          else process.kill(browser.pid, 'SIGTERM');
          await Promise.race([stopped, pause(savedGoogle ? 4000 : 1200)]);
        } catch { /* Fall back to process-group cleanup below. */ }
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
    child(cfg.xvfb, [`:${display}`, '-screen', '0', `${displaySize.pixelWidth}x${displaySize.pixelHeight}x24`, '-nolisten', 'tcp', '-auth', authFile]);
    await waitUntil(() => fs.existsSync(`/tmp/.X11-unix/X${display}`), children);
    const port = await freePort();
    child(cfg.x11vnc, [
      '-display', `:${display}`, '-auth', authFile, '-localhost', '-listen', '127.0.0.1', '-rfbport', String(port),
      '-passwdfile', passwordFile, '-forever', '-shared', '-nosel', '-noclipboard', '-quiet',
      // Use Xvfb damage hints to pick up small changes promptly on the HiDPI desktop.
      ...(workspaceHome || displaySize.density > 1 ? ['-xdamage', '-wait', '12', '-defer', '8'] : ['-noxdamage']),
      ...(options.agent ? ['-viewonly', '-noremote', '-no6'] : []),
    ]);
    await waitUntil(() => portReady(port), children);
    return {
      port, password, display: env.DISPLAY,
      onExit(h) { exited.add(h); },
      ...browserClipboard(options.agent ? 'agent' : workspaceHome ? 'workspace' : 'login', xclip, dir, env, sessionActions.signal),
      ...(workspaceHome ? {
        async navigate(url: string) {
          if (closing || !chrome?.pid || chrome.exitCode !== null || chrome.signalCode !== null) {
            throw new LoginBrowserError(409, 'Сеанс браузера закрыт.');
          }
          // Chromium forwards this launch to the window that already owns this profile.
          const opener = spawn('/usr/bin/prlimit', ['--core=0', '--', cfg.chrome, `--user-data-dir=${profile}`, '--', url], {
            cwd: dir, env, stdio: 'ignore', signal: sessionActions.signal, timeout: 5000, killSignal: 'SIGKILL',
          });
          const [code] = await once(opener, 'exit');
          if (code !== 0) throw new LoginBrowserError(502, 'Не удалось открыть вкладку Chromium.');
        },
      } : {}),
      ...(options.agent ? {
        async controlConnection() {
          if (closing || !chrome?.pid || chrome.exitCode !== null || chrome.signalCode !== null) throw new LoginBrowserError(409, 'Браузер не открыт.');
          return controller!.open();
        },
        devtools: async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
          if (!devtools) throw new Error('Chromium не запущен');
          return devtools.request(method, params, sessionId);
        },
      } : {}),
      readClientDownload: () => readClientDownload(path.join(dir, 'Downloads')),
      async open(url, provider) {
        if (!workspaceHome && !options.agent && !validLoginUrl(url, provider)) throw new Error('Недопустимая страница входа');
        if (opened || closing) throw new Error('Браузер уже открыт');
        opened = true;
        if (!workspaceHome && !options.agent && isGoogleProvider(provider)) {
          savedGoogle = remembersGoogle(root);
          if (savedGoogle) profile = path.join(googleHome(root), 'profile');
          env.HOME = dir;
          prepareGoogleProfile(profile, path.join(dir, 'Downloads'));
        }
        chrome = child(cfg.chrome, [
          `--user-data-dir=${profile}`, `--window-size=${size.width},${size.height}`, '--window-position=0,0',
          ...(savedGoogle ? [`--disk-cache-dir=${path.join(dir, 'cache')}`, '--disk-cache-size=33554432'] : []),
          ...(size.devicePixelRatio !== undefined ? [`--force-device-scale-factor=${displaySize.density}`] : []),
          '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking',
          '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter', '--disable-extensions',
          '--disable-features=Translate,MediaRouter', '--password-store=basic', '--disable-save-password-bubble',
          '--disable-session-crashed-bubble', '--disable-dev-shm-usage',
          ...(options.agent ? ['--remote-debugging-pipe', '--new-window', url]
            : workspaceHome ? ['--restore-last-session'] : size.width < 600 && provider !== 'gemini' ? [`--app=${url}`] : ['--new-window', url]),
        ], options.agent);
        if (options.agent) devtools = new DevToolsPipe(chrome.stdio[3] as Writable, chrome.stdio[4] as Readable);
        await pause(700);
        if (children.some((p) => !p.pid || p.exitCode !== null || p.signalCode !== null)) throw new Error('Не удалось запустить браузер');
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}
