import type { AppServer } from './appserver.ts';
import { oneLine, type SessionSummary, type UsageBucket } from '../transcripts.ts';
import { chatPromptPreview } from '../chat-attachments.ts';
import type { Thread } from './gen/v2/Thread.ts';
import type { ThreadListResponse } from './gen/v2/ThreadListResponse.ts';
import type { ThreadTokenUsage } from './gen/v2/ThreadTokenUsage.ts';
import { CodexUsageReader, type CodexUsage } from './usage.ts';
import type { CodexSubagentRollouts } from './subagent-rollouts.ts';

const REFRESH_MS = 5000;
const PAGE = 100;
const MAX_PAGES = 50; // потолок на случай зациклившегося курсора
const LIST_TIMEOUT_MS = 5000; // зависший app-server не должен держать обновление дольше
const FULL_SCAN_MS = 60_000; // между полными сканированиями — лёгкий запрос из базы состояния
// Субагентские источники не берём: интерактивные чаты — любой из этих клиентов
const SOURCE_KINDS = ['cli', 'vscode'];
const TITLE_MAX = 90; // как у Claude

interface Usage {
  tokens: UsageBucket;
  contextTokens: number;
  contextWindow?: number;
}

function usageOf(u: ThreadTokenUsage): Usage {
  const t = u.total;
  // У Claude input не включает прочитанный из кэша — приводим к тому же виду
  return {
    tokens: {
      cost: 0,
      input: Math.max(0, t.inputTokens - t.cachedInputTokens),
      output: t.outputTokens,
      cacheRead: t.cachedInputTokens,
      cacheWrite: t.cacheWriteInputTokens,
    },
    contextTokens: u.last.totalTokens,
    contextWindow: typeof u.modelContextWindow === 'number' && u.modelContextWindow > 0 ? u.modelContextWindow : undefined,
  };
}

const emptyTokens = (): UsageBucket => ({ cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const addTokens = (into: UsageBucket, from: UsageBucket) => {
  for (const k of Object.keys(into) as (keyof UsageBucket)[]) into[k] += from[k];
};

/** Чаты Codex для сайдбара: `thread/list` раз в 5 с, пока запущен app-server; токены — по `thread/tokenUsage/updated`. */
export class CodexCatalog {
  private threads = new Map<string, Thread>();
  private usage = new Map<string, Usage>();
  private storedUsage = new Map<string, CodexUsage>();
  private subagentUsage = new Map<string, CodexUsage>();
  private usageReader = new CodexUsageReader();
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private subscribed: { server: AppServer; off: () => void } | null = null;
  private closed = false;
  private lastFull = 0;
  // Уведомления, пришедшие, пока летит `thread/list`: применяются поверх его результата
  private missed: Array<{ method: string; params: any }> | null = null;
  private server: () => AppServer | null;
  private refreshMs: number;
  private listTimeoutMs: number;
  private renames = new Map<string, Promise<void>>();
  private rollouts?: CodexSubagentRollouts;

  constructor(server: () => AppServer | null, refreshMs = REFRESH_MS, listTimeoutMs = LIST_TIMEOUT_MS, rollouts?: CodexSubagentRollouts) {
    this.server = server;
    this.refreshMs = refreshMs;
    this.listTimeoutMs = listTimeoutMs;
    this.rollouts = rollouts;
  }

  /** Запустить периодическое обновление. Повторный вызов ничего не делает; после `stop()` оживляет каталог. */
  start(): void {
    if (this.timer) return;
    this.closed = false;
    this.timer = setInterval(() => void this.refresh(), this.refreshMs);
    this.timer.unref();
    void this.refresh();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe();
  }

  private unsubscribe(): void {
    this.subscribed?.off();
    this.subscribed = null;
  }

  /**
   * Подписка живёт, пока жив тот же app-server. Владелец сервера зовёт `sync()` сразу после его замены (иначе
   * подписка переедет при следующем обращении к каталогу и `tokenUsage` в промежутке потеряется).
   */
  sync(): void {
    const server = this.server();
    if (this.subscribed?.server === server) return;
    this.unsubscribe();
    if (!server || this.closed) return;
    this.subscribed = { server, off: server.onNotification((method, params) => this.onNotification(method, params)) };
  }

  private onNotification(method: string, p: any): void {
    if (this.closed) return;
    if (method === 'thread/tokenUsage/updated') {
      if (typeof p?.threadId === 'string' && p.tokenUsage?.total && p.tokenUsage?.last) this.usage.set(p.threadId, usageOf(p.tokenUsage));
      return;
    }
    if (method.startsWith('thread/')) this.missed?.push({ method, params: p });
    this.apply(method, p);
  }

  /** Изменение списка по уведомлению (или нашему собственному действию). */
  private apply(method: string, p: any): void {
    const id = p?.threadId;
    if (method === 'thread/name/updated' && typeof id === 'string') {
      const t = this.threads.get(id);
      if (t) this.threads.set(id, { ...t, name: p.threadName ?? null });
    } else if (method === 'thread/started') {
      const t = p?.thread;
      if (t?.id && t.parentThreadId == null && !t.ephemeral) this.threads.set(t.id, t);
    } else if ((method === 'thread/deleted' || method === 'thread/archived') && typeof id === 'string') {
      // Архив — наш флаг, а Codex-архив уводит тред из списка (`thread/list` без `archived` его не отдаёт)
      this.threads.delete(id);
      if (method === 'thread/deleted') this.usage.delete(id);
    } else if (method === 'thread/unarchived' && typeof id === 'string') {
      void this.refresh();
    }
  }

  /** Перечитать список. Параллельные вызовы делят один запрос; ошибка не стирает уже загруженный список. */
  refresh(): Promise<void> {
    return (this.inflight ??= this.load().finally(() => (this.inflight = null)));
  }

  /** Как `refresh()`, но не ждёт дольше `ms`: зависший Codex не должен задерживать остальное (остаётся прежний список). */
  async refreshWithin(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.refresh(), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async load(): Promise<void> {
    this.sync();
    const server = this.server();
    if (!server || !server.running) {
      this.threads.clear();
      return;
    }
    this.missed = [];
    try {
      const full = Date.now() - this.lastFull >= FULL_SCAN_MS;
      const next = new Map<string, Thread>();
      const seen = new Set<string>();
      let cursor: string | null = null;
      let complete = false;
      let repeated = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res: ThreadListResponse = await server.request<ThreadListResponse>(
          'thread/list',
          { limit: PAGE, sourceKinds: SOURCE_KINDS, ...(full ? {} : { useStateDbOnly: true }), ...(cursor ? { cursor } : {}) },
          this.listTimeoutMs,
        );
        if (this.closed || this.server() !== server) return;
        for (const t of res.data) if (t.parentThreadId == null) next.set(t.id, t);
        cursor = res.nextCursor;
        if (!cursor) {
          complete = true;
          break;
        }
        if (seen.has(cursor)) {
          console.error('[codex] thread/list: курсор повторился, список может быть неполным');
          repeated = true;
          break;
        }
        seen.add(cursor);
      }
      if (!complete && !repeated) console.error(`[codex] thread/list: больше ${MAX_PAGES} страниц, список может быть неполным`);
      // Неполный обход не должен выбрасывать известные чаты
      if (!complete) for (const [id, t] of this.threads) if (!next.has(id)) next.set(id, t);
      // The rollout is the durable source of cost and historical tokens. Bound filesystem concurrency;
      // unchanged files are only stat'ed, and growing files are read from the last complete record.
      const pending = [...next.values()].map((t) => ({ id: t.id, root: t.id, path: t.path, model: t.model }));
      const children = await this.rollouts?.list() ?? [];
      const byParent = new Map<string, typeof children>();
      for (const child of children) {
        const siblings = byParent.get(child.parentId) ?? [];
        siblings.push(child); byParent.set(child.parentId, siblings);
      }
      // Follow each root's tree once. Orphans, cycles and duplicate archived copies cannot add charges.
      const owners = new Map([...next.keys()].map((id) => [id, id]));
      for (const [parent, root] of owners) for (const child of byParent.get(parent) ?? []) {
        if (owners.has(child.id)) continue;
        owners.set(child.id, root);
        pending.push({ id: child.id, root, path: child.path, model: null });
      }
      const stored = new Map<string, CodexUsage>();
      const subagents = new Map<string, CodexUsage>();
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
        while (i < pending.length) {
          const t = pending[i++];
          const u = t.path ? await this.usageReader.read(t.path, t.model ?? undefined) : undefined;
          if (!u) continue;
          if (t.id === t.root) stored.set(t.id, u);
          else {
            let sum = subagents.get(t.root);
            if (!sum) { sum = { tokens: emptyTokens(), buckets: [] }; subagents.set(t.root, sum); }
            addTokens(sum.tokens, u.tokens);
            sum.buckets.push(...u.buckets);
          }
        }
      }));
      if (this.closed || this.server() !== server) return;
      if (full && complete) this.lastFull = Date.now();
      this.threads = next;
      this.storedUsage = stored;
      this.subagentUsage = subagents;
      for (const m of this.missed) this.apply(m.method, m.params);
      for (const id of this.usage.keys()) if (!this.threads.has(id)) this.usage.delete(id);
      this.usageReader.retain(new Set(pending.flatMap((t) => t.path ? [t.path] : [])));
    } catch (err) {
      if (!this.closed) console.error('[codex] thread/list:', err instanceof Error ? err.message : err);
    } finally {
      this.missed = null;
    }
  }

  private summary(t: Thread): SessionSummary {
    const live = this.usage.get(t.id);
    const stored = this.storedUsage.get(t.id);
    const u = live ?? stored;
    const children = this.subagentUsage.get(t.id);
    const tokens = { ...(u?.tokens ?? emptyTokens()) };
    if (children) addTokens(tokens, children.tokens);
    const cost = (stored?.tokens.cost ?? 0) + (children?.tokens.cost ?? 0);
    const named = t.name ? oneLine(t.name) : '';
    const preview = oneLine(chatPromptPreview(t.preview ?? ''));
    return {
      id: t.id,
      engine: 'codex',
      cwd: t.cwd || null,
      projectDir: t.cwd || '',
      title: named || oneLine(preview, TITLE_MAX) || 'Без названия',
      titleSource: named ? 'custom' : preview ? 'prompt' : 'none',
      firstPrompt: preview || undefined,
      createdAt: t.createdAt * 1000,
      updatedAt: t.updatedAt * 1000,
      prompts: 0,
      cost,
      tokens: { ...tokens, cost },
      lastModel: t.model ?? undefined,
      contextTokens: u?.contextTokens,
      contextWindow: u?.contextWindow,
      size: 0,
    };
  }

  list(): SessionSummary[] {
    this.sync();
    return [...this.threads.values()].map((t) => this.summary(t));
  }

  fileFor(id: string): string | undefined {
    return this.threads.get(id)?.path ?? undefined;
  }

  usageRows() {
    return [...this.threads.values()].flatMap((t) =>
      [...(this.storedUsage.get(t.id)?.buckets ?? []), ...(this.subagentUsage.get(t.id)?.buckets ?? [])].map((b) => ({
        id: t.id, cwd: t.cwd || null, hour: b.hour, model: b.model, u: { ...b.u }, estimated: true,
      })),
    );
  }

  get(id: string): SessionSummary | undefined {
    this.sync();
    const t = this.threads.get(id);
    return t ? this.summary(t) : undefined;
  }

  has(id: string): boolean {
    this.sync();
    return this.threads.has(id);
  }

  async rename(id: string, title: string): Promise<void> {
    return this.setName(id, title, false);
  }

  /** A late background title must never replace a title chosen by the user. */
  async renameIfUnnamed(id: string, title: string): Promise<void> {
    return this.setName(id, title, true);
  }

  private setName(id: string, title: string, onlyUnnamed: boolean): Promise<void> {
    const work = (this.renames.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const server = this.server();
      if (!server?.running) throw new Error('Codex не запущен');
      const thread = this.threads.get(id);
      if (onlyUnnamed && (!thread || thread.name?.trim())) return;
      await server.request('thread/name/set', { threadId: id, name: title });
      // Like a notification: the name survives a concurrent thread/list response.
      const n = { threadId: id, threadName: title };
      this.missed?.push({ method: 'thread/name/updated', params: n });
      this.apply('thread/name/updated', n);
    });
    this.renames.set(id, work);
    const clear = () => { if (this.renames.get(id) === work) this.renames.delete(id); };
    void work.then(clear, clear);
    return work;
  }
}

/** Слить списки чатов разных движков: новые сверху. */
export function mergeSessions<T extends { updatedAt: number }>(...lists: T[][]): T[] {
  return lists.flat().sort((a, b) => b.updatedAt - a.updatedAt);
}
