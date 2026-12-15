import fs from 'node:fs';
import { AUTH_FILE, LOCK_FILE, REVOKE_FILE, cachedFile, readJson, writeJsonSync, type Config } from './config.ts';
import { ipAllowed, parseAllowlist, randomToken, safeEqual, sha256, verifyPassword, verifyTotp, type IpRule } from './crypto.ts';
import { state, type MobileDevice, type WebSession } from './state.ts';
import { escapeHtml, type Telegram } from './telegram.ts';

export interface AuthFile {
  username: string;
  passwordHash: string;
  totpSecret: string;
}

export interface LockInfo {
  reason: string;
  at: number;
  until?: number;
}

export const COOKIE_NAME = '__Host-cw';

const IP_WINDOW_MS = 15 * 60_000;
const IP_MAX_FAILS = 5;
const GLOBAL_WINDOW_MS = 60 * 60_000;
const GLOBAL_MAX_FAILS = 20;

export type LoginResult =
  | { ok: true; token: string; maxAgeSec: number }
  | { ok: false; status: number; error: string; retryAfterSec?: number };

export function describeUserAgent(ua: string): string {
  const browser =
    (/\bAIWebDesktop\/1\b/.test(ua) && 'AI-web') ||
    /Edg\/(\d+)/.exec(ua)?.[0].replace('Edg/', 'Edge ') ||
    /OPR\/(\d+)/.exec(ua)?.[0].replace('OPR/', 'Opera ') ||
    /Firefox\/(\d+)/.exec(ua)?.[0].replace('/', ' ') ||
    /Chrome\/(\d+)/.exec(ua)?.[0].replace('/', ' ') ||
    (/Version\/(\d+).*Safari/.exec(ua) ? `Safari ${/Version\/(\d+)/.exec(ua)![1]}` : '') ||
    'Неизвестный браузер';
  const os =
    (/iPhone|iPad/.test(ua) && 'iOS') ||
    (/Android/.test(ua) && 'Android') ||
    (/Mac OS X/.test(ua) && 'macOS') ||
    (/Windows/.test(ua) && 'Windows') ||
    (/Linux/.test(ua) && 'Linux') ||
    '';
  return os ? `${browser}, ${os}` : browser;
}

export class AuthService {
  private getConfig: () => Config;
  private telegram: Telegram;
  private getAuthFile = cachedFile<AuthFile | null>(AUTH_FILE, (t) => JSON.parse(t), null);
  private allowlistCache: { file: string; get: () => IpRule[] } | null = null;
  private getRevokeBefore = cachedFile<number>(REVOKE_FILE, (t) => Number(t.trim()) || 0, 0);
  private ipFails = new Map<string, number[]>();
  private globalFails: number[] = [];
  private deniedIpNotified = new Map<string, number>();

  constructor(getConfig: () => Config, telegram: Telegram) {
    this.getConfig = getConfig;
    this.telegram = telegram;
  }

  get configured(): boolean {
    const a = this.getAuthFile();
    return Boolean(a?.username && a.passwordHash && a.totpSecret);
  }

  // ---------- IP allowlist ----------

  ipPermitted(ip: string): boolean {
    const cfg = this.getConfig();
    if (cfg.disableIpAllowlist) return true;
    if (!this.allowlistCache || this.allowlistCache.file !== cfg.ipAllowlistFile) {
      this.allowlistCache = { file: cfg.ipAllowlistFile, get: cachedFile(cfg.ipAllowlistFile, parseAllowlist, []) };
    }
    const ok = ipAllowed(ip, this.allowlistCache.get());
    if (!ok) this.reportDeniedIp(ip);
    return ok;
  }

  /** Reaching the app from a foreign IP means the firewall/Caddy layer is misconfigured. */
  private reportDeniedIp(ip: string) {
    const last = this.deniedIpNotified.get(ip) || 0;
    if (Date.now() - last < 3600_000) return;
    this.deniedIpNotified.set(ip, Date.now());
    console.warn(`request from non-allowlisted IP ${ip}`);
    void this.telegram.notify(
      `⚠️ <b>Запрос к Claude Web с IP не из белого списка</b>\nIP: <code>${escapeHtml(ip)}</code>\n` +
        'Приложение отклонило запрос, но до него он дойти не должен был — проверьте firewall и Caddy.',
    );
  }

  // ---------- lock ----------

  getLock(): LockInfo | null {
    const lock = readJson<LockInfo | null>(LOCK_FILE, null);
    if (!lock) return null;
    if (lock.until && lock.until < Date.now()) {
      fs.rmSync(LOCK_FILE, { force: true });
      return null;
    }
    return lock;
  }

  setLock(reason: string, until?: number) {
    writeJsonSync(LOCK_FILE, { reason, at: Date.now(), until } satisfies LockInfo);
  }

  /** When "end all sessions" last happened (CLI, Telegram button or panel). */
  revokedBefore(): number {
    return this.getRevokeBefore();
  }

  /** A 2FA code sent to the Telegram chat bot; shares replay protection with web logins. */
  checkTotp(code: string): 'ok' | 'reused' | 'wrong' {
    const auth = this.getAuthFile();
    if (!auth) return 'wrong';
    const step = verifyTotp(auth.totpSecret, code.trim(), state.data.totpLastStep);
    if (step === null) return verifyTotp(auth.totpSecret, code.trim(), -1) !== null ? 'reused' : 'wrong';
    state.data.totpLastStep = step;
    state.saveNow();
    return 'ok';
  }

  revokeAll() {
    const now = Date.now();
    fs.writeFileSync(REVOKE_FILE, String(now), { mode: 0o600 });
    state.data.webSessions = {};
    state.data.mobileDevices = [];
    state.saveNow();
  }

  /** Actions triggered from Telegram buttons/commands. */
  async telegramAction(action: string): Promise<string> {
    if (action === 'revoke_all') {
      this.revokeAll();
      return 'Все сессии завершены';
    }
    if (action === 'lock') {
      this.revokeAll();
      this.setLock('telegram');
      return 'Сессии завершены, вход заблокирован. Разблокировать: claude-web unlock на сервере';
    }
    if (action === 'status') {
      const sessions = Object.values(state.data.webSessions).filter((s) => this.sessionAlive(s));
      const lock = this.getLock();
      const lines = sessions.map((s) => `• ${s.ip} — ${describeUserAgent(s.userAgent)}, активность ${fmtTime(s.lastSeenAt)}`);
      return (
        `Активных сессий: ${sessions.length}\n${lines.join('\n')}` +
        (lock ? `\n\nВход заблокирован (${lock.reason})` : '')
      );
    }
    return 'Неизвестное действие';
  }

  // ---------- login ----------

  private ipBlockedFor(ip: string): number {
    const now = Date.now();
    const fails = (this.ipFails.get(ip) || []).filter((t) => now - t < IP_WINDOW_MS);
    this.ipFails.set(ip, fails);
    if (fails.length < IP_MAX_FAILS) return 0;
    return Math.ceil((fails[0] + IP_WINDOW_MS - now) / 1000);
  }

  private recordFailure(ip: string, ua: string, passwordOk: boolean) {
    const now = Date.now();
    const fails = [...(this.ipFails.get(ip) || []), now];
    this.ipFails.set(ip, fails);
    this.globalFails = [...this.globalFails.filter((t) => now - t < GLOBAL_WINDOW_MS), now];
    const where = `IP: <code>${escapeHtml(ip)}</code>\nБраузер: ${escapeHtml(describeUserAgent(ua))}\nВремя: ${fmtTime(now)}`;

    if (passwordOk) {
      void this.telegram.notify(
        `🚨 <b>Верный пароль, но неверный код 2FA</b>\n${where}\n\n` +
          'Если это были не вы — пароль известен кому-то ещё. Смените его: <code>claude-web passwd</code>',
        [[{ text: '🔒 Это не я — заблокировать вход', data: 'lock' }]],
      );
    } else if (fails.filter((t) => now - t < IP_WINDOW_MS).length === IP_MAX_FAILS) {
      void this.telegram.notify(`⚠️ <b>${IP_MAX_FAILS} неудачных попыток входа</b> — IP заблокирован на 15 минут\n${where}`);
    }
    if (this.globalFails.length >= GLOBAL_MAX_FAILS && !this.getLock()) {
      this.setLock('too_many_failures', now + GLOBAL_WINDOW_MS);
      void this.telegram.notify(
        `🚨 <b>${GLOBAL_MAX_FAILS}+ неудачных попыток входа за час</b>\nВход заблокирован на 1 час для всех IP.\n` +
          'Снять раньше: <code>claude-web unlock</code>',
      );
    }
  }

  private loginQueue: Promise<unknown> = Promise.resolve();

  /**
   * Attempts run strictly one at a time, so parallel bursts can't all be evaluated
   * before the first failure is counted (and a lock set mid-burst is honoured).
   */
  login(ip: string, ua: string, username: string, password: string, code: string): Promise<LoginResult> {
    const run = this.loginQueue.then(() => this.loginOnce(ip, ua, username, password, code));
    this.loginQueue = run.catch(() => {});
    return run;
  }

  private async loginOnce(ip: string, ua: string, username: string, password: string, code: string): Promise<LoginResult> {
    const lock = this.getLock();
    if (lock) {
      const retry = lock.until ? Math.ceil((lock.until - Date.now()) / 1000) : undefined;
      return {
        ok: false,
        status: 423,
        error: lock.until
          ? 'Вход временно заблокирован из-за множества неудачных попыток'
          : 'Вход заблокирован. Разблокировать можно на сервере: claude-web unlock',
        retryAfterSec: retry,
      };
    }
    const blocked = this.ipBlockedFor(ip);
    if (blocked > 0) {
      return { ok: false, status: 429, error: 'Слишком много попыток. Попробуйте позже', retryAfterSec: blocked };
    }
    const auth = this.getAuthFile();
    if (!auth) return { ok: false, status: 503, error: 'Авторизация не настроена: выполните claude-web setup на сервере' };

    // Case-insensitive: phone keyboards capitalize the first letter.
    const userOk = safeEqual(username.trim().toLowerCase(), auth.username.trim().toLowerCase());
    const pwOk = await verifyPassword(password, auth.passwordHash);
    const passOk = pwOk && userOk;
    const step = passOk ? verifyTotp(auth.totpSecret, code.trim(), state.data.totpLastStep) : null;
    // A code that is valid right now but was already used (e.g. the same code on a second device).
    const reused = passOk && step === null && verifyTotp(auth.totpSecret, code.trim(), -1) !== null;

    if (this.getLock()) {
      return { ok: false, status: 423, error: 'Вход заблокирован. Разблокировать можно на сервере: claude-web unlock' };
    }
    if (!passOk || step === null) {
      const reason = !userOk ? 'wrong username' : !pwOk ? 'wrong password' : reused ? '2FA code already used' : 'wrong 2FA code';
      console.warn(`login failed from ${ip} (${describeUserAgent(ua)}): ${reason}`);
      this.recordFailure(ip, ua, passOk);
      return {
        ok: false,
        status: 401,
        error: reused ? 'Этот код уже использован для входа. Дождитесь следующего кода в приложении' : 'Неверный логин, пароль или код',
      };
    }

    console.log(`login ok from ${ip} (${describeUserAgent(ua)})`);
    state.data.totpLastStep = step;
    this.ipFails.delete(ip);
    return { ok: true, ...this.createSession(ip, ua) };
  }

  /** An explicit browser approval can create one independent desktop session. */
  desktopSession(source: string, ip: string, ua: string): { token: string; maxAgeSec: number } | null {
    if (!this.isAlive(source)) return null;
    return this.createSession(ip, ua);
  }

  mobileDevices(): MobileDevice[] {
    const cutoff = this.revokedBefore();
    return (state.data.mobileDevices ?? []).filter(d => d.createdAt > cutoff);
  }

  trustDevice(device: MobileDevice) {
    state.data.mobileDevices = [...this.mobileDevices(), device];
    state.saveNow();
    void this.telegram.notify('📱 Подключено устройство AI-web · ' + escapeHtml(device.name),
      [[{ text: '🚫 Это не я — завершить все сессии', data: 'revoke_all' }]]);
  }

  forgetDevice(id: string) {
    state.data.mobileDevices = this.mobileDevices().filter(d => d.id !== id);
    this.dropDeviceSessions(id);
    state.saveNow();
  }

  private dropDeviceSessions(id: string) {
    for (const [hash, session] of Object.entries(state.data.webSessions)) {
      if (session.deviceId === id) delete state.data.webSessions[hash];
    }
  }

  mobileSession(id: string, ip: string, ua: string) {
    const device = this.mobileDevices().find(d => d.id === id);
    if (!device || this.getLock() || !this.configured) return null;
    this.dropDeviceSessions(id);
    device.lastSeenAt = Date.now();
    return this.createSession(ip, ua, id);
  }

  private createSession(ip: string, ua: string, deviceId?: string): { token: string; maxAgeSec: number } {
    const token = randomToken();
    const now = Date.now();
    state.data.webSessions[sha256(token)] = {
      id: randomToken(9),
      deviceId,
      createdAt: now,
      lastSeenAt: now,
      ip,
      userAgent: ua.slice(0, 300),
    };
    if (deviceId) {
      state.saveNow();
      return { token, maxAgeSec: this.getConfig().session.absoluteHours * 3600 };
    }
    const newIp = !state.data.knownIps.includes(ip);
    if (newIp) state.data.knownIps.push(ip);
    state.saveNow();

    void this.telegram.notify(
      `✅ <b>Вход в Claude Web</b>\nIP: <code>${escapeHtml(ip)}</code>${newIp ? ' ⚠️ <b>новый IP</b>' : ''}\n` +
        `Браузер: ${escapeHtml(describeUserAgent(ua))}\nВремя: ${fmtTime(now)}`,
      [
        [{ text: '🚫 Это не я — завершить все сессии', data: 'revoke_all' }],
        [{ text: '🔒 Завершить и заблокировать вход', data: 'lock' }],
      ],
    );
    return { token, maxAgeSec: this.getConfig().session.absoluteHours * 3600 };
  }

  // ---------- sessions ----------

  private sessionAlive(s: WebSession): boolean {
    const { absoluteHours, idleHours } = this.getConfig().session;
    const now = Date.now();
    return (
      now - s.createdAt < absoluteHours * 3600_000 &&
      now - s.lastSeenAt < idleHours * 3600_000 &&
      s.createdAt > this.getRevokeBefore() &&
      (!s.deviceId || this.mobileDevices().some(d => d.id === s.deviceId))
    );
  }

  /** Full liveness check by session hash (expiry, revoke-before, lock) — used by WebSockets. */
  isAlive(hash: string): boolean {
    const s = state.data.webSessions[hash];
    return Boolean(s && this.sessionAlive(s) && !this.getLock());
  }

  validate(token: string | undefined, ip: string, ua: string, mobile = false): (WebSession & { hash: string }) | null {
    if (!token || token.length > 100) return null;
    const hash = sha256(token);
    const s = state.data.webSessions[hash];
    if (!s || Boolean(s.deviceId) !== mobile) return null;
    if (!this.sessionAlive(s) || this.getLock()) {
      delete state.data.webSessions[hash];
      state.save();
      return null;
    }
    const now = Date.now();
    if (s.deviceId && s.ip !== ip) {
      s.ip = ip;
      state.save();
    } else if (s.ip !== ip) {
      void this.telegram.notify(
        `ℹ️ Сессия Claude Web продолжена с другого IP\nБыло: <code>${escapeHtml(s.ip)}</code>\nСтало: <code>${escapeHtml(ip)}</code>\n` +
          `Браузер: ${escapeHtml(describeUserAgent(ua))}`,
        [[{ text: '🚫 Это не я — завершить все сессии', data: 'revoke_all' }]],
      );
      s.ip = ip;
      state.save();
    }
    if (now - s.lastSeenAt > 60_000) {
      s.lastSeenAt = now;
      const device = s.deviceId && this.mobileDevices().find(d => d.id === s.deviceId);
      if (device) device.lastSeenAt = now;
      state.save();
    }
    return { ...s, hash };
  }

  logout(hash: string) {
    const id = state.data.webSessions[hash]?.deviceId;
    if (id) return this.forgetDevice(id);
    delete state.data.webSessions[hash];
    state.saveNow();
  }

  list(currentHash: string) {
    return Object.entries(state.data.webSessions)
      .filter(([, s]) => this.sessionAlive(s))
      .map(([hash, s]) => ({
        id: s.id,
        ip: s.ip,
        device: describeUserAgent(s.userAgent),
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        current: hash === currentHash,
      }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  revoke(id: string) {
    for (const [hash, s] of Object.entries(state.data.webSessions)) {
      if (s.id === id) return this.logout(hash);
    }
    state.saveNow();
  }
}

export function fmtTime(ms: number): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${new Date(ms).toLocaleString('ru-RU', { timeZone: tz })} (${tz})`;
}
