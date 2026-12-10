import fs from 'node:fs';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import type { CodexAccount } from './codex/account.ts';
import { LoginBrowserError, type LoginAttempt, type LoginProviderAdapter } from './login-browser.ts';
import { validLoginUrl } from './login-browser-runtime.ts';

export interface ProviderAccount { installed: boolean; loggedIn: boolean; plan?: string }
export function claudeAccountInfo(value: unknown): ProviderAccount {
  const a = value as Record<string, unknown> | null;
  if (!a || typeof a.loggedIn !== 'boolean') throw new Error('Не удалось проверить вход в Claude');
  const plan = typeof a.subscriptionType === 'string' ? a.subscriptionType : '';
  const names: Record<string, string> = { max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise' };
  return { installed: true, loggedIn: a.loggedIn, ...(a.loggedIn && names[plan.toLowerCase()] ? { plan: names[plan.toLowerCase()] } : {}) };
}

function subscriptionEnv() {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
}

export class ClaudeLogin implements LoginProviderAdapter {
  private cli: () => string;
  constructor(cli: () => string) { this.cli = cli; }
  async status(): Promise<ProviderAccount> {
    if (!fs.existsSync(this.cli())) return { installed: false, loggedIn: false };
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(this.cli(), ['auth', 'status', '--json'], { env: subscriptionEnv(), cwd: os.homedir(), timeout: 7000, maxBuffer: 64 * 1024 }, (error, out) => {
        // Logged out CLIs may exit non-zero with a perfectly valid JSON status.
        if (out) resolve(out);
        else reject(new Error('Не удалось проверить вход в Claude'));
      });
    });
    try { return claudeAccountInfo(JSON.parse(stdout)); } catch { throw new Error('Не удалось проверить вход в Claude'); }
  }
  async logout(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      execFile(this.cli(), ['auth', 'logout'], { env: subscriptionEnv(), cwd: os.homedir(), timeout: 7000, maxBuffer: 64 * 1024 }, (err) => err ? reject(new Error('Не удалось выйти из Claude')) : resolve());
    });
  }
  async begin(open: (url: string) => Promise<void>): Promise<LoginAttempt> {
    const env = { ...subscriptionEnv(), BROWSER: '/bin/true' };
    const args = [this.cli(), 'auth', 'login', '--claudeai'];
    // Keep core dumps disabled on the Linux server. macOS has no prlimit.
    const [command, ...argv] = process.platform === 'darwin' ? args : ['/usr/bin/prlimit', '--core=0', '--', ...args];
    const child = spawn(command, argv, { env, cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let settle!: () => void; let fail!: (error: Error) => void;
    const done = new Promise<void>((r, j) => { settle = r; fail = j; });
    void done.catch(() => {});
    let closed = false;
    const exited = new Promise<void>((r) => {
      child.once('error', () => { closed = true; fail(new Error('Claude не запустился')); r(); });
      child.once('exit', (code) => {
        closed = true;
        r();
        if (code !== 0) {
          fail(new LoginBrowserError(502, 'Claude не завершил вход. Начните вход заново и используйте новый код.'));
          return;
        }
        const unconfirmed = new LoginBrowserError(502, 'Не удалось подтвердить подключение Claude. Обновите статус аккаунта.');
        void this.status().then((account) => account.loggedIn ? settle() : fail(unconfirmed), () => fail(unconfirmed));
      });
    });
    const cancel = async () => {
      if (closed) return;
      if (child.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      const timer = setTimeout(() => { if (!closed && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } }, 1000);
      timer.unref();
      await exited; clearTimeout(timer);
    };
    child.stderr.resume(); // Never log CLI output: it can contain OAuth codes.
    child.stdin.on('error', () => fail(new LoginBrowserError(502, 'Не удалось передать код в Claude. Начните вход заново.')));
    let expectedState: string | null = null;
    let manualCallback = false;
    let submitted = false;
    let buffer = '';
    try {
      await new Promise<void>((resolve, reject) => {
        let opening = false;
        const timer = setTimeout(() => reject(new Error('Claude не вернул страницу входа')), 20_000);
        const finish = () => { clearTimeout(timer); buffer = ''; };
        void done.then(() => { if (!opening) { finish(); reject(new Error('Claude завершился до открытия входа')); } }, () => { finish(); reject(new Error('Claude не запустился')); });
        child.stdout.on('data', (chunk) => {
          if (opening) return;
          buffer = (buffer + chunk.toString()).slice(-16_384);
          const match = buffer.match(/https:\/\/[^\s\x1b]+(?=[\s\x1b])/);
          if (!match) return;
          const url = match[0];
          if (!validLoginUrl(url, 'claude')) { finish(); reject(new Error('Недопустимая страница входа')); return; }
          const params = new URL(url).searchParams;
          expectedState = params.get('state');
          manualCallback = params.get('redirect_uri')?.endsWith('/oauth/code/callback') === true;
          opening = true; finish();
          void open(url).then(resolve, reject);
        });
      });
      return {
        done, cancel,
        submitCode(code) {
          if (closed || !child.stdin.writable) throw new LoginBrowserError(409, 'Вход уже завершён. Обновите статус аккаунта.');
          if (submitted) throw new LoginBrowserError(409, 'Код уже отправлен. Дождитесь ответа Claude.');
          // Claude leaves the process running after an incomplete manual code.
          // Reject it before writing so the same sign-in can still be completed.
          if (manualCallback || code.includes('#')) {
            const parts = code.split('#');
            if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(code)) {
              throw new LoginBrowserError(400, 'Скопируйте код Claude целиком, включая # и всё после него.');
            }
            if (expectedState && parts[1] !== expectedState) {
              throw new LoginBrowserError(400, 'Код не подходит для этого входа. Скопируйте код из текущей вкладки Claude целиком.');
            }
          }
          submitted = true;
          child.stdin.write(code + '\n');
        },
      };
    } catch (e) { await cancel(); throw e; }
  }
}

export function codexLoginAdapter(ready: () => Promise<CodexAccount>): LoginProviderAdapter {
  return {
    async begin(open) {
      const account = await ready();
      const { loginId, authUrl } = await account.startBrowserLogin();
      let finish!: () => void; let fail!: (e: Error) => void;
      const done = new Promise<void>((r, j) => { finish = r; fail = j; });
      void done.catch(() => {});
      const check = () => {
        const s = account.loginStatus(loginId);
        if (s?.state === 'pending') return;
        clearInterval(timer);
        if (s?.state === 'success') finish();
        else fail(new Error('Вход в Codex не завершён'));
      };
      const timer = setInterval(check, 250); timer.unref();
      const cancel = async () => {
        clearInterval(timer);
        fail(new Error('Вход отменён'));
        if (account.loginStatus(loginId)?.state !== 'success') await account.cancelLogin(loginId);
      };
      try { await open(authUrl); check(); return { done, cancel }; }
      catch (e) { await cancel().catch(() => {}); throw e; }
    },
  };
}
