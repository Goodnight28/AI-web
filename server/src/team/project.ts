import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type WebSocket from 'ws';
import { searchPhrase, searchText } from '../search-text.ts';
import { control } from './failover.ts';
import { ProjectError, repoNameFromUrl, type SharedEngine } from './project-types.ts';
import { normalizeRemoteUrl } from './repos.ts';

const LIMIT = 512 * 1024;
const PART = 32 * 1024;
const ENGINES = new Set<SharedEngine>(['claude', 'codex', 'gemini']);
export { ProjectError };

function cleanEngine(value: unknown): SharedEngine | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !ENGINES.has(value as SharedEngine)) throw new ProjectError('Неизвестный агент.');
  return value as SharedEngine;
}

export function repoName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,79}$/u.test(name)) throw new ProjectError('Укажите короткое название репозитория без пути и URL.');
  return name;
}

function cleanMessages(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 2000) throw new ProjectError('В чате должно быть от 1 до 2000 сообщений.');
  const messages = raw.map(({ role, text }) => {
    if (!['user', 'assistant'].includes(role) || typeof text !== 'string' || !text.trim()) throw new ProjectError('Проверьте текст сообщений.');
    return { role, text };
  });
  const result = JSON.stringify(messages);
  if (Buffer.byteLength(result) > LIMIT - 4096) throw new ProjectError('Текст чата превышает лимит 508 КБ.');
  return result;
}

// Explicit text snapshots only. No local paths, agent sessions, tool output or executable actions.
export class TeamProject {
  private db: DatabaseSync;
  private searchCache = new Map<string, ReturnType<typeof searchText>[]>();

  private warmup?: NodeJS.Immediate;

  private indexMessages(sessionId: string, messages: string) {
    const lines: { text: string }[] = JSON.parse(messages);
    const entries = lines.map(m => searchText(m.text));
    this.searchCache.set(sessionId, entries);
    return entries;
  }

  // Only public snapshots are searchable here, including when a peer calls us directly.
  private search(body: any) {
    if (typeof body.q !== 'string' || body.q.trim().length < 2 || body.q.length > 256) throw new ProjectError('Укажите от 2 до 256 символов.');
    const find = searchPhrase(body.q, body.whole === true);
    const matches = [];
    const cursor = body.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !/^[0-9a-f-]{36}:\d{1,4}$/.test(cursor))) throw new ProjectError('Неверная страница поиска.');
    const [resume, line] = cursor?.split(':') ?? [];
    const chats = this.db.prepare('SELECT id FROM chats ORDER BY updated DESC, id').all();
    const start = resume ? chats.findIndex(c => c.id === resume) : 0;
    if (start < 0) throw new ProjectError('Чат удалён. Повторите поиск.');
    const read = this.db.prepare('SELECT messages FROM chats WHERE id = ?');
    for (let i = start; i < chats.length; i++) {
      const sessionId = String(chats[i].id);
      const entries = this.searchCache.get(sessionId) ?? this.indexMessages(sessionId, String(read.get(sessionId)!.messages));
      const last = entries.length - 1;
      for (let n = sessionId === resume ? Math.min(last, Number(line)) : last; n >= 0; n--) {
        const hit = find(entries[n]);
        if (!hit) continue;
        if (matches.length === 60) return { matches, nextCursor: sessionId + ':' + n, truncated: true };
        matches.push({ sessionId, messageId: String(n), ...hit });
      }
    }
    return { matches, truncated: false };
  }

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS removed(id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS repos(id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chats(
        id TEXT PRIMARY KEY, title TEXT NOT NULL, author INTEGER NOT NULL,
        updated INTEGER NOT NULL, count INTEGER NOT NULL, messages TEXT NOT NULL
      ) STRICT`);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name = 'archived'").get()) {
      this.db.exec('ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name = 'repo'").get()) {
      this.db.exec('ALTER TABLE chats ADD COLUMN repo TEXT');
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name = 'engine'").get()) {
      this.db.exec('ALTER TABLE chats ADD COLUMN engine TEXT');
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'remote_url'").get()) {
      this.db.exec('ALTER TABLE repos ADD COLUMN remote_url TEXT');
    }
    // Rebuild one snapshot per tick, leaving the event loop free for live chats.
    const pending = this.db.prepare('SELECT id FROM chats ORDER BY updated').all();
    const read = this.db.prepare('SELECT messages FROM chats WHERE id = ?');
    const warm = () => {
      const row = pending.pop();
      if (!row) return;
      const id = String(row.id);
      if (!this.searchCache.has(id)) {
        const chat = read.get(id);
        if (chat) this.indexMessages(id, String(chat.messages));
      }
      this.warmup = setImmediate(warm).unref();
    };
    this.warmup = setImmediate(warm).unref();
  }

  run(sender: number, owner: number, body: any) {
    if (body.action === 'search') {
      const { matches, truncated, nextCursor } = this.search(body);
      return { matches, truncated, nextCursor };
    }
    if (body.action === 'list') {
      return {
        repos: this.db.prepare('SELECT id, name, remote_url AS remoteUrl FROM repos ORDER BY name').all(),
        chats: this.db.prepare('SELECT id, title, author, updated, count, repo, engine, archived FROM chats ORDER BY updated DESC').all(),
      };
    }
    if (body.action === 'addRepo') {
      const remoteUrl = normalizeRemoteUrl(body.remoteUrl);
      const rawName = typeof body.name === 'string' && body.name.trim() ? body.name : (remoteUrl ? repoNameFromUrl(remoteUrl) : '');
      const name = repoName(rawName);
      const byName = this.db.prepare('SELECT id, name, remote_url AS remoteUrl FROM repos WHERE name = ?').get(name) as
        { id: string; name: string; remoteUrl: string | null } | undefined;
      const byUrl = !byName && remoteUrl
        ? this.db.prepare('SELECT id, name, remote_url AS remoteUrl FROM repos WHERE lower(remote_url) = lower(?)').get(remoteUrl) as
          { id: string; name: string; remoteUrl: string | null } | undefined
        : undefined;
      const found = byName ?? byUrl;
      if (found) {
        if (!found.remoteUrl && remoteUrl) {
          this.db.prepare('UPDATE repos SET remote_url = ? WHERE id = ?').run(remoteUrl, found.id);
          return { repo: { ...found, remoteUrl }, updated: true };
        }
        return { repo: found };
      }
      if (Number(this.db.prepare('SELECT count(*) AS n FROM repos').get()!.n) >= 100) throw new ProjectError('В команде уже 100 репозиториев.');
      const repo = { id: randomUUID(), name, remoteUrl };
      this.db.prepare('INSERT INTO repos(id, name, remote_url) VALUES (?, ?, ?)').run(repo.id, name, remoteUrl);
      return { repo, updated: true };
    }
    if (body.action === 'setRepoUrl') {
      const id = typeof body.id === 'string' ? body.id : '';
      const existing = id
        ? this.db.prepare('SELECT id, name, remote_url AS remoteUrl FROM repos WHERE id = ?').get(id) as
          { id: string; name: string; remoteUrl: string | null } | undefined
        : undefined;
      if (!existing) throw new ProjectError('Репозиторий не найден в команде.');
      const remoteUrl = normalizeRemoteUrl(body.remoteUrl);
      if (!remoteUrl) throw new ProjectError('Укажите корректную ссылку на Git-репозиторий.');
      if (existing.remoteUrl && existing.remoteUrl.toLowerCase() !== remoteUrl.toLowerCase() && sender !== owner) {
        throw new ProjectError('Изменять уже заданную ссылку репозитория может только создатель команды.');
      }
      const conflict = this.db.prepare('SELECT id FROM repos WHERE lower(remote_url) = lower(?) AND id != ?').get(remoteUrl, id);
      if (conflict) throw new ProjectError('Эта ссылка уже привязана к другому репозиторию команды.');
      if (existing.remoteUrl !== remoteUrl) {
        this.db.prepare('UPDATE repos SET remote_url = ? WHERE id = ?').run(remoteUrl, id);
        return { repo: { ...existing, remoteUrl }, updated: true };
      }
      return { repo: existing };
    }
    const id = typeof body.id === 'string' ? body.id : '';
    const existing = id && this.db.prepare('SELECT * FROM chats WHERE id = ?').get(id);
    const syncing = body.action === 'sync';
    if (syncing && !/^[0-9a-f-]{36}$/.test(id)) throw new ProjectError('Неверный ID чата.');
    if (syncing && this.db.prepare('SELECT 1 FROM removed WHERE id = ?').get(id)) return { deleted: true };
    if (!syncing && id && !existing) throw new ProjectError('Чат удалён.');
    if (body.action === 'read' && existing) {
      return { chat: { ...existing, messages: JSON.parse(String(existing.messages)) } };
    }
    if ((body.action === 'archive' || body.action === 'unarchive') && existing && (owner === sender || existing.author === sender)) {
      const archived = body.action === 'archive';
      this.db.prepare('UPDATE chats SET archived = ? WHERE id = ?').run(Number(archived), id);
      return { archived };
    }
    if (body.action === 'delete' && existing && (owner === sender || existing.author === sender)) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT OR IGNORE INTO removed VALUES (?)').run(id);
        this.db.prepare('DELETE FROM chats WHERE id = ?').run(id);
        this.db.exec('COMMIT');
      } catch (e) { this.db.exec('ROLLBACK'); throw e; }
      this.searchCache.delete(id);
      return { deleted: true };
    }
    if (!syncing || (existing && existing.author !== sender)) throw new ProjectError('Нет доступа к изменению чата.');
    const repo = existing ? existing.repo : body.repo ?? null;
    if (repo !== null && (typeof repo !== 'string' || !this.db.prepare('SELECT 1 FROM repos WHERE id = ?').get(repo))) {
      throw new ProjectError('Репозиторий не найден в команде.');
    }
    const incomingEngine = cleanEngine(body.engine);
    const engine = (existing?.engine as SharedEngine | null) ?? incomingEngine;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 180) throw new ProjectError('Введите название до 180 символов.');
    if (!existing && Number(this.db.prepare('SELECT count(*) AS n FROM chats').get()!.n) >= 300) {
      throw new ProjectError('В проекте уже 300 чатов. Удалите ненужные.');
    }
    const messages = cleanMessages(body.messages);
    if (existing && existing.title === title && existing.messages === messages) {
      if (existing.engine !== engine) {
        this.db.prepare('UPDATE chats SET engine = ? WHERE id = ?').run(engine, id);
      }
      return { id };
    }

    this.searchCache.delete(id);
    this.db.prepare('INSERT OR REPLACE INTO chats(id, title, author, updated, count, messages, repo, engine, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, title, sender, Math.max(Date.now(), existing ? Number(existing.updated) + 1 : 0), body.messages.length, messages, repo, engine, existing?.archived ?? 0);
    return { id };
  }

  repoName(id: string): string | undefined {
    const row = this.db.prepare('SELECT name FROM repos WHERE id = ?').get(id) as { name?: string } | undefined;
    return typeof row?.name === 'string' && row.name ? row.name : undefined;
  }

  close() { clearImmediate(this.warmup); this.searchCache.clear(); this.db.close(); }
}

function send(ws: WebSocket, id: string, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > LIMIT) throw new ProjectError('Слишком много текста. Выберите меньше сообщений.');
  if (ws.readyState !== 1 || ws.bufferedAmount > 2 * LIMIT) throw new ProjectError('Сервер занят или недоступен.');
  for (let offset = 0; offset < bytes.length; offset += PART) {
    control(ws, { op: 'project', id, data: bytes.subarray(offset, offset + PART).toString('base64'), last: offset + PART >= bytes.length });
  }
}

// Parts of one message are sent synchronously in order. Never buffer more than one bounded message per peer.
export class ProjectChannel {
  private waiting = new Map<string, (result: any) => void>();
  private partial = new WeakMap<WebSocket, { id: string; chunks: Buffer[] }>();

  request(ws: WebSocket, body: unknown) {
    if (this.waiting.size >= 8) throw new ProjectError('Дождитесь загрузки чатов.');
    const id = randomUUID();
    send(ws, id, body);
    return new Promise<any>((resolve, reject) => {
      const stop = () => done({ error: 'Нет связи с сервером проекта. Обновите список чатов.' });
      const timer = setTimeout(stop, 12_000);
      const done = (result: any) => {
        clearTimeout(timer);
        ws.off('close', stop);
        this.waiting.delete(id);
        if (result?.error) reject(new ProjectError(String(result.error).slice(0, 200)));
        else resolve(result);
      };
      this.waiting.set(id, done);
      ws.once('close', stop);
    });
  }

  receive(ws: WebSocket, part: any, handler?: (body: any) => unknown) {
    const { id, data, last } = part;
    if (typeof id !== 'string' || id.length !== 36 || typeof data !== 'string' || data.length > 44000) throw Error();
    if (!handler && !this.waiting.has(id)) return;
    const partial = this.partial.get(ws);
    const chunks = partial?.id === id ? partial.chunks : [];
    const bytes = Buffer.from(data, 'base64');
    if (chunks.length >= LIMIT / PART || bytes.length > PART || (!last && bytes.length !== PART)) throw Error();
    chunks.push(bytes);
    if (!last) return this.partial.set(ws, { id, chunks });
    this.partial.delete(ws);
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!handler) return this.waiting.get(id)?.(value);
    try { send(ws, id, handler(value)); }
    catch (e) { send(ws, id, { error: e instanceof ProjectError ? e.message : 'Не удалось изменить проект.' }); }
  }
}
