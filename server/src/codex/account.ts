import type { AppServer } from './appserver.ts';
import path from 'node:path';
import { cachedFile, CODEX_HOME_DIR } from '../config.ts';
import type { Model } from './gen/v2/Model.ts';
import type { ModelListResponse } from './gen/v2/ModelListResponse.ts';
import type { GetAccountResponse } from './gen/v2/GetAccountResponse.ts';
import type { GetAccountRateLimitsResponse } from './gen/v2/GetAccountRateLimitsResponse.ts';
import type { RateLimitResetCreditsSummary } from './gen/v2/RateLimitResetCreditsSummary.ts';
import type { ConsumeAccountRateLimitResetCreditResponse } from './gen/v2/ConsumeAccountRateLimitResetCreditResponse.ts';
import type { LoginAccountResponse } from './gen/v2/LoginAccountResponse.ts';
import type { RateLimitSnapshot } from './gen/v2/RateLimitSnapshot.ts';
import type { RateLimitWindow } from './gen/v2/RateLimitWindow.ts';

export interface CodexWindow {
  usedPercent: number;
  /** мс с эпохи (Codex отдаёт секунды) */
  resetsAt?: number;
  windowMinutes?: number;
}

export interface CodexLimits {
  primary?: CodexWindow;
  secondary?: CodexWindow;
  plan?: string;
  resetCredits?: {
    availableCount: number;
    credits: { id: string; title: string; expiresAt?: number }[] | null;
  };
}

/** Совпадает с `ModelInfo` из web/src/lib/types.ts (там же описано). */
export interface CodexModelInfo {
  value: string;
  displayName: string;
  description: string;
  supportsEffort: boolean;
  supportedEffortLevels: string[];
  supportsFastMode: boolean;
  /** Стандартное доступное окно модели, до включения расширенного контекста. */
  defaultContextWindow?: number;
  /** значение `serviceTier` для быстрого режима; пробрасывается в `CodexRunner` */
  fastTier?: string;
  /** модель по умолчанию: по ней проверяется усилие, пока модель в чате не выбрана */
  isDefault?: boolean;
}

export interface CodexLoginState {
  loginId: string;
  state: 'pending' | 'success' | 'failed' | 'canceled';
  error?: string;
}

export interface CodexAccountStatus {
  installed: boolean;
  loggedIn: boolean;
  plan?: string;
  login?: CodexLoginState;
  version?: string;
  activeVersion?: string;
  reloadPending?: boolean;
  canUpdate?: boolean;
}

export type CodexAccountEvent =
  | { kind: 'limits'; limits: CodexLimits | null }
  // фоновое дочитывание после таймаута bootstrap (`loggedIn: null` сюда не попадает)
  | { kind: 'codex'; loggedIn: boolean; limits: CodexLimits | null; models: CodexModelInfo[] };

export interface CodexOverview {
  /** `null` — ещё не известно (Codex не ответил или кэш сброшен и перечитывается) */
  loggedIn: boolean | null;
  limits: CodexLimits | null;
  models: CodexModelInfo[];
}

const MAX_MODEL_PAGES = 20;
export function modelContextWindows(catalog: unknown): Record<string, number> {
  const models = (catalog as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return {};
  return Object.fromEntries(models.flatMap((m) => {
    if (typeof m?.slug !== 'string' || typeof m.context_window !== 'number' || !Number.isFinite(m.context_window) || m.context_window <= 0) return [];
    const percent = typeof m.effective_context_window_percent === 'number' && m.effective_context_window_percent > 0 && m.effective_context_window_percent <= 100 ? m.effective_context_window_percent : 100;
    return [[m.slug, Math.floor(m.context_window * percent / 100)]];
  }));
}
const defaultModelWindows = cachedFile(path.join(CODEX_HOME_DIR, 'models_cache.json'), (text) => modelContextWindows(JSON.parse(text)), {} as Record<string, number>);
const LIMITS_TTL_MS = 30_000; // кэш для bootstrap: вкладки не должны каждый раз ходить в Codex
const MODELS_TTL_MS = 5 * 60_000;
const LIMIT_ID = 'codex'; // основное окно подписки; остальные (`codex_*`) — отдельные квоты моделей

function windowOf(w: RateLimitWindow | null | undefined): CodexWindow | undefined {
  if (!w || typeof w.usedPercent !== 'number') return undefined;
  const out: CodexWindow = { usedPercent: w.usedPercent };
  if (typeof w.resetsAt === 'number') out.resetsAt = w.resetsAt < 1e11 ? w.resetsAt * 1000 : w.resetsAt;
  if (typeof w.windowDurationMins === 'number') out.windowMinutes = w.windowDurationMins;
  return out;
}

function limitsOf(s: RateLimitSnapshot | null | undefined): CodexLimits | null {
  if (!s) return null;
  const out: CodexLimits = {};
  const primary = windowOf(s.primary);
  const secondary = windowOf(s.secondary);
  if (primary) out.primary = primary;
  if (secondary) out.secondary = secondary;
  if (s.planType) out.plan = s.planType;
  return out.primary || out.secondary ? out : null;
}

function resetCreditsOf(s: RateLimitResetCreditsSummary | null | undefined): CodexLimits['resetCredits'] {
  if (!s) return undefined;
  const availableCount = Number(s.availableCount);
  if (!Number.isSafeInteger(availableCount) || availableCount < 0) return undefined;
  return {
    availableCount,
    credits: s.credits === null ? null : s.credits
      .filter((c) => c.status === 'available' && c.resetType === 'codexRateLimits' && c.id)
      .map((c) => ({
        id: c.id,
        title: c.title || 'Сброс лимитов Codex',
        ...(typeof c.expiresAt === 'number' ? { expiresAt: c.expiresAt * 1000 } : {}),
      })),
  };
}

/**
 * Быстрый уровень модели. В `serviceTiers` нет признака скорости: у быстрого режима `id: "priority"`, `name: "Fast"`,
 * а устаревшее `additionalSpeedTiers` называет его "fast". Берём уровень с id `priority` либо совпадающий (id или name,
 * без регистра) с именем из `additionalSpeedTiers`.
 */
export function fastTierOf(m: Pick<Model, 'serviceTiers' | 'additionalSpeedTiers'>): string | null {
  const speed = (m.additionalSpeedTiers ?? []).map((t) => t.toLowerCase());
  const tier = (m.serviceTiers ?? []).find((t) => t.id === 'priority' || speed.includes(t.id.toLowerCase()) || speed.includes(t.name.toLowerCase()));
  return tier?.id ?? null;
}

/**
 * Приводит имя модели Codex к единому виду с явной версией (`gpt-6-astra` / `"Astra"` → `"GPT-6.0 Astra"`,
 * `gpt-6.1-sol` → `"GPT-6.1 Sol"`, `gpt-6.3-astra` → `"GPT-6.3 Astra"`, `gpt-5.5` → `"GPT-5.5"`).
 * Нестандартные id сохраняют `displayName` (добавляя версию из slug, если в `displayName` её нет).
 */
export function formatCodexModelName(slug: string, displayName?: string): string {
  const clean = slug.trim().replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const gpt = /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z][a-z0-9-]*))?$/i.exec(clean);
  if (gpt) {
    const [, major, minor, tail] = gpt;
    const ver = minor !== undefined ? `${major}.${minor}` : tail && Number(major) >= 6 ? `${major}.0` : major;
    if (!tail) return `GPT-${ver}`;
    const words = tail
      .split('-')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(' ');
    return `GPT-${ver} ${words}`;
  }
  const name = displayName?.trim();
  if (name) {
    if (!/\d/.test(name)) {
      const ver = /(?:^|[-_])v?(\d+(?:\.\d+)?)(?:$|[-_])/i.exec(clean)?.[1];
      if (ver) return `${name} ${ver}`;
    }
    return name;
  }
  return slug;
}

export function modelInfoOf(m: Model, defaultContextWindow?: number): CodexModelInfo {
  const fast = fastTierOf(m);
  const levels = (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort);
  const info: CodexModelInfo = {
    value: m.model,
    displayName: formatCodexModelName(m.model, m.displayName),
    description: m.description ?? '',
    supportsEffort: levels.length > 0,
    supportedEffortLevels: levels,
    supportsFastMode: fast !== null,
  };
  if (fast) info.fastTier = fast;
  if (m.isDefault) info.isDefault = true;
  if (defaultContextWindow && defaultContextWindow > 0) info.defaultContextWindow = defaultContextWindow;
  return info;
}

/** Вход по подписке, лимиты и модели Codex. Ничего из входа не сохраняет и не логирует: токены хранит сам Codex. */
export class CodexAccount {
  private server: () => AppServer | null;
  private installed: () => boolean;
  private contextWindows: () => Record<string, number>;
  private login: CodexLoginState | null = null;
  // `completed` мог прийти раньше, чем ответ на `login/start` сообщил loginId: запоминаем и применяем после ответа
  private early: any[] | null = null;
  private fast = new Map<string, string>();
  private listeners = new Set<(e: CodexAccountEvent) => void>();
  private subscribed: { server: AppServer; off: () => void } | null = null;
  private limits: CodexLimits | null = null;
  // кэш для `overview()`; нули — «устарел»
  private loggedIn: boolean | null = null;
  // «эпоха» кэша: `invalidate()` её увеличивает, ответы, ушедшие в прошлой эпохе, не пишутся
  private epoch = 0;
  private notifyAfter = false;
  private statusAt = 0;
  private limitsAt = 0;
  private modelsAt = 0;
  private modelList: CodexModelInfo[] = [];
  private refreshing: Promise<void> | null = null;
  private closed = false;

  constructor(server: () => AppServer | null, installed: () => boolean = () => true, contextWindows: () => Record<string, number> = defaultModelWindows) {
    this.server = server;
    this.installed = installed;
    this.contextWindows = contextWindows;
  }

  /** Подписаться на уведомления текущего app-server (после каждого запуска/замены). */
  sync(): void {
    const server = this.server();
    if (this.subscribed?.server === server) return;
    this.subscribed?.off();
    this.subscribed = null;
    this.invalidate();
    // новый app-server: незавершённый вход старого уже не придёт
    this.login = null;
    this.early = null;
    if (!server || this.closed) return;
    this.subscribed = { server, off: server.onNotification((method, params) => this.onNotification(method, params)) };
  }

  stop(): void {
    this.closed = true;
    this.subscribed?.off();
    this.subscribed = null;
    this.listeners.clear();
  }

  onEvent(h: (e: CodexAccountEvent) => void): () => void {
    this.listeners.add(h);
    return () => this.listeners.delete(h);
  }

  private emit(e: CodexAccountEvent): void {
    for (const h of [...this.listeners]) {
      try { h(e); } catch (err) { console.error('[codex] обработчик аккаунта:', err); }
    }
  }

  private onNotification(method: string, params: any): void {
    switch (method) {
      case 'account/login/completed': {
        if (this.early) {
          this.early.push(params);
          return;
        }
        this.onLoginCompleted(params);
        return;
      }
      case 'account/updated':
        // вход или выход: кэш другого аккаунта неактуален; прежние лимиты остаются, пока чтение не ответит
        this.invalidate();
        void this.refreshLimits();
        return;
      case 'account/rateLimits/updated': {
        const snap: RateLimitSnapshot | undefined = params?.rateLimits;
        if (!snap || (snap.limitId != null && snap.limitId !== LIMIT_ID)) return;
        // обновление разреженное: пришедшие окна накладываются на последние известные
        const upd = limitsOf(snap) ?? {};
        this.limits = { ...(this.limits ?? {}), ...upd };
        this.emit({ kind: 'limits', limits: this.limits });
        return;
      }
    }
  }

  private onLoginCompleted(params: any): void {
    // чужой вход (не наш loginId) не трогает состояние
    if (!this.login || (params?.loginId != null && params.loginId !== this.login.loginId)) return;
    if (this.login.state !== 'pending') return;
    this.login = params.success
      ? { loginId: this.login.loginId, state: 'success' }
      : { loginId: this.login.loginId, state: 'failed', error: String(params.error ?? 'Вход не завершён') };
    if (params.success) {
      this.invalidate();
      void this.refreshLimits();
    }
  }

  private invalidate(): void {
    this.epoch++;
    this.statusAt = this.limitsAt = this.modelsAt = 0;
    this.loggedIn = null; // кэш другого аккаунта нельзя отдавать как есть; перечитается
  }

  /** Ошибка чтения не затирает показанные лимиты: `null` — только если входа нет. */
  private async refreshLimits(): Promise<void> {
    const r = await this.readLimits();
    if (this.closed || r === 'error') return;
    this.emit({ kind: 'limits', limits: r === 'auth' ? null : r });
  }

  private need(): AppServer {
    const s = this.server();
    if (!s) throw new Error('Codex не запущен');
    return s;
  }

  async status(): Promise<CodexAccountStatus> {
    const out: CodexAccountStatus = { installed: this.installed(), loggedIn: false };
    if (this.login) out.login = { ...this.login };
    if (!out.installed) return out;
    const a = await this.readAccount();
    if (a) Object.assign(out, a);
    return out;
  }

  /** Вошёл ли пользователь; `null` — узнать не удалось (сбой, таймаут, app-server не запущен): это не «не вошёл». */
  async isLoggedIn(): Promise<boolean | null> {
    return (await this.readAccount())?.loggedIn ?? null;
  }

  /** `null` — запрос не удался (это не «вышел из аккаунта»). */
  private async readAccount(): Promise<{ loggedIn: boolean; plan?: string } | null> {
    const s = this.server();
    if (!s) return null;
    try {
      const r = await s.request<GetAccountResponse>('account/read', {});
      if (!r?.account) return { loggedIn: false };
      return r.account.type === 'chatgpt' ? { loggedIn: true, plan: r.account.planType } : { loggedIn: true };
    } catch (e) {
      console.error('[codex] account/read:', e instanceof Error ? e.message : e);
      return null;
    }
  }

  /** Вход по коду устройства: пользователь открывает ссылку и вводит код; итог придёт уведомлением. */
  async startLogin(): Promise<{ loginId: string; verificationUrl: string; userCode: string }> {
    const s = this.need();
    const early: any[] = (this.early = []);
    let r: LoginAccountResponse;
    try {
      r = await s.request<LoginAccountResponse>('account/login/start', { type: 'chatgptDeviceCode' });
    } finally {
      if (this.early === early) this.early = null;
    }
    if (r?.type !== 'chatgptDeviceCode' || !r.loginId || !r.verificationUrl || !r.userCode) {
      throw new Error('Codex не вернул код входа');
    }
    this.login = { loginId: r.loginId, state: 'pending' };
    for (const p of early) this.onLoginCompleted(p);
    // ссылка открывается в браузере пользователя: не-https (javascript:, http: ...) не отдаём
    return { loginId: r.loginId, verificationUrl: /^https:\/\//i.test(r.verificationUrl) ? r.verificationUrl : '', userCode: r.userCode };
  }

  /** Browser lives on this server, so the official localhost OAuth callback is reachable. */
  async startBrowserLogin(): Promise<{ loginId: string; authUrl: string }> {
    const s = this.need();
    const early: any[] = (this.early = []);
    let r: LoginAccountResponse;
    try {
      r = await s.request<LoginAccountResponse>('account/login/start', { type: 'chatgpt' });
    } finally {
      if (this.early === early) this.early = null;
    }
    if (r?.type !== 'chatgpt' || !r.loginId) throw new Error('Codex не вернул страницу входа');
    let valid = false;
    try {
      const u = new URL(r.authUrl);
      valid = u.protocol === 'https:' && !u.username && !u.password && !u.port && ['auth.openai.com', 'auth0.openai.com', 'chatgpt.com'].includes(u.hostname);
    } catch { /* invalid URL */ }
    if (!valid) {
      await s.request('account/login/cancel', { loginId: r.loginId }).catch(() => {});
      throw new Error('Codex вернул недопустимую страницу входа');
    }
    this.login = { loginId: r.loginId, state: 'pending' };
    for (const p of early) this.onLoginCompleted(p);
    return { loginId: r.loginId, authUrl: r.authUrl };
  }

  loginStatus(loginId: string): CodexLoginState | null {
    return this.login?.loginId === loginId ? { ...this.login } : null;
  }

  async cancelLogin(loginId: string): Promise<void> {
    await this.need().request('account/login/cancel', { loginId });
    // после ответа: поздний `completed` с ошибкой (его вызвала сама отмена) тоже означает «отменён»
    if (this.login?.loginId === loginId && this.login.state !== 'success') this.login = { loginId, state: 'canceled' };
  }

  async logout(): Promise<void> {
    await this.need().request('account/logout', {});
    this.login = null;
    this.limits = null;
    this.invalidate();
    this.loggedIn = false; // выход известен сразу; invalidate заставит остальное перечитаться
    this.emit({ kind: 'limits', limits: null });
  }

  /** `'auth'` — входа нет, `'error'` — сбой чтения (прежние лимиты остаются). */
  private async readLimits(): Promise<CodexLimits | null | 'auth' | 'error'> {
    const s = this.server();
    if (!s) return 'error';
    const ep = this.epoch;
    try {
      const r = await s.request<GetAccountRateLimitsResponse>('account/rateLimits/read');
      const snap = r?.rateLimitsByLimitId?.[LIMIT_ID] ?? r?.rateLimits;
      const base = limitsOf(snap);
      const resetCredits = resetCreditsOf(r?.rateLimitResetCredits);
      const limits = base || resetCredits ? { ...(base ?? {}), ...(resetCredits ? { resetCredits } : {}) } : null;
      if (ep === this.epoch) {
        this.limits = limits;
        this.limitsAt = Date.now();
      }
      return limits;
    } catch (e) {
      // без входа Codex отвечает «authentication required» — это не сбой; срок ставим и тут, чтобы не спрашивать каждый раз
      if (/authentication required/i.test(e instanceof Error ? e.message : '')) {
        if (ep === this.epoch) {
          this.limits = null;
          this.limitsAt = Date.now();
        }
        return 'auth';
      }
      console.error('[codex] account/rateLimits/read:', e instanceof Error ? e.message : e);
      return 'error';
    }
  }

  /** Лимиты подписки; без входа, без app-server и при ошибке — `null`. */
  async rateLimits(): Promise<CodexLimits | null> {
    const r = await this.readLimits();
    return r === 'auth' || r === 'error' ? null : r;
  }

  /** Применяется только после явного подтверждения в интерфейсе; ключ сохраняется при повторе запроса. */
  async consumeResetCredit(creditId: string | null, idempotencyKey: string): Promise<{ outcome: ConsumeAccountRateLimitResetCreditResponse['outcome']; limits: CodexLimits | null }> {
    const r = await this.need().request<ConsumeAccountRateLimitResetCreditResponse>('account/rateLimitResetCredit/consume', {
      idempotencyKey,
      ...(creditId ? { creditId } : {}),
    });
    const refreshed = await this.readLimits();
    if (refreshed !== 'error') this.emit({ kind: 'limits', limits: refreshed === 'auth' ? null : refreshed });
    return { outcome: r.outcome, limits: refreshed === 'error' || refreshed === 'auth' ? this.limits : refreshed };
  }

  /** Модели для выбора (скрытые пропущены). Быстрые уровни запоминаются для `fastTier()`. */
  async models(): Promise<CodexModelInfo[]> {
    const s = this.need();
    const out: CodexModelInfo[] = [];
    const fast = new Map<string, string>();
    let cursor: string | null = null;
    for (let i = 0; i < MAX_MODEL_PAGES; i++) {
      const r: ModelListResponse = await s.request<ModelListResponse>('model/list', cursor ? { cursor } : {});
      const windows = this.contextWindows();
      for (const m of r?.data ?? []) {
        if (m.hidden) continue;
        const info = modelInfoOf(m, windows[m.model]);
        out.push(info);
        if (info.fastTier) fast.set(info.value, info.fastTier);
      }
      cursor = r?.nextCursor ?? null;
      if (!cursor) break;
    }
    this.fast = fast;
    return out;
  }

  /** Значение `serviceTier` быстрого режима модели (по последнему `models()`); `null` — быстрого режима нет. */
  fastTier(model: string | undefined): string | null {
    return (model && this.fast.get(model)) || null;
  }

  /**
   * Данные Codex для bootstrap из кэша (лимиты 30 с, модели 5 мин; `account/updated`, вход и выход сбрасывают). Устаревшее
   * читается в фоне; ждём не дольше `waitMs` и отдаём что есть. `loggedIn: null` — неизвестно (это не «не вошёл»);
   * когда чтение закончится после таймаута, придёт событие `codex`.
   */
  async overview(ensure: () => Promise<unknown>, waitMs = 2500): Promise<CodexOverview> {
    const now = Date.now();
    const fresh = this.loggedIn !== null && now - this.statusAt < LIMITS_TTL_MS && (!this.loggedIn || (now - this.limitsAt < LIMITS_TTL_MS && now - this.modelsAt < MODELS_TTL_MS));
    if (!fresh) {
      const p = (this.refreshing ??= this.refresh(ensure).finally(() => {
        this.refreshing = null;
        if (this.notifyAfter) {
          this.notifyAfter = false;
          if (this.loggedIn !== null && !this.closed) this.emit({ kind: 'codex', loggedIn: this.loggedIn, limits: this.loggedIn ? this.limits : null, models: this.loggedIn ? this.modelList : [] });
        }
      }));
      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(() => ((timedOut = true), r()), waitMs)))]);
      clearTimeout(timer);
      if (timedOut) this.notifyAfter = true;
    }
    const on = this.loggedIn === true;
    return { loggedIn: this.loggedIn, limits: on ? this.limits : null, models: on ? this.modelList : [] };
  }

  /** Refresh and publish the catalog after replacing app-server, including for already open tabs. */
  async publishOverview(ensure: () => Promise<unknown>): Promise<void> {
    await this.overview(ensure);
    const pending = this.refreshing;
    if (pending) await pending;
    if (!this.closed && this.loggedIn !== null) this.emit({ kind: 'codex', loggedIn: this.loggedIn, limits: this.loggedIn ? this.limits : null, models: this.loggedIn ? this.modelList : [] });
  }

  /** Читает устаревшее; если за время чтения эпоха сменилась, результат отбрасывается и чтение идёт заново. */
  private async refresh(ensure: () => Promise<unknown>): Promise<void> {
    try {
      await ensure();
      for (let i = 0; i < 3 && !this.closed; i++) {
        this.sync();
        const ep = this.epoch;
        await this.refreshOnce(ep);
        if (this.epoch === ep) return;
      }
    } catch (e) {
      console.error('[codex] обновление данных:', e instanceof Error ? e.message : e);
    }
  }

  private async refreshOnce(ep: number): Promise<void> {
    const stale = () => this.closed || this.epoch !== ep;
    if (Date.now() - this.statusAt >= LIMITS_TTL_MS) {
      const a = await this.readAccount();
      if (stale()) return;
      if (!a) return; // ошибка чтения: прежний кэш остаётся
      this.loggedIn = a.loggedIn;
      this.statusAt = Date.now();
    }
    if (this.loggedIn === null) return;
    if (!this.loggedIn) {
      this.limits = null;
      this.modelList = [];
      return;
    }
    if (Date.now() - this.limitsAt >= LIMITS_TTL_MS) {
      const r = await this.readLimits();
      if (stale()) return;
      if (r !== 'error') this.emit({ kind: 'limits', limits: r === 'auth' ? null : r });
    }
    if (Date.now() - this.modelsAt >= MODELS_TTL_MS) {
      const m = await this.models();
      if (stale()) return;
      this.modelList = m;
      this.modelsAt = Date.now();
    }
  }
}
