import fs from 'node:fs';
import type { Config } from '../config.ts';
import { AppServer } from './appserver.ts';
import { readManagedCodexVersion } from './auto-update.ts';
import { declineFor } from './runner.ts';

/** Раннер Codex-чата, как его видит владелец app-server: ему достаются запросы сервера по его треду. */
export interface HostedRunner {
  onServerRequest(method: string, params: any): Promise<unknown>;
  /** True when the chat is completely idle and can be closed cleanly to adopt an updated Codex CLI. */
  canReload?: () => boolean;
  close?: () => void;
}

const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
const STABLE_MS = 60_000; // столько процесс должен прожить, чтобы следующая авария снова началась с короткой паузы

interface HostOptions {
  getConfig: () => Config;
  codexHome: string;
  socketPath?: string;
  extraArgs?: () => string[];
  /** окружение проекта для треда: `config` уходит в `thread/start` / `thread/resume`, `skillRoot` — в `skills/extraRoots/set` */
  projectEnv?: (cwd: string) => { config?: Record<string, unknown>; skillRoot?: string | null } | Promise<{ config?: Record<string, unknown>; skillRoot?: string | null }>;
  /** паузы перед перезапусками (для тестов) */
  backoffMs?: number[];
  stableMs?: number;
}

/**
 * Единственный владелец процесса `codex app-server`: ленивый запуск, перезапуск при падении, маршрутизация
 * запросов сервера по `threadId` на раннеры. Пока Codex не нужен (CLI не установлен, чатов и вызовов `ensure` нет),
 * процесс не запускается.
 */
export class CodexHost {
  private srv: AppServer | null = null;
  private activeCliVersion?: string;
  private startedAt = 0;
  private starting: Promise<AppServer> | null = null;
  private reloadPending = false;
  private reloadingRunners = false;
  private runners = new Map<string, HostedRunner>();
  private stopped = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  private skillRoots = new Set<string>();
  private restartHandlers = new Set<(s: AppServer) => void>();
  private stopHandlers = new Set<() => void>();
  private opts: HostOptions;

  constructor(opts: HostOptions) {
    this.opts = opts;
  }

  /** Работающий app-server; `null`, если CLI не установлен или процесс не запущен. */
  server(): AppServer | null {
    return this.srv?.running ? this.srv : null;
  }

  /** Версия управляемого CLI, с которой был запущен текущий работающий `app-server`. */
  activeVersion(): string | undefined {
    return this.srv?.running ? this.activeCliVersion : undefined;
  }

  hasPendingReload(): boolean {
    return this.reloadPending;
  }

  installed(): boolean {
    const config = this.opts.getConfig();
    return this.opts.socketPath ? Boolean(config.codexMac) : fs.existsSync(config.codexPath);
  }

  /** Запустить app-server, если он ещё не запущен. Параллельные вызовы делят один запуск. */
  ensure(): Promise<AppServer> {
    return this.launch();
  }

  /** Adopt an updated CLI after all active chats finish; idle runners close immediately so a 30-min idle timer cannot block updates. */
  reloadWhenUnused(): void {
    if (this.stopped || (!this.srv && !this.starting)) return;
    this.reloadPending = true;
    if (this.reloadingRunners) return;
    this.reloadingRunners = true;
    try {
      for (const r of [...this.runners.values()]) {
        if (r.canReload?.()) r.close?.();
      }
    } finally {
      this.reloadingRunners = false;
    }
    if (!this.runners.size && !this.starting) void this.launch().catch((e) => {
      console.error('[codex] обновление процесса:', e instanceof Error ? e.message : e);
    });
  }

  private launch(): Promise<AppServer> {
    if (this.stopped) return Promise.reject(new Error('Codex остановлен'));
    if (this.reloadPending && !this.runners.size && !this.starting) {
      this.reloadPending = false;
      const old = this.srv;
      this.srv = null;
      old?.stop();
      for (const h of [...this.stopHandlers]) {
        try { h(); } catch (e) { console.error('[codex] обработчик остановки:', e); }
      }
    }
    const cur = this.server();
    if (cur) return Promise.resolve(cur);
    if (this.starting) return this.starting;
    if (!this.installed()) return Promise.reject(new Error('Codex не установлен или отключён'));
    const socket = this.opts.socketPath;
    if (socket) {
      try {
        if (!fs.lstatSync(socket).isSocket()) return Promise.reject(new Error('Туннель к Mac отключён'));
      } catch {
        return Promise.reject(new Error('Туннель к Mac отключён'));
      }
    }
    this.clearTimer();
    const p = this.spawn().finally(() => {
      if (this.starting === p) this.starting = null;
      // Let callers awaiting this launch register their runners before considering replacement.
      if (this.reloadPending) setImmediate(() => {
        if (this.reloadPending) this.reloadWhenUnused();
      }).unref();
    });
    this.starting = p;
    return p;
  }

  private async spawn(): Promise<AppServer> {
    const cfg = this.opts.getConfig();
    const socket = this.opts.socketPath;
    if (!socket) {
      fs.mkdirSync(this.opts.codexHome, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.opts.codexHome, 0o700);
    }
    const spawnedVersion = socket ? undefined : readManagedCodexVersion(cfg.codexPath);
    const srv = new AppServer({
      codexPath: cfg.codexPath,
      codexHome: this.opts.codexHome,
      args: socket ? undefined : ['app-server', ...(this.opts.extraArgs?.() ?? [])],
      socketPath: socket,
    });
    srv.onServerRequest((method, params) => this.route(method, params));
    srv.onExit(() => this.onExit(srv));
    try {
      await srv.start();
    } catch (e) {
      srv.stop();
      // в сообщении app-server путь к бинарю: клиенту он не нужен
      console.error('[codex] не удалось запустить:', e instanceof Error ? e.message : e);
      throw new Error('Не удалось запустить Codex');
    }
    if (this.stopped) {
      srv.stop();
      throw new Error('Codex остановлен');
    }
    this.srv = srv;
    this.activeCliVersion = spawnedVersion;
    this.startedAt = Date.now();
    this.applySkillRoots(srv);
    for (const h of [...this.restartHandlers]) {
      try { h(srv); } catch (e) { console.error('[codex] обработчик запуска:', e); }
    }
    return srv;
  }

  private onExit(srv: AppServer): void {
    if (this.srv !== srv) return;
    this.srv = null;
    this.activeCliVersion = undefined;
    if (Date.now() - this.startedAt >= (this.opts.stableMs ?? STABLE_MS)) this.attempt = 0;
    for (const h of [...this.stopHandlers]) {
      try { h(); } catch (e) { console.error('[codex] обработчик остановки:', e); }
    }
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.stopped || this.timer || this.starting) return;
    if (!this.installed()) return; // бинарь пропал: не крутимся впустую, следующий ensure попробует снова
    const steps = this.opts.backoffMs ?? BACKOFF_MS;
    const delay = steps[Math.min(this.attempt, steps.length - 1)];
    this.attempt++;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.launch().catch((e) => {
        console.error('[codex] перезапуск не удался:', e instanceof Error ? e.message : e);
        this.scheduleRestart();
      });
    }, delay);
    this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private applySkillRoots(srv: AppServer): Promise<unknown> {
    if (!this.skillRoots.size) return Promise.resolve();
    return srv.request('skills/extraRoots/set', { extraRoots: [...this.skillRoots] }).catch((e) => {
      console.error('[codex] каталоги скиллов:', e instanceof Error ? e.message : e);
    });
  }

  /**
   * Окружение проекта перед `thread/start` / `thread/resume`: добавляет `<cwd>/.claude/skills` к общим каталогам скиллов
   * app-server (они общие на процесс, набор только растёт и заново отправляется после перезапуска) и отдаёт `config`.
   * Ошибка окружения не мешает открыть чат.
   */
  async threadEnv(cwd: string): Promise<Record<string, unknown> | undefined> {
    let env: Awaited<ReturnType<NonNullable<HostOptions['projectEnv']>>> | undefined;
    try {
      env = await this.opts.projectEnv?.(cwd);
    } catch (e) {
      console.error('[codex] окружение проекта:', e instanceof Error ? e.message : e);
    }
    const srv = this.server();
    if (env?.skillRoot && !this.skillRoots.has(env.skillRoot)) {
      this.skillRoots.add(env.skillRoot);
      if (srv) await this.applySkillRoots(srv);
    }
    return env?.config;
  }

  /** Вызывается после каждого успешного запуска app-server (первого и после падения). */
  onRestart(h: (s: AppServer) => void): () => void {
    this.restartHandlers.add(h);
    return () => this.restartHandlers.delete(h);
  }

  /** Вызывается, когда процесс завершился сам (не из `stop()`). */
  onStop(h: () => void): () => void {
    this.stopHandlers.add(h);
    return () => this.stopHandlers.delete(h);
  }

  registerRunner(threadId: string, r: HostedRunner): void {
    this.runners.set(threadId, r);
  }

  unregisterRunner(threadId: string, r?: HostedRunner): void {
    if (!r || this.runners.get(threadId) === r) this.runners.delete(threadId);
    if (this.reloadPending) this.reloadWhenUnused();
  }

  private async route(method: string, params: any): Promise<unknown> {
    const r = typeof params?.threadId === 'string' ? this.runners.get(params.threadId) : undefined;
    if (!r) {
      console.error(`[codex] запрос ${method} по неизвестному треду — отклонён`);
      return declineFor(method);
    }
    return r.onServerRequest(method, params);
  }

  /** Остановить процесс и перезапуски. Дальше хост не оживает. */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
    const srv = this.srv;
    this.srv = null;
    this.activeCliVersion = undefined;
    srv?.stop();
  }
}
