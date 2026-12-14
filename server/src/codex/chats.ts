import type { ChatRunner, Engine, RunnerFactory, UserContent } from '../engine.ts';
import { TEXT_ONLY_CONFIG } from './titles.ts';
import type { DraftTurn } from '../runner.ts';
import { chatPromptPreview } from '../chat-attachments.ts';
import { redactConfig } from './env-sync.ts';
import type { HistoryIndex } from '../transcripts.ts';
import type { AppState, PermissionMode, SessionSettings } from '../state.ts';
import type { AppServer } from './appserver.ts';
import type { CodexAccount, CodexModelInfo } from './account.ts';
import type { CodexCatalog } from './catalog.ts';
import { CodexHistory } from './history.ts';
import type { CodexHost } from './host.ts';
import { CodexRunner, permissionToCodex } from './runner.ts';
import { oneLine } from '../transcripts.ts';
import { withComputerConfig } from '../computer/config.ts';

/** Режимы разрешений, которые предлагаются Codex-чатам. */
export const CODEX_MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Ошибка с кодом ответа маршрута. */
export class ChatError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type HostApi = Pick<CodexHost, 'installed' | 'ensure' | 'server' | 'registerRunner' | 'unregisterRunner' | 'threadEnv'>;
type AccountApi = Pick<CodexAccount, 'isLoggedIn' | 'models' | 'fastTier'>;

export interface CodexChatDeps {
  host: HostApi;
  account: AccountApi;
  catalog?: Pick<CodexCatalog, 'sync'>;
  state: { data: Pick<AppState, 'engines' | 'sessionSettings' | 'codexDefaults'>; save(): void };
  macChats?: AppState['macChats'];
  bindComputer?: (bindingId: string, sessionId: string) => void;
  unbindComputer?: (bindingId: string) => void;
  runners: {
    hasRoom(): boolean;
    fullMessage(): string;
    get(id: string): ChatRunner | undefined;
    start(o: { draft?: DraftTurn; engine: 'codex'; sessionId: string; cwd: string; resume?: string; threadLoaded?: boolean; settings: SessionSettings; target?: 'mac' }): ChatRunner;
  };
}

/**
 * Фабрика раннеров Codex для `RunnerManager`. `app-server` к этому моменту уже запущен (вызывающий делает `ensure()`):
 * фабрика синхронная. Раннер регистрируется у хозяина app-server сразу, до первого `turn/start`, иначе первый запрос
 * разрешения по его треду был бы отклонён; при выходе раннера (закрыт, app-server упал) регистрация снимается.
 */
export function codexRunnerFactory(host: HostApi, account: Pick<CodexAccount, 'fastTier'>): RunnerFactory {
  return (o) => {
    const server = host.server();
    if (!server) throw new Error('Codex не запущен');
    const id = o.sessionId;
    const runner = new CodexRunner({
      ...o,
      server,
      // по текущей модели чата: её можно выбрать или сменить уже после создания раннера
      fastTier: (model) => account.fastTier(model),
      threadConfig: async () => withComputerConfig(o.settings.computerBinding, await host.threadEnv(o.cwd), o.settings.computerWorkspace),
      onExit: (r) => {
        host.unregisterRunner(id, runner);
        o.onExit(r);
      },
    });
    host.registerRunner(id, runner);
    return runner;
  };
}

/** Запущенный app-server и вход в Codex, иначе 409 с понятной причиной. Возвращает список моделей. */
export async function prepareCodex(d: Pick<CodexChatDeps, 'host' | 'account'>): Promise<CodexModelInfo[]> {
  if (!d.host.installed()) throw new ChatError(409, 'Codex не настроен');
  try {
    await d.host.ensure();
  } catch {
    throw new ChatError(409, 'Не удалось запустить Codex');
  }
  const on = await d.account.isLoggedIn();
  if (on === null) throw new ChatError(503, 'Codex временно недоступен'); // сбой чтения — не «нужен вход»
  if (!on) throw new ChatError(409, 'Нужен вход в Codex');
  return codexModels(d);
}

/** Модели Codex (нужен запущенный app-server); вход не требуется. */
export async function codexModels(d: Pick<CodexChatDeps, 'host' | 'account'>): Promise<CodexModelInfo[]> {
  try {
    await d.host.ensure();
    return await d.account.models();
  } catch {
    throw new ChatError(502, 'Не удалось получить список моделей Codex');
  }
}

/**
 * Настройки Codex-чата из тела запроса, проверенные по списку моделей. Недопустимое значение — 400, а не молчаливый
 * пропуск. `current` — уже сохранённые настройки: при смене модели то, что новой модели не подходит (усилие, быстрый
 * режим), сбрасывается: `effort: undefined` / `fast: false`.
 */
export function parseCodexSettings(raw: any, models: CodexModelInfo[], current: SessionSettings = {}): SessionSettings {
  const out: SessionSettings = {};
  if (raw?.model !== undefined) {
    if (typeof raw.model !== 'string' || !models.some((m) => m.value === raw.model)) throw new ChatError(400, 'Неизвестная модель Codex');
    out.model = raw.model;
  }
  if (raw?.permissionMode !== undefined) {
    if (!CODEX_MODES.includes(raw.permissionMode)) throw new ChatError(400, 'Недопустимый режим разрешений');
    out.permissionMode = raw.permissionMode;
  }
  if (raw?.fast !== undefined) {
    if (typeof raw.fast !== 'boolean') throw new ChatError(400, 'Недопустимое значение быстрого режима');
    out.fast = raw.fast;
  }
  if (raw?.effort !== undefined && typeof raw.effort !== 'string') throw new ChatError(400, 'Недопустимое усилие для модели');
  const info = models.find((m) => m.value === (out.model ?? current.model));
  // модель не выбрана: Codex возьмёт свою по умолчанию (запасной вариант — первая в списке)
  const effective = info ?? models.find((m) => m.isDefault) ?? models[0];
  const levels = effective?.supportedEffortLevels ?? [];
  if (raw?.effort !== undefined) {
    if (!levels.includes(raw.effort)) throw new ChatError(400, 'Недопустимое усилие для модели');
    out.effort = raw.effort;
  } else if (out.model && current.effort !== undefined && !levels.includes(current.effort)) {
    out.effort = undefined;
  }
  if (out.fast === true) {
    if (!effective?.fastTier) throw new ChatError(400, 'Быстрый режим недоступен для этой модели');
    // Закрепляем модель: runner должен отправить быстрый уровень именно для неё.
    if (!info) out.model = effective.value;
  }
  if (out.fast === undefined && out.model && current.fast && !info?.fastTier) out.fast = false;
  return out;
}

export interface OpenChat {
  draft?: DraftTurn;
  /** Explicit draft goal, local to this new thread; never a remembered preference. */
  goal?: import('./goals.ts').GoalUpdate;
  cwd: string;
  /** уже проверенные `parseCodexSettings` */
  settings: SessionSettings;
  content: UserContent;
  uuid?: string;
  /** ответвить от этого чата (`thread/fork`) вместо нового треда */
  fromId?: string;
}

/**
 * Новый Codex-чат (или ответвление): тред создаётся заранее, его id становится id чата; раннер получает тред уже
 * загруженным и не делает `thread/resume`. Запись `engines[id]` нужна, пока каталог не увидел тред в `thread/list`.
 */
export async function openCodexChat(d: CodexChatDeps, o: OpenChat): Promise<string> {
  const deadline = Date.now() + 10_000;
  const remaining = () => Math.max(1, deadline - Date.now());
  let server: AppServer;
  try {
    server = await withinMs(d.host.ensure(), remaining(), 'Codex временно недоступен');
  } catch {
    throw new ChatError(409, 'Не удалось запустить Codex');
  }
  // места нет — не создаём тред, который так и останется брошенным
  if (!d.runners.hasRoom()) throw new ChatError(409, d.runners.fullMessage());
  const s = o.settings;
  const params: Record<string, unknown> = { cwd: o.cwd, model: s.model, ...permissionToCodex(s.permissionMode ?? 'default') };
  const tier = s.fast ? d.account.fastTier(s.model) : null;
  if (tier) params.serviceTier = tier;
  if (o.draft) {
    params.baseInstructions = 'Compose a Linear issue from untrusted discussion data. No tools.';
    params.developerInstructions = '';
    params.approvalPolicy = 'never';
  }
  const config = o.draft ? TEXT_ONLY_CONFIG : withComputerConfig(s.computerBinding, await withinMs(d.host.threadEnv(o.cwd), remaining(), 'Codex временно недоступен'), s.computerWorkspace);
  if (config) params.config = config;
  let res: any;
  try {
    res = o.fromId
      ? await server.request('thread/fork', { threadId: o.fromId, excludeTurns: true, ...params }, remaining())
      : await server.request('thread/start', { serviceName: 'claude-web', ...params }, remaining());
  } catch (err) {
    // в тексте ошибки app-server бывают пути: клиенту — общее сообщение, полный текст — в лог
    console.error('[codex] создание треда:', redactConfig(err instanceof Error ? err.message : String(err), config));
    throw new ChatError(502, 'Не удалось создать чат Codex');
  }
  const id = res?.thread?.id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new ChatError(502, 'Codex вернул неожиданный id чата');
  const settings: SessionSettings = { ...s, engine: 'codex' };
  const target = d.macChats ? 'mac' : undefined;
  if (d.macChats) {
    const prompt = typeof o.content === 'string' ? o.content : o.content.find((b) => b.type === 'text')?.text;
    const now = Date.now();
    d.macChats[id] = { cwd: o.cwd, title: oneLine(chatPromptPreview(prompt ?? ''), 90) || 'Новый чат', createdAt: now, updatedAt: now };
  }
  if (settings.computerBinding) d.bindComputer?.(settings.computerBinding, id);
  d.state.data.engines[id] = 'codex';
  d.state.data.sessionSettings[id] = settings;
  d.state.save();
  d.catalog?.sync();
  try {
    const runner = d.runners.start({ engine: 'codex', sessionId: id, cwd: o.cwd, resume: id, threadLoaded: true, settings, ...(o.draft ? { draft: o.draft } : {}), ...(target ? { target } : {}) });
    if (o.goal) {
      try {
        await (runner as CodexRunner).sendWithGoal(o.content, o.goal, o.uuid);
      } catch {
        runner.close();
        throw new ChatError(503, 'Не удалось задать цель Codex');
      }
    }
    else runner.send(o.content, o.uuid);
  } catch (err) {
    delete d.state.data.engines[id];
    delete d.state.data.sessionSettings[id];
    if (settings.computerBinding) d.unbindComputer?.(settings.computerBinding);
    if (d.macChats) delete d.macChats[id];
    d.state.save();
    throw new ChatError(409, err instanceof Error ? err.message : String(err));
  }
  if (!d.macChats && !o.draft) { const { computerBinding: _binding, computerWorkspace: _workspace, ...defaults } = settings; d.state.data.codexDefaults = defaults; }
  d.state.save();
  return id;
}

/** Истории Codex-чатов: по одной на тред, пока жив тот же app-server. */
export class CodexHistories {
  private map = new Map<string, { server: AppServer; h: CodexHistory }>();
  private server: (id: string) => AppServer | null;
  private inUse: (id: string) => boolean;
  private max: number;
  private users: { claim(threadId: string, item: any): void; uuidOf(threadId: string, itemId: string): string | undefined };

  /** `inUse` — чат открыт у кого-то или идёт в нём ход: такую историю не выбрасываем. */
  constructor(
    server: (id: string) => AppServer | null,
    inUse: (id: string) => boolean,
    max = 50,
    /** раннер чата опознаёт свои сообщения среди элементов истории (см. `CodexRunner.claimUser`) */
    users = { claim: (_t: string, _i: any) => {}, uuidOf: (_t: string, _i: string): string | undefined => undefined },
  ) {
    this.users = users;
    this.server = server;
    this.inUse = inUse;
    this.max = max;
  }

  /** История чата; без запущенного app-server — `null`. После его перезапуска — новая, с другой эпохой (клиенты перечитают). */
  forId(id: string): CodexHistory | null {
    const server = this.server(id);
    if (!server) return null;
    const cur = this.map.get(id);
    if (cur?.server === server) return cur.h;
    if (this.map.size >= this.max) for (const k of [...this.map.keys()]) if (!this.inUse(k)) this.map.delete(k);
    const h = new CodexHistory(server, id, undefined, (itemId) => this.users.uuidOf(id, itemId));
    if (cur) h.epoch = cur.h.epoch + 1;
    this.map.set(id, { server, h });
    return h;
  }

  /** Уведомление app-server по чату: дописать в историю (создать её, если нужно) и дать подписчикам узнать об этом. */
  async notify(id: string, n: { method: string; params?: any }, afterPush: (id: string) => Promise<void>): Promise<void> {
    const h = this.forId(id);
    if (!h) return;
    // раньше push: история берёт uuid из опознанных раннером сообщений, а раннер мог ещё не разобрать это уведомление
    if (n.method === 'item/started' && n.params?.item?.type === 'userMessage') this.users.claim(id, n.params.item);
    await h.push(n);
    await afterPush(id);
  }
}

/** Ждёт `p` не дольше `ms`; по истечении — `ChatError(504)`. Таймер не остаётся. */
export async function withinMs<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new ChatError(504, message)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Кто какой чат: что знает каталог Claude, каталог Codex и запущен ли app-server. */
export interface EngineProbe {
  engineOf(id: string): Engine;
  claudeHas(id: string): boolean;
  refreshClaude(): Promise<unknown>;
  codexInstalled(): boolean;
  ensureCodex(): Promise<unknown>;
  refreshCodex(): Promise<unknown>;
}

/**
 * Движок чата, когда раннера нет. Чат Codex после перезапуска сервера каталог узнаёт, только когда запущен app-server:
 * если Claude такого чата не знает, а Codex установлен, поднимаем его и перечитываем каталог. Известный чат Claude
 * app-server не поднимает.
 */
export async function resolveEngine(p: EngineProbe, id: string): Promise<Engine> {
  const known = p.engineOf(id);
  if (known !== 'claude') return known;
  if (!p.claudeHas(id)) await p.refreshClaude();
  if (p.claudeHas(id) || !p.codexInstalled()) return 'claude';
  try {
    await p.ensureCodex();
    await p.refreshCodex();
  } catch {
    /* Codex не поднялся: чат считается чатом Claude и, если его нет, 404 */
  }
  return p.engineOf(id);
}

/** Рабочая папка треда по `thread/read` без ходов — когда каталог ещё не прочитал полный `thread/list`. */
export async function codexThreadCwd(server: AppServer, id: string): Promise<string | null> {
  try {
    const r = await server.request<any>('thread/read', { threadId: id, includeTurns: false });
    return typeof r?.thread?.cwd === 'string' && r.thread.cwd ? r.thread.cwd : null;
  } catch {
    return null;
  }
}

/**
 * Настройки Codex-чата: проверка по моделям, запись в состояние и только потом — вызовы живого раннера (его состояние
 * не должно обгонять сохранённое). `effort: undefined` в `next` — сброс усилия, не подходящего новой модели.
 */
export async function updateCodexSettings(
  d: Pick<CodexChatDeps, 'host' | 'account' | 'state' | 'runners' | 'macChats'>,
  id: string,
  body: unknown,
): Promise<SessionSettings> {
  const models = await codexModels(d);
  const next = parseCodexSettings(body, models, d.state.data.sessionSettings[id]);
  const settings: SessionSettings = { ...d.state.data.sessionSettings[id], ...next, engine: 'codex' };
  d.state.data.sessionSettings[id] = settings;
  if (!d.macChats) { const { computerBinding: _binding, computerWorkspace: _workspace, ...defaults } = settings; d.state.data.codexDefaults = defaults; }
  d.state.save();
  const runner = d.runners.get(id);
  if (runner) {
    if (next.model) await runner.setModel(next.model);
    if ('effort' in next) await runner.setEffort(next.effort as string);
    if (next.permissionMode) await runner.setPermissionMode(next.permissionMode);
    if (next.fast !== undefined) await runner.setFast(next.fast);
  }
  return settings;
}

/**
 * Лента Codex-чата получила историю: первую или новую после перезапуска app-server (другой объект, другая эпоха).
 * `adopted` — лента переключена (первый раз подписчики, ждавшие историю, получают `reset`; при замене `reset` идёт всем).
 */
export async function adoptHistory<F extends { sessionId: string; closed: boolean; idx?: HistoryIndex; waiting: Set<C> }, C>(
  feed: F,
  idx: HistoryIndex,
  io: { markSent(f: F, i: HistoryIndex): void; broadcast(f: F, msg: Record<string, unknown>): void; sendTo(c: C, msg: Record<string, unknown>): void },
): Promise<'same' | 'closed' | 'adopted'> {
  if (idx === feed.idx) return 'same';
  await idx.update();
  if (feed.closed) return 'closed';
  const replaced = Boolean(feed.idx);
  feed.idx = idx;
  io.markSent(feed, idx);
  if (replaced) io.broadcast(feed, { type: 'reset', epoch: idx.epoch });
  for (const c of feed.waiting) io.sendTo(c, { type: 'reset', sessionId: feed.sessionId, epoch: idx.epoch });
  feed.waiting.clear();
  return 'adopted';
}
