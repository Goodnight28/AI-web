import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { CAPACITY_CONTINUE } from './codex/capacity.ts';
import type { Engine } from './engine.ts';
import { claudeSearchText } from './transcripts.ts';

const CHUNK = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_BYTES = 128 * 1024 * 1024;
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
  messageId?: string;
}

interface Message { text: string; id?: string }
interface Budget { bytes: number; truncated: boolean; signal: AbortSignal }
interface SearchPosition { index: number; end?: number }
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

function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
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

function findMatch(line: Buffer, engine: Engine, query: string): Pick<Match, 'snippet' | 'messageId'> | undefined {
  const raw = line.toString('utf8');
  if (!(engine === 'claude' ? CLAUDE_ROW : CODEX_ROW).test(raw)) return;
  let row: any;
  try { row = JSON.parse(raw); } catch { return; }
  const message = engine === 'codex' ? codexMessage(row) : { text: claudeSearchText(row), id: row?.uuid };
  if (!message?.text) return;
  const text = clean(message.text);
  const index = text.toLowerCase().indexOf(query);
  if (index === -1) return;
  const start = Math.max(0, index - 50);
  const end = Math.min(text.length, Math.max(start + 180, index + query.length + 30));
  return {
    snippet: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : ''),
    ...(typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 256 ? { messageId: message.id } : {}),
  };
}

/** Read complete lines newest first and stop as soon as we find a match. */
async function searchFile(source: HistorySource, query: string, budget: Budget, end?: number): Promise<{
  match?: Pick<Match, 'snippet' | 'messageId'>;
  resumeAt?: number;
} | undefined> {
  const file = await open(source.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile()) return;
    const start = Math.min(end ?? st.size, st.size);
    let position = start;
    let boundary = start;
    let hasEnd = false;
    let parts: Buffer[] = [];
    let lineBytes = 0;
    const consume = (prefix: Buffer) => {
      const bytes = prefix.length + lineBytes;
      const line = bytes > MAX_LINE_BYTES ? null : parts.length ? Buffer.concat([prefix, ...parts.reverse()], bytes) : prefix;
      parts = [];
      lineBytes = 0;
      if (line === null) { budget.truncated = true; return; }
      return findMatch(line, source.engine, query);
    };
    while (position > 0) {
      if (budget.signal.aborted || budget.bytes === 0) {
        // Resume at the last newline. For an oversized record we already know
        // we cannot parse, advance into it and skip its remaining suffix next time.
        const oversized = lineBytes > MAX_LINE_BYTES;
        if (oversized) budget.truncated = true;
        return { resumeAt: oversized || (!hasEnd && start - position > MAX_LINE_BYTES) ? position : boundary };
      }
      const length = Math.min(CHUNK, position, budget.bytes);
      const chunk = Buffer.allocUnsafe(length);
      position -= length;
      const { bytesRead } = await file.read(chunk, 0, length, position);
      budget.bytes -= bytesRead;
      if (bytesRead !== length) { budget.truncated = true; return; }
      let right = length;
      while (right > 0) {
        const newline = chunk.lastIndexOf(10, right - 1);
        if (newline < 0) break;
        if (hasEnd) {
          const match = consume(chunk.subarray(newline + 1, right));
          if (match) return { match };
        }
        hasEnd = true;
        boundary = position + newline + 1;
        right = newline;
      }
      if (hasEnd && right > 0) {
        lineBytes += right;
        if (lineBytes <= MAX_LINE_BYTES) parts.push(chunk.subarray(0, right));
        else parts = [];
      }
    }
    if (hasEnd && lineBytes) return { match: consume(Buffer.alloc(0)) };
  } finally {
    await file.close();
  }
}

export async function searchHistory(sources: HistorySource[], query: string, signal: AbortSignal, position: SearchPosition = { index: 0 }): Promise<{
  matches: Match[];
  truncated: boolean;
  next?: SearchPosition;
  skipped?: true;
}> {
  const phrase = clean(query).toLowerCase();
  const matches: Match[] = [];
  if (phrase.length < 2 || phrase.length > 256) return { matches, truncated: false };
  const budget: Budget = { bytes: MAX_SCAN_BYTES, truncated: false, signal };
  for (let index = position.index; index < sources.length; index++) {
    const source = sources[index];
    const end = index === position.index ? position.end : undefined;
    if (signal.aborted || budget.bytes === 0 || matches.length === MAX_MATCHES) {
      return { matches, truncated: true, next: { index, end }, ...(budget.truncated ? { skipped: true } : {}) };
    }
    try {
      const result = await searchFile(source, phrase, budget, end);
      if (result?.resumeAt !== undefined) {
        return { matches, truncated: true, next: { index, end: result.resumeAt }, ...(budget.truncated ? { skipped: true } : {}) };
      }
      if (result?.match) {
        const { sessionId, engine, title } = source;
        matches.push({ sessionId, engine, title, ...result.match });
      }
    } catch (error) {
      // A session may be moved or archived while a search is in flight.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') budget.truncated = true;
    }
  }
  return { matches, truncated: budget.truncated || signal.aborted };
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
