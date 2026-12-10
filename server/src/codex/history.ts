import type { AppServer } from './appserver.ts';
import { splitChatFiles } from '../chat-attachments.ts';
import { blockOf } from './blocks.ts';
import { isCapacityContinuation, isCapacityError } from './capacity.ts';
import { changesOldNew } from './diff.ts';
import { generatedImage, imageMediaType, inlineImage, localImage, outputImages, rolloutImage, type ChatImage } from './images.ts';
import { CodexTurnMetadata } from './turn-metadata.ts';
import {
  LIMITS,
  stripAnsi,
  truncateInput,
  windowRange,
  type ClientBlock,
  type ClientItem,
  type HistoryIndex,
  type ToolResult,
  type UpdateResult,
  type WindowResult,
} from '../transcripts.ts';

/** Результат вызова инструмента: полный текст хранится целиком, обрезка — при выдаче (как у Claude-результатов). */
interface Stored {
  text: string;
  isError: boolean;
  imageRefs?: { ref: string; mediaType: string }[];
}

interface Converted {
  item: ClientItem;
  /** id блока `tool_use` и его результат, когда элемент уже завершён */
  result?: Stored;
}

// «list_turns is not supported yet» — настоящий ответ CLI на thread/read includeTurns для треда без первого хода
const NOT_MATERIALIZED = /not materialized|no rollout found|list_turns is not supported yet/i;
/** Не чаще раза в столько мс повторяем упавшее чтение треда. */
const RETRY_MS = 5000;

function userText(content: any[]): string {
  const text = content
    .map((c) => {
      if (c?.type === 'text') return String(c.text ?? '');
      if (c?.type === 'skill') return `/${c.name}`;
      if (c?.type === 'mention') return `@${c.name}`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
  if (text) return text;
  return '';
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v });

/** Текстовые части ответа MCP / динамического инструмента. */
function contentText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((p: any) => (typeof p?.text === 'string' ? p.text : typeof p?.type === 'string' && /image|audio/.test(p.type) ? `[${p.type}]` : ''))
    .filter(Boolean)
    .join('\n');
}

function todosOf(text: string) {
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
    .map((content) => ({ content, status: 'pending', activeForm: content }));
}

/** Блок + результат для элемента Codex; `null` — элемент в чате не показывается (в потоке раннера блока у него тоже нет). */
function blockFor(item: any): { block: ClientBlock; result?: Stored } | null {
  const kind = blockOf(item);
  if (!kind) return null;
  const done = (s: string) => s !== 'inProgress';
  const tool = (name: string, input: unknown, result?: Stored) => ({ block: { type: 'tool_use', id: item.id, name, input } as ClientBlock, result });
  switch (item?.type) {
    case 'agentMessage':
      return { block: { type: 'text', text: String(item.text ?? '') } };
    case 'reasoning':
      return { block: { type: 'thinking', text: [...(item.summary ?? []), ...(item.content ?? [])].join('\n\n') } };
    case 'imageView':
      return { block: { type: 'image', id: item.id }, result: { text: '', isError: false } };
    case 'imageGeneration': {
      const failed = Boolean(item.failure) || ['failed', 'canceled', 'cancelled'].includes(item.status);
      const complete = failed || item.status === 'completed';
      const text = failed ? (item.failure?.type === 'usageLimitExceeded' ? 'Исчерпан лимит генерации изображений.' : 'Не удалось создать изображение.') : '';
      return { block: { type: 'image', id: item.id }, result: complete ? { text, isError: failed } : undefined };
    }
    case 'commandExecution': {
      const failed = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
      return tool('Bash', { command: String(item.command ?? '') }, done(item.status) ? { text: stripAnsi(String(item.aggregatedOutput ?? '')), isError: failed } : undefined);
    }
    case 'fileChange': {
      const changes: any[] = Array.isArray(item.changes) ? item.changes : [];
      const bad = item.status === 'failed' || item.status === 'declined';
      const result = done(item.status) ? { text: item.status === 'completed' ? '' : item.status === 'declined' ? 'Правка отклонена' : 'Правка не применена', isError: bad } : undefined;
      if (kind.name === 'Write') return tool('Write', { file_path: changes[0].path, content: String(changes[0].diff ?? '') }, result);
      const { old: oldText, new: newText } = changesOldNew(changes);
      return tool(
        'Edit',
        {
          file_path: changes[0]?.path ?? '',
          old_string: oldText,
          new_string: newText,
          files: changes.map((c) => ({ path: c.path, kind: c.kind?.type, ...(c.kind?.move_path ? { move_path: c.kind.move_path } : {}) })),
        },
        result,
      );
    }
    case 'mcpToolCall': {
      const r = item.result;
      const text = item.error?.message ?? (r ? [contentText(r.content), r.structuredContent != null && !contentText(r.content) ? JSON.stringify(r.structuredContent) : ''].filter(Boolean).join('\n') : '');
      return tool(`mcp__${item.server}__${item.tool}`, asObject(item.arguments), done(item.status) ? { text, isError: item.status === 'failed' || Boolean(item.error) } : undefined);
    }
    case 'dynamicToolCall':
      return tool(String(item.tool), asObject(item.arguments), done(item.status) ? { text: contentText(item.contentItems), isError: item.status === 'failed' || item.success === false } : undefined);
    case 'webSearch': {
      const a = item.action;
      const query = item.query || a?.query || (Array.isArray(a?.queries) ? a.queries.join(' · ') : '') || a?.url || '';
      const text = Array.isArray(item.results) ? item.results.map((r: any) => (typeof r === 'string' ? r : r?.title || r?.url || '')).filter(Boolean).join('\n') : '';
      return tool('WebSearch', { query }, { text, isError: false });
    }
    case 'plan':
      return tool('TodoWrite', { todos: todosOf(String(item.text ?? '')) }, { text: '', isError: false });
    case 'collabAgentToolCall': {
      const states = Object.entries(item.agentsStates ?? {})
        .map(([id, s]: [string, any]) => `${id}: ${s?.status ?? ''}${s?.message ? ` — ${s.message}` : ''}`)
        .join('\n');
      const input = { description: String(item.tool), prompt: String(item.prompt ?? ''), ...(item.model ? { subagent_type: item.model } : {}) };
      return tool('Task', input, done(item.status) ? { text: states, isError: item.status === 'failed' } : undefined);
    }
    case 'subAgentActivity':
      return tool('Task', { description: `${item.kind}: ${item.agentPath || item.agentThreadId}`, prompt: '' }, { text: '', isError: false });
    default:
      return null;
  }
}

/** Системная строка в конце хода: ошибка или прерывание (после перезагрузки в истории иначе не видно, чем кончился ход). */
function turnEnd(turn: any, ts: string): ClientItem | null {
  if (turn?.status === 'failed' || turn?.error?.message) {
    return { seq: 0, uuid: `${turn.id}:end`, msgId: String(turn.id), ts, kind: 'system', subtype: isCapacityError(turn.error) ? 'capacity_error' : 'turn_error', level: 'error', text: String(turn.error?.message || 'Ход завершился ошибкой') };
  }
  if (turn?.status === 'interrupted') return { seq: 0, uuid: `${turn.id}:end`, msgId: String(turn.id), ts, kind: 'system', subtype: 'turn_interrupted', level: 'info', text: 'Ход прерван' };
  return null;
}

/** История Codex-чата в формате веба: тот же `ClientItem`, что у Claude, но из `thread/read` и уведомлений. */
export class CodexHistory implements HistoryIndex {
  epoch = 0;
  private items: ClientItem[] = [];
  private byUuid = new Map<string, number>();
  private results = new Map<string, Stored>();
  private resultOrder: string[] = [];
  /** индекс блока по id элемента, отдельно для каждого хода: считается в порядке старта, как в потоке раннера */
  private blocks = new Map<string, Map<string, number>>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private failedAt = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private server: Pick<AppServer, 'request'> & Partial<Pick<AppServer, 'isMac'>>;
  private threadId: string;
  private rolloutPath?: string;
  private needsPathRefresh = false;
  private turnMetadata = new CodexTurnMetadata();
  private turnDetails = new Map<string, { model?: string; effort?: string }>();
  private imageSources = new Map<string, { input: any; itemId: string; index: number }>();
  private retryMs: number;
  /** наш uuid сообщения пользователя по id элемента (знает раннер); без него — `clientId ?? id` */
  private userUuidOf: (itemId: string) => string | undefined;

  constructor(server: Pick<AppServer, 'request'> & Partial<Pick<AppServer, 'isMac'>>, threadId: string, retryMs = RETRY_MS, userUuidOf: (itemId: string) => string | undefined = () => undefined) {
    this.userUuidOf = userUuidOf;
    this.server = server;
    this.threadId = threadId;
    this.retryMs = retryMs;
  }

  get total() {
    return this.items.length;
  }

  private get isMac() { return this.server.isMac === true; }

  get resultCount() {
    return this.resultOrder.length;
  }

  resultIdsFrom(n: number): string[] {
    return this.resultOrder.slice(n);
  }

  /**
   * Первый вызов читает тред целиком, дальше история растёт только через `push`. Упавшее чтение первый раз
   * бросает ошибку, а повторяется не чаще `retryMs`: пока не пора, вызов тихо ничего не делает.
   */
  async update(): Promise<UpdateResult> {
    const from = this.items.length;
    const results = this.resultOrder.length;
    await this.ensureLoaded();
    return { reset: false, appendedFrom: from, newToolResults: this.resultOrder.slice(results) };
  }

  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (this.failedAt && Date.now() - this.failedAt < this.retryMs) return Promise.resolve();
    this.loading ??= this.load().finally(() => (this.loading = null));
    return this.loading;
  }

  private async load() {
    let turns: any[] = [];
    try {
      const r = await this.server.request<any>('thread/read', { threadId: this.threadId, includeTurns: true });
      this.rolloutPath = this.isMac ? undefined : r?.thread?.path ?? undefined;
      turns = r?.thread?.turns ?? [];
      this.needsPathRefresh = !this.rolloutPath && turns.length === 0;
      await this.refreshTurnMetadata();
      // Уведомления, успевшие прийти до ответа, уже в списке: дубли по id пропускаются.
      for (const t of turns) this.addTurn(t);
    } catch (err) {
      // Новый тред без единого сообщения ещё не записан на диск: истории просто нет, дальше её ведёт push.
      if (!NOT_MATERIALIZED.test(String((err as Error)?.message))) {
        this.failedAt = Date.now();
        console.error('[codex] thread/read', this.threadId, (err as Error)?.message);
        throw err;
      }
      this.needsPathRefresh = true;
    }
    this.failedAt = 0;
    this.loaded = true;
  }

  private addTurn(turn: any) {
    const ts = typeof turn?.startedAt === 'number' ? new Date(turn.startedAt * 1000).toISOString() : undefined;
    for (const it of turn?.items ?? []) this.add(turn.id, it, ts, turn.status === 'inProgress');
    const end = turnEnd(turn, ts ?? new Date().toISOString());
    if (end) this.append(end);
  }

  private async refreshTurnMetadata() {
    if (!this.rolloutPath) return;
    this.turnDetails = await this.turnMetadata.read(this.rolloutPath);
    let changed = false;
    for (const item of this.items) {
      if (item.kind !== 'assistant' || !item.msgId) continue;
      const detail = this.turnDetails.get(item.msgId);
      if (!detail || (item.model === detail.model && item.effort === detail.effort)) continue;
      item.model = detail.model;
      item.effort = detail.effort;
      changed = true;
    }
    if (changed) this.epoch++;
  }

  private async refreshRolloutPath() {
    if (this.isMac || !this.needsPathRefresh) return;
    this.needsPathRefresh = false;
    try {
      const r = await this.server.request<any>('thread/read', { threadId: this.threadId, includeTurns: false });
      this.rolloutPath = r?.thread?.path ?? undefined;
      if (!this.rolloutPath) this.needsPathRefresh = true;
    } catch {
      // The completed turn is still shown; another turn can retry path discovery.
      this.needsPathRefresh = true;
    }
  }

  /** Номер блока элемента в ходе; у не показываемых элементов его нет. */
  private reserve(turnId: string, raw: any): number | undefined {
    if (!blockOf(raw)) return undefined;
    let m = this.blocks.get(turnId);
    if (!m) this.blocks.set(turnId, (m = new Map()));
    let i = m.get(raw.id);
    if (i === undefined) m.set(raw.id, (i = m.size));
    return i;
  }

  private append(item: ClientItem) {
    if (this.byUuid.has(item.uuid)) return;
    item.seq = this.items.length;
    this.byUuid.set(item.uuid, item.seq);
    this.items.push(item);
  }

  private add(turnId: string, raw: any, ts = new Date().toISOString(), provisional = false) {
    const conv = this.convert(turnId, raw, ts);
    if (!conv) return;
    if (conv.item.kind === 'assistant') Object.assign(conv.item, this.turnDetails.get(turnId));
    if (provisional && (raw.type === 'agentMessage' || raw.type === 'reasoning')) conv.item.provisional = true;
    const sources = outputImages(raw);
    const imageRefs = sources.map((input, index) => {
      const ref = `${raw.id}:${index}`;
      this.imageSources.set(ref, { input, itemId: String(raw.id), index });
      return { ref, mediaType: imageMediaType(input) };
    });
    if (conv.result && imageRefs.length) conv.result.imageRefs = imageRefs;
    const have = this.byUuid.get(conv.item.uuid);
    if (have !== undefined) {
      const previous = this.items[have];
      if (previous.provisional && !conv.item.provisional) {
        // thread/read мог прочитать растущий текст. Завершение заменяет его на месте и заставляет подписчиков
        // перечитать окно, даже если HTTP уже выдал финальную версию до следующей проверки ленты.
        this.items[have] = { ...conv.item, seq: previous.seq, ts: previous.ts, blockIndex: previous.blockIndex };
        this.epoch++;
      }
      // У незавершённого инструмента в чтении ещё не было результата.
      const id = conv.item.blocks?.[0]?.id;
      if (id && conv.result && !this.results.has(id)) this.setResult(id, conv.result);
    } else {
      if (conv.item.blocks) conv.item.blockIndex = this.reserve(turnId, raw);
      this.append(conv.item);
      const id = conv.item.blocks?.[0]?.id;
      if (id && conv.result) this.setResult(id, conv.result);
    }
    // Результат инструмента показываем отдельной строкой, чтобы картинка не скрылась в группе шагов.
    if (imageRefs.length && conv.item.blocks?.[0]?.type !== 'image') this.append({ seq: 0, uuid: `${raw.id}:images`, ts, kind: 'assistant', msgId: turnId, ...this.turnDetails.get(turnId), blocks: [{ type: 'image', id: raw.id }] });
  }

  private setResult(id: string, r: Stored) {
    this.results.set(id, r);
    this.resultOrder.push(id);
  }

  private convert(turnId: string, it: any, ts: string): Converted | null {
    if (it?.type === 'userMessage') {
      if (isCapacityContinuation(it.content)) return null;
      const uuid = String(this.userUuidOf(String(it.id)) ?? it.clientId ?? it.id);
      const images: NonNullable<ClientItem['images']> = [];
      let index = 0;
      for (const [block, input] of (it.content ?? []).entries()) {
        if (input?.type !== 'image' && input?.type !== 'localImage') continue;
        const ref = `${uuid}:${block}`;
        images.push({ ref, mediaType: imageMediaType(input) });
        this.imageSources.set(ref, { input, itemId: String(it.id), index: index++ });
      }
      return { item: { seq: 0, uuid, ts, kind: 'user', ...splitChatFiles(userText(it.content ?? [])), ...(images.length ? { images } : {}) } };
    }
    if (it?.type === 'contextCompaction') return { item: { seq: 0, uuid: String(it.id), ts, kind: 'compact', text: '' } };
    const b = blockFor(it);
    if (!b) return null;
    return { item: { seq: 0, uuid: String(it.id), itemId: String(it.id), ts, kind: 'assistant', msgId: turnId, blocks: [b.block] }, result: b.result };
  }

  /**
   * Уведомление Codex по этому треду: старт элемента (`item/started` — только занимает номер блока, как в потоке),
   * завершённый элемент (`item/completed`) или итог хода (`turn/completed`).
   */
  push(n: { method: string; params?: any }): Promise<void> {
    const run = async () => {
      if (n.params?.threadId !== this.threadId) return;
      if (n.method !== 'item/started' && n.method !== 'item/completed' && n.method !== 'turn/completed') return;
      // Пока истории нет, ждём чтение: оно уже включает завершённое. Не вышло — следующий `update()` повторит.
      try {
        await this.ensureLoaded();
      } catch {
        return;
      }
      if (!this.loaded) return;
      if (n.method === 'turn/completed') await this.refreshRolloutPath();
      if (n.method === 'item/completed' || n.method === 'turn/completed') await this.refreshTurnMetadata();
      if (n.method === 'item/started') this.reserve(String(n.params.turnId), n.params.item);
      else if (n.method === 'item/completed') this.add(String(n.params.turnId), n.params.item);
      else if (n.params.turn?.id) this.addTurn(n.params.turn);
    };
    this.chain = this.chain.then(run, run);
    return this.chain as Promise<void>;
  }

  /** Копия элемента с обрезанными входными данными (полные — в `fullEntry`). */
  private view(it: ClientItem): ClientItem {
    if (!it.blocks) return it;
    const blocks = it.blocks.map((b) => (b.type === 'tool_use' ? { ...b, ...(({ value, truncated }) => ({ input: value, truncated }))(truncateInput(b.input)) } : b));
    return { ...it, blocks };
  }

  async window(opts: { tail?: number; before?: number; after?: number; limit?: number }): Promise<WindowResult> {
    const { start, end } = windowRange(this.items.length, opts);
    return this.read(start, end);
  }

  async itemsFrom(seq: number): Promise<WindowResult> {
    return this.read(Math.max(0, seq), this.items.length);
  }

  private async read(start: number, end: number): Promise<WindowResult> {
    const items = this.items.slice(start, end).map((i) => this.view(i));
    const wanted: string[] = [];
    for (const it of items) for (const b of it.blocks ?? []) if ((b.type === 'tool_use' || b.type === 'image') && b.id) wanted.push(b.id);
    return { total: this.items.length, epoch: this.epoch, start, items, toolResults: await this.readToolResults(wanted) };
  }

  async readToolResults(ids: string[], limit = LIMITS.toolResultPreview): Promise<Record<string, ToolResult>> {
    const out: Record<string, ToolResult> = {};
    for (const id of ids) {
      const r = this.results.get(id);
      if (!r) continue;
      out[id] = { text: r.text.length > limit ? r.text.slice(0, limit) : r.text, isError: r.isError, truncated: r.text.length > limit, length: r.text.length, images: r.imageRefs?.length ?? 0, ...(r.imageRefs ? { imageRefs: r.imageRefs } : {}) };
    }
    return out;
  }

  async fullEntry(uuid: string): Promise<ClientItem | null> {
    const i = this.byUuid.get(uuid);
    return i === undefined ? null : this.items[i];
  }

  async image(uuid: string, block: number): Promise<ChatImage | null> {
    const source = this.imageSources.get(`${uuid}:${block}`);
    if (!source) return null;
    const readImage = this.isMac ? async (path: string) => {
      try {
        const { dataBase64 } = await this.server.request<{ dataBase64: string }>('fs/readFile', { path }, 5000);
        return inlineImage(`data:image/png;base64,${dataBase64}`);
      } catch { return null; }
    } : localImage;
    if (source.input.type === 'imageGeneration') return generatedImage(source.input, readImage);
    const image = source.input.type === 'image' ? inlineImage(source.input.url) : await readImage(source.input.path);
    if (image || this.isMac) return image;
    if (!this.rolloutPath) {
      try {
        const r = await this.server.request<any>('thread/read', { threadId: this.threadId, includeTurns: false });
        this.rolloutPath = r?.thread?.path ?? undefined;
      } catch { return null; }
    }
    return this.rolloutPath ? rolloutImage(this.rolloutPath, source.itemId, source.index) : null;
  }
}
