import { randomUUID } from 'node:crypto';
import type { DevToolsRequest } from './browser-devtools.ts';

export const googleProviders = ['google-setup', 'google-sheets-setup', 'google-read', 'google-write', 'google-sheets-read', 'google-sheets-write'] as const;
export type GoogleProvider = typeof googleProviders[number];
export function isGoogleProvider(value: unknown): value is GoogleProvider {
  return googleProviders.some(provider => provider === value);
}
export type LoginProvider = 'claude' | 'codex' | 'gemini' | GoogleProvider | 'connector';
export type ClientField = 'id' | 'secret' | 'download';
export interface BrowserSize { width: number; height: number; devicePixelRatio?: number }
export interface BrowserRuntime {
  port: number;
  password: string;
  display?: string;
  open(url: string, provider?: LoginProvider): Promise<void>;
  navigate?(url: string): Promise<void>;
  setClipboard?(text: string): Promise<void>;
  close(): Promise<void>;
  controlConnection?(): Promise<{ port: number; password: string; close(): Promise<void> }>;
  onExit?(handler: () => void): void;
  readClipboard?(): Promise<string>;
  readClientDownload?(): string;
  devtools?: DevToolsRequest;
}
export interface LoginAttempt {
  done: Promise<void>;
  cancel(): Promise<void>;
  submitCode?(code: string): void;
  importClient?(field: ClientField, value: string): void;
}
export interface LoginProviderAdapter {
  begin(open: (url: string) => Promise<void>, signal: AbortSignal, display?: string): Promise<LoginAttempt>;
}
export interface BrowserLoginStatus extends BrowserSize {
  id: string;
  provider: LoginProvider;
  state: 'starting' | 'pending' | 'success' | 'failed' | 'canceled';
  error?: string;
  requestId?: string;
  connectorId?: string;
  manual?: boolean;
  codeSubmitted?: boolean;
  googleClientIdReady?: boolean;
}
interface Session {
  view: BrowserLoginStatus;
  authorizationUrl?: string;
  owner: string;
  runtime?: BrowserRuntime;
  startingAttempt?: Promise<LoginAttempt>;
  attempt?: LoginAttempt;
  controller: AbortController;
  timer: NodeJS.Timeout;
  closing?: Promise<void>;
}
export class LoginBrowserError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const active = (s: Session) => s.view.state === 'starting' || s.view.state === 'pending';

/** Owns temporary browser resources. Each adapter manages its credentials. */
export class LoginBrowser {
  private sessions = new Map<string, Session>();
  private stopped = false;
  private options: {
    createRuntime: (size: BrowserSize) => Promise<BrowserRuntime>;
    providers: Record<Exclude<LoginProvider, GoogleProvider | 'connector'>, LoginProviderAdapter> & Partial<Record<GoogleProvider, LoginProviderAdapter>>;
    connectorLogin?: (id: string) => LoginProviderAdapter;
    isAlive?: (owner: string) => boolean;
    timeoutMs?: number;
  };
  constructor(options: LoginBrowser['options']) { this.options = options; }

  async start(provider: LoginProvider, owner: string, size: BrowserSize, requestId?: string, connectorId?: string, manual = false): Promise<BrowserLoginStatus> {
    if (this.stopped) throw new LoginBrowserError(503, 'Сервис входа остановлен');
    if (manual && provider !== 'claude') throw new LoginBrowserError(400, 'Этот способ входа доступен только для Claude.');
    if (provider !== 'connector') connectorId = undefined;
    const adapter = provider === 'connector' ? connectorId && this.options.connectorLogin?.(connectorId) : this.options.providers[provider];
    if (!adapter) throw new LoginBrowserError(503, 'Подключение недоступно.');
    const current = this.current(owner);
    if (current?.provider === provider && current.connectorId === connectorId) return current;
    if ([...this.sessions.values()].some((s) => active(s) || s.closing)) throw new LoginBrowserError(409, 'Уже выполняется вход. Завершите его или закройте окно.');
    // Keep only the last terminal result, long enough for a client to observe it.
    this.sessions.clear();
    const bounded = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Number.isFinite(n) ? Math.round(n) : min));
    const view: BrowserLoginStatus = { id: randomUUID(), provider, state: 'starting', width: bounded(size.width, 360, 1440), height: bounded(size.height, 480, 1200), ...(requestId ? { requestId } : {}), ...(connectorId ? { connectorId } : {}) };
    if (manual) view.manual = true;
    const timeoutMs = this.options.timeoutMs ?? 600_000;
    const expires = Date.now() + timeoutMs;
    const s: Session = { view, owner, controller: new AbortController(), timer: setInterval(() => {
      if (this.options.isAlive?.(owner) === false) void this.finish(s, 'canceled');
      else if (Date.now() >= expires) void this.finish(s, 'failed', 'Время входа истекло. Попробуйте ещё раз.');
    }, Math.min(timeoutMs, 5000)) };
    s.timer.unref();
    this.sessions.set(view.id, s);
    try {
      if (!manual) {
        s.runtime = await this.options.createRuntime({
          width: view.width, height: view.height, devicePixelRatio: size.devicePixelRatio,
        });
        if (!active(s)) { await s.runtime.close(); return { ...view }; }
        s.runtime.onExit?.(() => { void this.finish(s, 'failed', 'Браузер закрылся. Попробуйте войти ещё раз.'); });
        if (provider === 'claude' && !s.runtime.readClipboard) {
          await this.finish(s, 'failed', 'На VPS недоступен буфер обмена Chromium. Обновите установку браузера.');
          return { ...view };
        }
      }
      s.startingAttempt = adapter.begin(async (url) => {
        s.controller.signal.throwIfAborted();
        if (manual) s.authorizationUrl = url;
        else await s.runtime!.open(url, provider);
      }, s.controller.signal, s.runtime?.display);
      s.attempt = await s.startingAttempt;
      // Attach rejection handler before any cancellation can settle the attempt.
      void s.attempt.done.then(
        () => this.finish(s, 'success'),
        (error) => this.finish(s, 'failed', (provider === 'claude' || provider.startsWith('google-') || provider === 'connector') && error instanceof LoginBrowserError
          ? error.message : 'Не удалось завершить вход. Попробуйте ещё раз.'),
      );
      if (!active(s)) { await s.closing; return { ...view }; }
      view.state = 'pending';
      return { ...view };
    } catch (error) {
      if (view.state === 'canceled') return { ...view };
      if (active(s)) await this.finish(s, 'failed', (provider === 'gemini' || provider.startsWith('google-') || provider === 'connector') && error instanceof LoginBrowserError ? error.message : 'Не удалось открыть браузер для входа. Попробуйте ещё раз.');
      if (provider === 'gemini' && error instanceof LoginBrowserError) throw error;
      throw new LoginBrowserError(503, view.error || 'Не удалось открыть браузер для входа');
    }
  }

  isLoggingIn(provider: LoginProvider): boolean {
    return [...this.sessions.values()].some((s) => s.view.provider === provider && (active(s) || s.closing));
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
  connection(id: string, owner: string): { port: number; password: string } {
    const s = this.require(id, owner);
    if (s.view.state !== 'pending' || !s.runtime) throw new LoginBrowserError(409, 'Вход уже завершён');
    return { port: s.runtime.port, password: s.runtime.password };
  }
  async cancel(id: string, owner: string): Promise<void> { await this.finish(this.require(id, owner), 'canceled'); }
  private manualSession(id: string, owner: string) {
    const s = this.require(id, owner);
    if (!s.view.manual || this.options.isAlive?.(owner) === false) throw new LoginBrowserError(404, 'Вход не найден');
    if (s.view.state !== 'pending' || s.view.codeSubmitted || !s.authorizationUrl) throw new LoginBrowserError(409, 'Вход по коду сейчас недоступен.');
    return s;
  }
  authorizationUrl(id: string, owner: string): string {
    return this.manualSession(id, owner).authorizationUrl!;
  }
  submitCode(id: string, owner: string, raw: unknown): void {
    const s = this.manualSession(id, owner);
    if (!s.attempt?.submitCode) throw new LoginBrowserError(409, 'Ввод кода сейчас недоступен.');
    const code = typeof raw === 'string' ? raw.trim() : '';
    if (!/^[\x21-\x7e]{1,4096}$/.test(code)) throw new LoginBrowserError(400, 'Некорректный код.');
    s.attempt.submitCode(code);
    s.view.codeSubmitted = true;
    s.authorizationUrl = undefined;
  }
  async importGoogleClient(id: string, owner: string, field: ClientField): Promise<void> {
    const s = this.require(id, owner);
    const unavailable = () => new LoginBrowserError(409, 'Настройка Google сейчас недоступна.');
    if (s.view.provider !== 'google-setup' || s.view.state !== 'pending' || !s.attempt?.importClient) throw unavailable();
    const value = field === 'download' ? s.runtime?.readClientDownload?.() : await s.runtime?.readClipboard?.();
    if (value === undefined || !active(s) || this.options.isAlive?.(owner) === false) throw unavailable();
    s.attempt.importClient(field, value);
    if (field === 'id') s.view.googleClientIdReady = true;
  }
  async submitClipboardCode(id: string, owner: string): Promise<void> {
    const s = this.require(id, owner);
    const unavailable = () => new LoginBrowserError(409, 'Передача кода сейчас недоступна.');
    if (s.view.provider !== 'claude' || s.view.state !== 'pending' || s.view.codeSubmitted ||
        !s.attempt?.submitCode || !s.runtime?.readClipboard) throw unavailable();
    let code: string;
    try { code = (await s.runtime.readClipboard()).trim(); }
    catch { throw new LoginBrowserError(502, 'Не удалось прочитать буфер браузера VPS. Скопируйте код ещё раз.'); }
    // Cancellation, expiry or another submission can win while xclip is reading.
    if (s.view.state !== 'pending' || s.view.codeSubmitted || this.options.isAlive?.(owner) === false) throw unavailable();
    if (!code || code.length > 4096 || /[\s\x00-\x1f\x7f]/.test(code) || !code.includes('#')) {
      throw new LoginBrowserError(400, 'Нажмите Copy рядом с кодом на странице Claude во встроенном браузере и повторите попытку.');
    }
    s.attempt.submitCode(code);
    s.view.codeSubmitted = true;
  }
  private async finish(s: Session, state: 'success' | 'failed' | 'canceled', error?: string): Promise<void> {
    if (!active(s)) { await s.closing; return; }
    s.view.state = state;
    s.authorizationUrl = undefined;
    if (error) s.view.error = error;
    clearInterval(s.timer);
    if (state !== 'success') s.controller.abort();
    s.closing = Promise.all([
      state === 'success' ? undefined : s.startingAttempt?.then((a) => a.cancel()).catch(() => {}),
      s.runtime?.close().catch(() => {}),
    ]).then(() => {});
    await s.closing;
    s.closing = undefined;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.sessions.values()].map((s) => this.finish(s, 'canceled')));
  }
}
