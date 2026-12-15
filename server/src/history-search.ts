import { constants, openSync, fstatSync, readSync, closeSync, lstatSync, type Stats } from 'node:fs';
import { clean, searchPhrase, searchText } from './search-text.ts';
import { createHash, randomUUID } from 'node:crypto';
import { CAPACITY_CONTINUE } from './codex/capacity.ts';
import type { Engine } from './engine.ts';
import { splitChatFiles } from './chat-attachments.ts';
import { claudeSearchText, type HistoryIndex } from './transcripts.ts';

const CHUNK = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_MATCHES = 100;
const CLAUDE_ROW = /"type"\s*:\s*"(user|assistant|attachment)"/;
const CODEX_ROW = /"type"\s*:\s*"(message|item_completed|user_message|agent_message)"/;

export interface HistorySource {
  sessionId: string;
  engine: Engine;
  file: string;
  title?: string;
}

interface Match extends Omit<HistorySource, 'file'> {
  snippet: string;
  highlight: number;
  offset: number;
  messageId?: string;
}

interface Message { text: string; id?: string; role?: string; format?: string }
export interface SearchPosition { index: number; end?: number }
interface SearchPage { sources: HistorySource[]; position: SearchPosition; incomplete: boolean }

/** Cursor tokens refer only to server-discovered sources and belong to the requesting web session. */
export class HistorySearchCursors {
  private entries = new Map<string, { owner: string; query: string; page?: SearchPage; until: number }>();

  get(token: string, owner: string, query: string) {
    const cursor = this.entries.get(token);
    if (cursor && cursor.until > Date.now() && cursor.owner === owner && cursor.query === query) return cursor;
  }

  add(owner: string, query: string, page?: SearchPage) {
    const now = Date.now();
    for (const [key, cursor] of this.entries) if (cursor.until <= now) this.entries.delete(key);
    if (this.entries.size >= 24) this.entries.delete(this.entries.keys().next().value!);
    const token = randomUUID();
    this.entries.set(token, { owner, query, page, until: now + 5 * 60_000 });
    return token;
  }
}

function textParts(content: unknown, types: string[], kinds?: unknown[]): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((part, i) => types.includes(part?.type) && typeof part.text === 'string' && (!kinds || String(kinds[i]).startsWith('user.')))
    .map((part) => part.text)
    .join('\n');
}

function codexMessage(row: any): Message | undefined {
  const p = row?.payload;
  if (row?.type === 'event_msg' && p?.type === 'item_completed') {
    const it = p.item;
    if (it?.type === 'UserMessage' || it?.type === 'userMessage') {
      const text = textParts(it.content, ['text']);
      if (text !== CAPACITY_CONTINUE) return { text, id: it.client_id ?? it.clientId ?? it.id };
    }
    if (it?.type === 'AgentMessage' || it?.type === 'agentMessage') {
      const text = typeof it.text === 'string' ? it.text : textParts(it.content, ['Text', 'text']);
      return { text, id: it.id };
    }
  }
  // Older rollouts did not persist item_completed for every message.
  if (row?.type === 'event_msg' && (p?.type === 'user_message' || p?.type === 'agent_message') && typeof p.message === 'string' && p.message !== CAPACITY_CONTINUE) {
    return { text: p.message };
  }
  if (row?.type !== 'response_item' || p?.type !== 'message') return;
  if (p.role === 'assistant') return { text: textParts(p.content, ['output_text']), id: p.id };
  if (p.role === 'user') {
    const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
    const text = textParts(p.content, ['input_text'], Array.isArray(kinds) ? kinds : undefined);
    if (text !== CAPACITY_CONTINUE) return { text };
  }
}

function parseMessage(line: Buffer, engine: Engine): Message | undefined {
  const raw = line.toString('utf8');
  if (!(engine === 'codex' ? CODEX_ROW : CLAUDE_ROW).test(raw)) return;
  let row: any;
  try { row = JSON.parse(raw); } catch { return; }
  const message = engine === 'codex' ? codexMessage(row) : { text: claudeSearchText(row), id: row?.uuid };
  if (!message?.text) return;
  if (engine !== 'codex') return message;
  const p = row.payload;
  const user = p.role === 'user' || p.type === 'user_message' || p.item?.type === 'UserMessage' || p.item?.type === 'userMessage';
  if (user) message.text = splitChatFiles(message.text).text;
  return { ...message, role: user ? 'user' : 'assistant', format: p.type };
}

type Entry = ReturnType<typeof searchText> & Message & { offset: number };

// Older Codex logs lack item IDs. Resolve a text fingerprint and occurrence
// against the app-server's visible history, without putting message text in URLs.
function fingerprint(text: string) {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

export async function legacyEntry(idx: HistoryIndex, key: string) {
  const match = /^legacy:(user|assistant):([a-f0-9]{24}):(\d+)$/.exec(key);
  if (!match) return null;
  let remaining = Number(match[3]);
  for (let start = 0; start < idx.total; start += 100) {
    const { items } = await idx.window({ after: start, limit: 100 });
    for (const item of items) {
      if (item.kind !== match[1]) continue;
      const text = item.text ?? item.blocks?.filter(b => b.type === 'text').map(b => b.text).join(' ') ?? '';
      if (fingerprint(clean(text)) === match[2] && remaining-- === 0) return item;
    }
  }
  return null;
}
interface Transcript {
  stat: Stats;
  end: number;
  entries: Entry[];
  skipped: boolean;
  bytes: number;
}

// Only the worker owns these strings. Keep the original file offset as a stable
// paging boundary even when another turn arrives between requests.
const cache = new Map<string, Transcript>();
let bytes = 0;
const buffer = Buffer.allocUnsafe(CHUNK);

function transcript(source: HistorySource, signal: Pick<AbortSignal, 'aborted'>) {
  const key = source.engine + ':' + source.file;
  const previous = cache.get(key);
  if (previous) {
    const st = lstatSync(source.file);
    if (st.isFile() && st.ino === previous.stat.ino && st.ctimeMs === previous.stat.ctimeMs && st.size === previous.stat.size) {
      cache.delete(key);
      cache.set(key, previous);
      return previous;
    }
  }
  const fd = openSync(source.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return;
    if (previous) {
      bytes -= previous.bytes;
      cache.delete(key);
    }
    const result: Transcript = { stat, end: 0, entries: [], skipped: false, bytes: 256 };
    let parts: Buffer[] = [];
    let pos = 0;
    while (pos < stat.size) {
      if (signal.aborted) return;
      const n = readSync(fd, buffer, 0, Math.min(CHUNK, stat.size - pos), pos);
      if (!n) return;
      const chunk = buffer.subarray(0, n);
      let start = 0;
      while (start < n) {
        const nl = chunk.indexOf(10, start);
        if (nl < 0) {
          if (pos + n - result.end <= MAX_LINE_BYTES) parts.push(Buffer.from(chunk.subarray(start)));
          break;
        }
        const offset = result.end;
        result.end = pos + nl + 1;
        if (pos + nl - offset > MAX_LINE_BYTES) result.skipped = true;
        else {
          const last = chunk.subarray(start, nl);
          const line = parts.length ? Buffer.concat([...parts, last]) : last;
          const message = parseMessage(line, source.engine);
          if (message) {
            const value = searchText(message.text);
            const id = typeof message.id === 'string' && message.id.length <= 256 ? message.id : undefined;
            // Codex persists the same item as response_item, event_msg and item_completed.
            const prior = result.entries.at(-1);
            const { format, role } = message;
            if (role && prior?.role === role && prior.text === value.text && format !== prior.format) {
              if (format === 'item_completed' || (!prior.id && id)) Object.assign(prior, { id, format });
            } else if (value.text) {
              result.entries.push({ ...value, id, offset, role, format });
              result.bytes += value.text.length * 4 + 192;
            }
          }
        }
        start = nl + 1;
        parts = [];
      }
      pos += n;
    }
    if (source.engine === 'codex' && result.entries.some(e => !e.id)) {
      const occurrences = new Map<string, number>();
      for (const entry of result.entries) {
        const key = 'legacy:' + entry.role + ':' + fingerprint(entry.text);
        const occurrence = occurrences.get(key) ?? 0;
        if (!entry.id) entry.id = key + ':' + occurrence;
        occurrences.set(key, occurrence + 1);
      }
    }
    if (result.bytes <= MAX_CACHE_BYTES) {
      while (bytes + result.bytes > MAX_CACHE_BYTES) {
        const oldest = cache.keys().next().value!;
        bytes -= cache.get(oldest)!.bytes;
        cache.delete(oldest);
      }
      cache.set(key, result);
      bytes += result.bytes;
    }
    return result;
  } finally { closeSync(fd); }
}

export function searchHistory(sources: HistorySource[], query: string | null, signal: Pick<AbortSignal, 'aborted'>,
  position: SearchPosition = { index: 0 }, whole = false): {
  matches: Match[];
  truncated: boolean;
  next?: SearchPosition;
  skipped?: true;
} {
  const matches: Match[] = [];
  if (query !== null && (clean(query).length < 2 || query.length > 256)) return { matches, truncated: false };
  const find = query === null ? null : searchPhrase(query, whole);
  let skipped = false;
  for (let index = position.index; index < sources.length; index++) {
    const source = sources[index];
    const end = index === position.index ? position.end : undefined;
    if (signal.aborted) return { matches, truncated: true, next: { index, end } };
    try {
      const file = transcript(source, signal);
      if (!file) { skipped = true; continue; }
      if (!find) continue;
      skipped ||= file.skipped;
      for (let i = file.entries.length - 1; i >= 0; i--) {
        const entry = file.entries[i];
        if (end !== undefined && entry.offset >= end) continue;
        const hit = find(entry);
        if (!hit) continue;
        if (matches.length === MAX_MATCHES) {
          return { matches, truncated: true, next: { index, end: entry.offset + 1 }, ...(skipped ? { skipped: true } : {}) };
        }
        const { sessionId, engine, title } = source;
        matches.push({ sessionId, engine, title, offset: entry.offset, messageId: entry.id, ...hit });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') skipped = true;
    }
  }
  return { matches, truncated: skipped || signal.aborted };
}

export async function untilSearchAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let stop: () => void;
  const interrupted = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([promise, interrupted]); }
  finally { signal.removeEventListener('abort', stop!); }
}
