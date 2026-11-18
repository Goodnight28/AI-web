import { randomUUID } from 'node:crypto';
import type { DevToolsRequest } from './browser-devtools.ts';

export type LoginProvider = 'claude' | 'codex';
export interface BrowserSize { width: number; height: number }
export interface BrowserRuntime {
  port: number;
  password: string;
  open(url: string): Promise<void>;
  close(): Promise<void>;
  onExit?(handler: () => void): void;
  readClipboard?(): Promise<string>;
  devtools?: DevToolsRequest;
}
export interface LoginAttempt {
  done: Promise<void>;
  cancel(): Promise<void>;
  submitCode?(code: string): void;
}
export interface LoginProviderAdapter {
  begin(open: (url: string) => Promise<void>): Promise<LoginAttempt>;
}
export interface BrowserLoginStatus extends BrowserSize {
  id: string;
  provider: LoginProvider;
  state: 'starting' | 'pending' | 'success' | 'failed' | 'canceled';
  error?: string;
  requestId?: string;
}
interface Session {
  view: BrowserLoginStatus;
  owner: string;
  runtime?: BrowserRuntime;
  attempt?: LoginAttempt;
  authorizationUrl?: string;
  timer: NodeJS.Timeout;
  closing?: Promise<void>;
}
export class LoginBrowserError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const active = (s: Session) => s.view.state === 'starting' || s.view.state === 'pending';

/** Owns temporary resources only; credentials belong to the official CLIs. */
export class LoginBrowser {
  private sessions = new Map<string, Session>();
  private stopped = false;
  private options: {
    createRuntime: (size: BrowserSize) => Promise<BrowserRuntime>;
    providers: Record<LoginProvider, LoginProviderAdapter>;
    timeoutMs?: number;
  };
  constructor(options: LoginBrowser['options']) { this.options = options; }

  async start(provider: LoginProvider, owner: string, size: BrowserSize, requestId?: string): Promise<BrowserLoginStatus> {
    if (this.stopped) throw new LoginBrowserError(503, 'Сервис входа остановлен');
    const current = this.current(owner);
    if (current?.provider === provider) return current;
    if ([...this.sessions.values()].some((s) => active(s) || s.closing)) throw new LoginBrowserError(409, 'Уже выполняется вход. Завершите его или закройте окно.');
    // Keep only the last terminal result, long enough for a client to observe it.
    this.sessions.clear();
    const bounded = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Number.isFinite(n) ? Math.round(n) : min));
    const view: BrowserLoginStatus = { id: randomUUID(), provider, state: 'starting', width: bounded(size.width, 360, 1440), height: bounded(size.height, 480, 1200), ...(requestId ? { requestId } : {}) };
    const s: Session = { view, owner, timer: setTimeout(() => { void this.finish(s, 'failed', 'Время входа истекло. Попробуйте ещё раз.'); }, this.options.timeoutMs ?? 600_000) };
    s.timer.unref();
    this.sessions.set(view.id, s);
    try {
      s.runtime = await this.options.createRuntime({ width: view.width, height: view.height });
      if (!active(s)) { await s.runtime.close(); return { ...view }; }
      s.runtime.onExit?.(() => { void this.finish(s, 'failed', 'Браузер закрылся. Попробуйте войти ещё раз.'); });
      s.attempt = await this.options.providers[provider].begin(async (url) => {
        await s.runtime!.open(url);
        if (provider === 'claude' && active(s)) s.authorizationUrl = url;
      });
      // Attach rejection handler before any cancellation can settle the attempt.
      void s.attempt.done.then(() => this.finish(s, 'success'), () => this.finish(s, 'failed', 'Не удалось завершить вход. Попробуйте ещё раз.'));
      if (!active(s)) { await s.attempt.cancel().catch(() => {}); await s.runtime.close(); return { ...view }; }
      view.state = 'pending';
      return { ...view };
    } catch {
      if (active(s)) await this.finish(s, 'failed', 'Не удалось открыть браузер для входа. Попробуйте ещё раз.');
      throw new LoginBrowserError(503, view.error || 'Не удалось открыть браузер для входа');
    }
  }

  current(owner: string): BrowserLoginStatus | undefined {
    const s = [...this.sessions.values()].find((s) => s.owner === owner && active(s));
    return s ? { ...s.view } : undefined;
  }
  private require(id: string, owner: string): Session {
    const s = this.sessions.get(id);
    if (!s || s.owner !== owner) throw new LoginBrowserError(404, 'Вход не найден');
    return s;
  }
  status(id: string, owner: string): BrowserLoginStatus { return { ...this.require(id, owner).view }; }
  authorizationUrl(id: string, owner: string): string {
    const s = this.require(id, owner);
    if (s.view.state !== 'pending' || !s.authorizationUrl) throw new LoginBrowserError(409, 'Ссылка для входа недоступна. Начните вход заново.');
    return s.authorizationUrl;
  }
  connection(id: string, owner: string): { port: number; password: string } {
    const s = this.require(id, owner);
    if (s.view.state !== 'pending' || !s.runtime) throw new LoginBrowserError(409, 'Вход уже завершён');
    return { port: s.runtime.port, password: s.runtime.password };
  }
  async cancel(id: string, owner: string): Promise<void> { await this.finish(this.require(id, owner), 'canceled'); }
  submitCode(id: string, owner: string, code: string): void {
    const s = this.require(id, owner);
    if (s.view.state !== 'pending' || !s.attempt?.submitCode) throw new LoginBrowserError(409, 'Ввод кода сейчас недоступен');
    if (!code.trim() || code.length > 4096 || /[\r\n\0]/.test(code)) throw new LoginBrowserError(400, 'Некорректный код');
    s.attempt.submitCode(code.trim());
  }
  private async finish(s: Session, state: 'success' | 'failed' | 'canceled', error?: string): Promise<void> {
    if (!active(s)) { await s.closing; return; }
    s.view.state = state;
    s.authorizationUrl = undefined;
    if (error) s.view.error = error;
    clearTimeout(s.timer);
    s.closing = (async () => {
      if (state !== 'success') await s.attempt?.cancel().catch(() => {});
      await s.runtime?.close().catch(() => {});
    })();
    await s.closing;
    s.closing = undefined;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.sessions.values()].map((s) => this.finish(s, 'canceled')));
  }
}
