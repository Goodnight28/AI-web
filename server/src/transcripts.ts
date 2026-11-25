import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_DIR, INDEX_CACHE_FILE, PROJECTS_DIR, readJson, writeJson } from './config.ts';
import { estimateCost } from './pricing.ts';
import type { Engine } from './engine.ts';
import { splitChatFiles, type ChatFile } from './chat-attachments.ts';

// =====================================================================
// Line reading. Works in bytes so offsets can be used for random access
// later; an unterminated last line (still being written) is left alone.
// =====================================================================

export async function forEachLine(
  file: string,
  start: number,
  cb: (line: string, off: number, len: number) => void,
): Promise<{ end: number; size: number }> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (start > size) return { end: 0, size };
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = start;
    let lineStart = start;
    let carry: Buffer[] = [];
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
      if (!bytesRead) break;
      const chunk = buf.subarray(0, bytesRead);
      let i = 0;
      while (i < bytesRead) {
        const nl = chunk.indexOf(10, i);
        if (nl === -1) {
          carry.push(Buffer.from(chunk.subarray(i)));
          break;
        }
        let line = chunk.subarray(i, nl);
        if (carry.length) {
          carry.push(line);
          line = Buffer.concat(carry);
          carry = [];
        }
        if (line.length) cb(line.toString('utf8'), lineStart, line.length);
        lineStart += line.length + 1;
        i = nl + 1;
      }
      pos += bytesRead;
    }
    return { end: lineStart, size };
  } finally {
    await fh.close();
  }
}

async function readRanges(file: string, ranges: { off: number; len: number }[]): Promise<any[]> {
  if (!ranges.length) return [];
  const fh = await fs.promises.open(file, 'r');
  try {
    const out: any[] = [];
    for (const r of ranges) {
      const buf = Buffer.allocUnsafe(r.len);
      await fh.read(buf, 0, r.len, r.off);
      try {
        out.push(JSON.parse(buf.toString('utf8')));
      } catch {
        out.push(null);
      }
    }
    return out;
  } finally {
    await fh.close();
  }
}

// =====================================================================
// Text helpers shared by the summary scanner and the message view
// =====================================================================

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

const tag = (text: string, name: string) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
  return m ? m[1] : undefined;
};

const HIDDEN_USER_PREFIX = /^\s*<(local-command-caveat|system-reminder)/;
/** Claude Code's note that a background task finished: written under the user's role, though no one typed it. */
const TASK_NOTIFICATION = /^\s*<task-notification>/;

/** What a human typed, in a short one-line form (for titles/previews). */
function promptPreview(e: any): string | null {
  if (e.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary) return null;
  const c = e.message?.content;
  if (Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')) return null;
  const { text, files } = splitChatFiles(contentText(c));
  if (files && !text.trim()) return files.map((file) => file.name).join(', ');
  if (!text) return Array.isArray(c) && c.some((b: any) => b?.type === 'image') ? '[изображение]' : null;
  const cmd = tag(text, 'command-name');
  if (cmd) return `${cmd.startsWith('/') ? cmd : '/' + cmd} ${tag(text, 'command-args') || ''}`.trim();
  const bash = tag(text, 'bash-input');
  if (bash) return `! ${bash}`;
  if (HIDDEN_USER_PREFIX.test(text) || TASK_NOTIFICATION.test(text) || /^\s*<(local-command-std|bash-std)/.test(text)) return null;
  return text;
}

/** Search only human prompts and visible answer text, not tool payloads or injected context. */
export function claudeSearchText(e: any): string {
  if (!e || e.isSidechain) return '';
  if (e.type === 'user') {
    const text = promptPreview(e);
    return text === '[изображение]' ? '' : text ?? '';
  }
  if (e.type === 'assistant' && !e.isMeta && e.message?.model !== '<synthetic>') return contentText(e.message?.content);
  if (e.type === 'attachment' && e.attachment?.type === 'queued_command') {
    const { text, files } = splitChatFiles(contentText(e.attachment.prompt));
    return TASK_NOTIFICATION.test(text) ? '' : [text, ...files?.map((file) => file.name) ?? []].filter(Boolean).join('\n');
  }
  return '';
}

export function oneLine(s: string, max = 200): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// =====================================================================
// Session summaries (sidebar + usage). Persisted, incrementally updated.
// =====================================================================

export interface UsageBucket {
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const emptyBucket = (): UsageBucket => ({ cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function addBucket(into: UsageBucket, b: UsageBucket, sign = 1) {
  into.cost += sign * b.cost;
  into.input += sign * b.input;
  into.output += sign * b.output;
  into.cacheRead += sign * b.cacheRead;
  into.cacheWrite += sign * b.cacheWrite;
}

interface ScanState {
  v: number;
  file: string;
  id: string;
  projectDir: string;
  size: number;
  mtimeMs: number;
  offset: number;
  cwd?: string;
  gitBranch?: string;
  aiTitle?: string;
  customTitle?: string;
  summaryTitle?: string;
  firstPrompt?: string;
  lastPrompt?: string;
  createdAt?: number;
  prompts: number;
  lastModel?: string;
  contextTokens?: number;
  /** contextTokens is an estimate made at a compaction, not a measured API call */
  contextEstimate?: boolean;
  /** context of the session's first API call: roughly the system prompt + tools */
  baseTokens?: number;
  lastTs?: number;
  /** cost-state snapshots are cumulative; we keep the last one to compute deltas */
  lastCost?: { startTime: number; models: Record<string, UsageBucket> };
  /** hour key (UTC, "2026-10-17T14") -> model -> usage; derived from cost-state deltas */
  usage: Record<string, Record<string, UsageBucket>>;
  /**
   * Usage of the assistant messages after the last cost-state, priced from the API price list:
   * Claude Code writes cost-state only when the process exits, and that snapshot replaces this.
   */
  pending: Record<string, Record<string, UsageBucket>>;
  lastMsg?: { id: string; hour: string; model: string; u: UsageBucket };
}

const SCAN_VERSION = 5;

export interface SessionSummary {
  id: string;
  /** Отсутствует у Claude-чатов — читать как `engine ?? 'claude'` */
  engine?: Engine;
  cwd: string | null;
  projectDir: string;
  title: string;
  titleSource: 'custom' | 'ai' | 'summary' | 'prompt' | 'none';
  firstPrompt?: string;
  lastPrompt?: string;
  createdAt: number;
  updatedAt: number;
  prompts: number;
  cost: number;
  tokens: UsageBucket;
  lastModel?: string;
  contextTokens?: number;
  /** Codex: окно контекста модели (`modelContextWindow`), токенов */
  contextWindow?: number;
  contextEstimate?: boolean;
  baseTokens?: number;
  size: number;
}

function hourKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 13);
}

function usageFromAssistant(model: string, u: any): UsageBucket {
  return {
    cost: estimateCost(model, u),
    input: u?.input_tokens || 0,
    output: u?.output_tokens || 0,
    cacheRead: u?.cache_read_input_tokens || 0,
    cacheWrite: u?.cache_creation_input_tokens || 0,
  };
}

function scanLine(st: ScanState, e: any) {
  const ts = e.timestamp ? Date.parse(e.timestamp) : NaN;
  if (!Number.isNaN(ts)) {
    st.lastTs = ts;
    if (!st.createdAt) st.createdAt = ts;
  }
  switch (e.type) {
    case 'user': {
      if (e.cwd && !st.cwd) st.cwd = e.cwd;
      if (e.gitBranch) st.gitBranch = e.gitBranch;
      const p = promptPreview(e);
      if (p) {
        st.prompts++;
        const line = oneLine(p);
        if (!st.firstPrompt) st.firstPrompt = line;
        st.lastPrompt = line;
      }
      break;
    }
    case 'attachment':
      if (e.attachment?.type === 'queued_command' && typeof e.attachment.prompt === 'string' && !TASK_NOTIFICATION.test(e.attachment.prompt)) {
        st.prompts++;
        st.lastPrompt = oneLine(e.attachment.prompt);
      }
      break;
    case 'assistant': {
      if (e.isSidechain) break;
      const m = e.message;
      if (!m || m.model === '<synthetic>') break;
      st.lastModel = m.model;
      const u = m.usage;
      if (u) {
        st.contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        st.contextEstimate = false;
        st.baseTokens ??= st.contextTokens;
        // One API message is written as several lines (one per content block) that
        // repeat the usage; replace instead of adding when the id repeats.
        const bucket = usageFromAssistant(m.model, u);
        const hour = hourKey(st.lastTs || Date.now());
        if (st.lastMsg && st.lastMsg.id === m.id) {
          const prev = ((st.pending[st.lastMsg.hour] ||= {})[st.lastMsg.model] ||= emptyBucket());
          addBucket(prev, st.lastMsg.u, -1);
        }
        addBucket(((st.pending[hour] ||= {})[m.model] ||= emptyBucket()), bucket);
        st.lastMsg = { id: m.id, hour, model: m.model, u: bucket };
      }
      break;
    }
    case 'system':
      // After a compaction the last API call no longer describes the context. postTokens
      // counts only the messages, so add the system prompt + tools part (estimated).
      if (e.subtype === 'compact_boundary' && !e.isSidechain && typeof e.compactMetadata?.postTokens === 'number') {
        st.contextTokens = (st.baseTokens || 0) + e.compactMetadata.postTokens;
        st.contextEstimate = true;
      }
      break;
    case 'ai-title':
      if (e.aiTitle) st.aiTitle = e.aiTitle;
      break;
    case 'custom-title':
      if (e.customTitle) st.customTitle = e.customTitle;
      break;
    case 'summary':
      if (e.summary) st.summaryTitle = e.summary;
      break;
    case 'cost-state': {
      // The snapshot covers everything before it, estimates included.
      st.pending = {};
      st.lastMsg = undefined;
      const models: Record<string, UsageBucket> = {};
      for (const [model, mu] of Object.entries<any>(e.modelUsage || {})) {
        models[model] = {
          cost: mu.costUSD || 0,
          input: mu.inputTokens || 0,
          output: mu.outputTokens || 0,
          cacheRead: mu.cacheReadInputTokens || 0,
          cacheWrite: mu.cacheCreationInputTokens || 0,
        };
      }
      // Snapshots are cumulative per process. A resumed session either restores the
      // totals (numbers keep growing) or starts from zero; handle both.
      const prev = st.lastCost?.models || {};
      const hour = hourKey(st.lastTs || Date.now());
      for (const [model, cur] of Object.entries(models)) {
        const p = prev[model];
        const restarted = !p || cur.cost < p.cost - 1e-9 || cur.output < p.output;
        const delta = emptyBucket();
        addBucket(delta, cur);
        if (!restarted) addBucket(delta, p, -1);
        if (delta.cost > 0 || delta.output > 0 || delta.input > 0) {
          addBucket(((st.usage[hour] ||= {})[model] ||= emptyBucket()), delta);
        }
      }
      st.lastCost = { startTime: e.startTime || 0, models: { ...prev, ...models } };
      break;
    }
  }
}

function summarize(st: ScanState): SessionSummary {
  const tokens = emptyBucket();
  for (const src of [st.usage, st.pending]) for (const byModel of Object.values(src)) for (const b of Object.values(byModel)) addBucket(tokens, b);
  const [title, titleSource] = st.customTitle
    ? [st.customTitle, 'custom' as const]
    : st.aiTitle
      ? [st.aiTitle, 'ai' as const]
      : st.summaryTitle
        ? [st.summaryTitle, 'summary' as const]
        : st.firstPrompt
          ? [oneLine(st.firstPrompt, 90), 'prompt' as const]
          : ['Без названия', 'none' as const];
  return {
    id: st.id,
    cwd: st.cwd || null,
    projectDir: st.projectDir,
    title,
    titleSource,
    firstPrompt: st.firstPrompt,
    lastPrompt: st.lastPrompt,
    createdAt: st.createdAt || st.mtimeMs,
    updatedAt: st.mtimeMs,
    prompts: st.prompts,
    cost: tokens.cost,
    tokens,
    lastModel: st.lastModel,
    contextTokens: st.contextTokens,
    contextEstimate: st.contextEstimate || undefined,
    baseTokens: st.baseTokens,
    size: st.size,
  };
}

const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;

export class SessionCatalog {
  private states = new Map<string, ScanState>(); // by file
  private byId = new Map<string, string>(); // id -> file
  private scanning: Promise<boolean> | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  ready: Promise<void>;

  constructor() {
    const cached = readJson<Record<string, ScanState>>(INDEX_CACHE_FILE, {});
    for (const [file, st] of Object.entries(cached)) {
      if (st.v === SCAN_VERSION) this.states.set(file, st);
    }
    for (const st of this.states.values()) this.byId.set(st.id, st.file);
    this.ready = this.refresh().then(() => undefined);
  }

  /** Re-stat all transcript files and parse new bytes. Returns true if anything changed. */
  refresh(): Promise<boolean> {
    if (this.scanning) return this.scanning;
    this.scanning = this.doRefresh().finally(() => (this.scanning = null));
    return this.scanning;
  }

  private async doRefresh(): Promise<boolean> {
    let changed = false;
    const seen = new Set<string>();
    let dirs: string[] = [];
    try {
      dirs = await fs.promises.readdir(PROJECTS_DIR);
    } catch {
      return false;
    }
    for (const dir of dirs) {
      const dirPath = path.join(PROJECTS_DIR, dir);
      let files: string[];
      try {
        files = (await fs.promises.readdir(dirPath)).filter((f) => UUID_FILE.test(f));
      } catch {
        continue;
      }
      for (const f of files) {
        const file = path.join(dirPath, f);
        seen.add(file);
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(file);
        } catch {
          continue;
        }
        let st = this.states.get(file);
        if (st && st.size === stat.size && st.mtimeMs === stat.mtimeMs) continue;
        if (!st || stat.size < st.offset) {
          st = {
            v: SCAN_VERSION,
            file,
            id: f.slice(0, -6),
            projectDir: dir,
            size: 0,
            mtimeMs: 0,
            offset: 0,
            prompts: 0,
            usage: {},
            pending: {},
          };
          this.states.set(file, st);
          this.byId.set(st.id, file);
        }
        const s = st;
        try {
          const { end } = await forEachLine(file, s.offset, (line) => {
            try {
              scanLine(s, JSON.parse(line));
            } catch {
              /* ignore malformed line */
            }
          });
          s.offset = end;
          s.size = stat.size;
          s.mtimeMs = stat.mtimeMs;
          changed = true;
        } catch (err) {
          console.error('scan failed', file, err);
        }
      }
    }
    for (const file of [...this.states.keys()]) {
      if (!seen.has(file)) {
        const st = this.states.get(file)!;
        this.states.delete(file);
        if (this.byId.get(st.id) === file) this.byId.delete(st.id);
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
    return changed;
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      writeJson(INDEX_CACHE_FILE, Object.fromEntries(this.states)).catch((err) => console.error('index cache save', err));
    }, 2000);
  }

  list(): SessionSummary[] {
    return [...this.states.values()].map(summarize).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): SessionSummary | undefined {
    const file = this.byId.get(id);
    const st = file ? this.states.get(file) : undefined;
    return st ? summarize(st) : undefined;
  }

  fileFor(id: string): string | undefined {
    return this.byId.get(id);
  }

  /** Locate a transcript that may have been created after the last scan. */
  async locate(id: string): Promise<string | undefined> {
    const known = this.byId.get(id);
    if (known) return known;
    if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
    try {
      for (const dir of await fs.promises.readdir(PROJECTS_DIR)) {
        const file = path.join(PROJECTS_DIR, dir, `${id}.jsonl`);
        if (fs.existsSync(file)) return file;
      }
    } catch {
      /* no projects dir yet */
    }
    return undefined;
  }

  /** Usage rows for the dashboard: one per (session, hour, model). */
  usageRows(): { id: string; cwd: string | null; hour: string; model: string; u: UsageBucket; estimated: boolean }[] {
    const rows = [];
    for (const st of this.states.values()) {
      for (const [src, estimated] of [[st.usage, false], [st.pending, true]] as const) {
        for (const [hour, byModel] of Object.entries(src)) {
          for (const [model, u] of Object.entries(byModel)) {
            rows.push({ id: st.id, cwd: st.cwd || null, hour, model, u, estimated });
          }
        }
      }
    }
    return rows;
  }
}

// =====================================================================
// Per-session message index: byte offsets of every entry, the active
// conversation chain, and paginated reads of normalized items.
// =====================================================================

type Kind = 'user' | 'assistant' | 'system' | 'compact' | 'queued' | 'tool_result' | 'hidden';

interface Ent {
  off: number;
  len: number;
  uuid: string;
  parent: string | null;
  kind: Kind;
  side: boolean;
}

const VISIBLE: ReadonlySet<Kind> = new Set(['user', 'assistant', 'system', 'compact', 'queued']);
const SYSTEM_VISIBLE = new Set(['compact_boundary', 'local_command', 'api_error', 'informational']);

function classify(e: any): { kind: Kind; toolResults?: string[] } {
  switch (e.type) {
    case 'user': {
      if (e.isCompactSummary) return { kind: 'compact' };
      const c = e.message?.content;
      if (Array.isArray(c)) {
        const ids = c.filter((b: any) => b?.type === 'tool_result').map((b: any) => b.tool_use_id);
        if (ids.length) return { kind: 'tool_result', toolResults: ids };
      }
      if (e.isMeta) return { kind: 'hidden' };
      const text = contentText(c);
      if (HIDDEN_USER_PREFIX.test(text)) return { kind: 'hidden' };
      return { kind: 'user' };
    }
    case 'assistant':
      return { kind: 'assistant' };
    case 'system':
      return {
        kind: SYSTEM_VISIBLE.has(e.subtype) || e.level === 'error' || e.level === 'warning' ? 'system' : 'hidden',
      };
    case 'attachment':
      return { kind: e.attachment?.type === 'queued_command' ? 'queued' : 'hidden' };
    default:
      return { kind: 'hidden' };
  }
}

export const LIMITS = {
  toolResultPreview: 6000,
  inputString: 8000,
  fullResult: 2_000_000,
};

export function truncateInput(input: unknown): { value: unknown; truncated: boolean } {
  let truncated = false;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      if (v.length > LIMITS.inputString) {
        truncated = true;
        return v.slice(0, LIMITS.inputString);
      }
      return v;
    }
    if (depth > 6 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, depth + 1)]));
  };
  const value = walk(input, 0);
  return { value, truncated };
}

export interface ClientBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  truncated?: boolean;
}

export interface ClientItem {
  seq: number;
  uuid: string;
  kind: 'user' | 'assistant' | 'system' | 'compact' | 'queued';
  ts?: string;
  text?: string;
  images?: { ref: string; mediaType: string }[];
  files?: ChatFile[];
  command?: { name: string; args: string };
  output?: string;
  msgId?: string;
  /** Codex item identity, independent of snapshot block numbering. */
  itemId?: string;
  model?: string;
  effort?: string;
  blockIndex?: number;
  /** Codex thread/read captured this block before item/completed. */
  provisional?: boolean;
  blocks?: ClientBlock[];
  usage?: UsageBucket;
  cacheTtl?: number;
  synthetic?: boolean;
  apiError?: boolean;
  subtype?: string;
  level?: string;
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
}

export interface ToolResult {
  text: string;
  isError: boolean;
  truncated: boolean;
  length: number;
  images: number;
  imageRefs?: { ref: string; mediaType: string }[];
}

export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

/** Prompt-cache lifetime (seconds) this call wrote with, when it wrote anything. */
function cacheTtlOf(u: any): number | undefined {
  const cc = u?.cache_creation;
  if (cc?.ephemeral_1h_input_tokens > 0) return 3600;
  if (cc?.ephemeral_5m_input_tokens > 0) return 300;
  return undefined;
}

/** Pictures among a message's content blocks, as references the image route can resolve. */
function imageRefs(uuid: string, content: unknown): ClientItem['images'] {
  if (!Array.isArray(content)) return undefined;
  const refs = content.flatMap((b: any, i: number) =>
    b?.type === 'image' ? [{ ref: `${uuid}:${i}`, mediaType: b.source?.media_type || 'image/png' }] : [],
  );
  return refs.length ? refs : undefined;
}

export function toClientItem(e: any, seq: number, kind: Kind, full = false): ClientItem {
  const base = { seq, uuid: e.uuid, ts: e.timestamp };
  if (kind === 'assistant') {
    const m = e.message || {};
    // Claude Code's filler when it resumes a chat whose last turn was killed mid-way.
    if (m.model === '<synthetic>' && contentText(m.content).trim() === 'No response requested.') {
      return { ...base, kind: 'system', subtype: 'turn_cut_off' };
    }
    const blocks: ClientBlock[] = [];
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'text') blocks.push({ type: 'text', text: b.text });
      else if (b.type === 'thinking') blocks.push({ type: 'thinking', text: b.thinking || '' });
      else if (b.type === 'redacted_thinking') blocks.push({ type: 'thinking', text: '' });
      else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
        const { value, truncated } = full ? { value: b.input, truncated: false } : truncateInput(b.input);
        blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: value, truncated });
      }
    }
    return {
      ...base,
      kind: 'assistant',
      msgId: m.id,
      itemId: typeof e.itemId === 'string' ? e.itemId : undefined,
      model: m.model,
      effort: typeof e.effort === 'string' ? e.effort : undefined,
      blockIndex: typeof e.apiBlockIndex === 'number' ? e.apiBlockIndex : undefined,
      blocks,
      synthetic: m.model === '<synthetic>',
      apiError: Boolean(e.isApiErrorMessage),
      usage: m.usage && m.model !== '<synthetic>' ? usageFromAssistant(m.model, m.usage) : undefined,
      cacheTtl: cacheTtlOf(m.usage),
    };
  }
  if (kind === 'system') {
    const text = typeof e.content === 'string' ? e.content : '';
    const out = tag(text, 'local-command-stdout') ?? tag(text, 'local-command-stderr');
    return {
      ...base,
      kind: 'system',
      subtype: e.subtype,
      level: e.level,
      text: stripAnsi(out ?? text),
      trigger: e.compactMetadata?.trigger,
      preTokens: e.compactMetadata?.preTokens,
      postTokens: e.compactMetadata?.postTokens,
    };
  }
  if (kind === 'compact') {
    return { ...base, kind: 'compact', text: contentText(e.message?.content) };
  }
  if (kind === 'queued') {
    const prompt = e.attachment?.prompt;
    const { text, files } = splitChatFiles(contentText(prompt));
    if (TASK_NOTIFICATION.test(text)) return taskNotificationItem(base, text);
    return { ...base, kind: 'queued', text, images: imageRefs(e.uuid, prompt), ...(files ? { files } : {}) };
  }
  // user
  const c = e.message?.content;
  const { text, files } = splitChatFiles(contentText(c));
  if (TASK_NOTIFICATION.test(text)) return taskNotificationItem(base, text);
  const item: ClientItem = { ...base, kind: 'user', text, images: imageRefs(e.uuid, c), ...(files ? { files } : {}) };
  if (files) return item;
  const cmd = tag(text, 'command-name');
  if (cmd) {
    item.command = { name: cmd.replace(/^\//, ''), args: (tag(text, 'command-args') || '').trim() };
    item.text = undefined;
  }
  const stdout = tag(text, 'local-command-stdout') ?? tag(text, 'local-command-stderr');
  if (stdout !== undefined) {
    item.output = stripAnsi(stdout);
    item.text = undefined;
  }
  const bash = tag(text, 'bash-input');
  if (bash !== undefined) {
    item.command = { name: '!', args: bash };
    item.text = undefined;
  }
  const bout = tag(text, 'bash-stdout');
  if (bout !== undefined) {
    const err = tag(text, 'bash-stderr');
    item.output = stripAnsi(bout + (err ? `\n${err}` : ''));
    item.text = undefined;
  }
  return item;
}

function taskNotificationItem(base: { seq: number; uuid: string; ts?: string }, text: string): ClientItem {
  const summary = tag(text, 'summary') ?? `Фоновая задача: ${tag(text, 'status') ?? 'событие'}`;
  return { ...base, kind: 'system', subtype: 'task_notification', text: summary.trim() };
}

function toolResultOf(e: any, toolUseId: string, limit: number): ToolResult | null {
  const c = e?.message?.content;
  if (!Array.isArray(c)) return null;
  const b = c.find((x: any) => x?.type === 'tool_result' && x.tool_use_id === toolUseId);
  if (!b) return null;
  let text = '';
  let images = 0;
  if (typeof b.content === 'string') text = b.content;
  else if (Array.isArray(b.content)) {
    const parts: string[] = [];
    for (const x of b.content) {
      if (x?.type === 'text') parts.push(x.text);
      else if (x?.type === 'image') images++;
    }
    text = parts.join('\n');
  }
  text = stripAnsi(text);
  return {
    text: text.length > limit ? text.slice(0, limit) : text,
    isError: Boolean(b.is_error),
    truncated: text.length > limit,
    length: text.length,
    images,
  };
}

export interface WindowResult {
  total: number;
  epoch: number;
  start: number;
  items: ClientItem[];
  toolResults: Record<string, ToolResult>;
}

export interface UpdateResult {
  reset: boolean;
  appendedFrom: number;
  newToolResults: string[];
}

/** Что веб и фид живых обновлений берут у истории чата, чей бы движок её ни вёл. */
export interface HistoryIndex {
  readonly total: number;
  readonly resultCount: number;
  epoch: number;
  resultIdsFrom(n: number): string[];
  update(): Promise<UpdateResult> | UpdateResult;
  window(opts: { tail?: number; before?: number; after?: number; limit?: number }): Promise<WindowResult>;
  readToolResults(ids: string[], limit?: number): Promise<Record<string, ToolResult>>;
  itemsFrom(seq: number): Promise<WindowResult>;
  fullEntry(uuid: string): Promise<ClientItem | null>;
  image(uuid: string, block: number): Promise<{ mediaType: string; data: Buffer } | null>;
}

/** Границы окна [start, end) для `window()`: общие у всех индексов. */
export function windowRange(total: number, opts: { tail?: number; before?: number; after?: number; limit?: number }): { start: number; end: number } {
  const limit = Math.min(Math.max(opts.limit ?? 60, 1), 300);
  if (opts.after !== undefined) {
    const start = Math.max(0, Math.min(total, opts.after));
    return { start, end: Math.min(total, start + limit) };
  }
  if (opts.before !== undefined) {
    const end = Math.max(0, Math.min(total, opts.before));
    return { start: Math.max(0, end - limit), end };
  }
  return { start: Math.max(0, total - (opts.tail ?? limit)), end: total };
}

export class SessionIndex implements HistoryIndex {
  readonly file: string;
  private ents: Ent[] = [];
  private byUuid = new Map<string, number>();
  private resultIdx = new Map<string, number>(); // tool_use_id -> ent index
  /** tool_use_ids in arrival order, so independent readers can track their own position */
  private resultOrder: string[] = [];
  private offset = 0;
  private leaf = -1;
  private visible: number[] = [];
  epoch = 0;
  private updating: Promise<UpdateResult> | null = null;

  private includeSidechain: boolean;

  constructor(file: string, includeSidechain = false) {
    this.file = file;
    this.includeSidechain = includeSidechain;
  }

  get total() {
    return this.visible.length;
  }

  get resultCount() {
    return this.resultOrder.length;
  }

  resultIdsFrom(n: number): string[] {
    return this.resultOrder.slice(n);
  }

  update(): Promise<UpdateResult> {
    if (this.updating) return this.updating.then(() => this.update());
    this.updating = this.doUpdate().finally(() => (this.updating = null));
    return this.updating;
  }

  private async doUpdate(): Promise<UpdateResult> {
    const startEnts = this.ents.length;
    const prevVisible = this.visible.length;
    const newResults: string[] = [];
    let size: number;
    try {
      size = (await fs.promises.stat(this.file)).size;
    } catch {
      return { reset: false, appendedFrom: prevVisible, newToolResults: [] };
    }
    if (size < this.offset) {
      // File was rewritten — start over.
      this.ents = [];
      this.byUuid.clear();
      this.resultIdx.clear();
      this.resultOrder = [];
      this.offset = 0;
      this.leaf = -1;
      this.visible = [];
      this.epoch++;
      await this.doUpdate();
      return { reset: true, appendedFrom: 0, newToolResults: [] };
    }
    if (size === this.offset) return { reset: false, appendedFrom: prevVisible, newToolResults: [] };

    const { end } = await forEachLine(this.file, this.offset, (line, off, len) => {
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof e?.uuid !== 'string') return;
      const { kind, toolResults } = classify(e);
      const idx = this.ents.length;
      this.ents.push({
        off,
        len,
        uuid: e.uuid,
        parent: e.parentUuid ?? e.logicalParentUuid ?? null,
        kind,
        side: Boolean(e.isSidechain) && !this.includeSidechain,
      });
      this.byUuid.set(e.uuid, idx);
      if (toolResults) {
        for (const id of toolResults) {
          this.resultIdx.set(id, idx);
          this.resultOrder.push(id);
          newResults.push(id);
        }
      }
    });
    this.offset = end;

    // Fast path: new entries extend the current leaf.
    let needFull = false;
    const appended: number[] = [];
    for (let i = startEnts; i < this.ents.length; i++) {
      const ent = this.ents[i];
      if (ent.side) continue;
      const leafUuid = this.leaf >= 0 ? this.ents[this.leaf].uuid : null;
      if (ent.parent === leafUuid || (this.leaf < 0 && ent.parent === null)) {
        this.leaf = i;
        if (VISIBLE.has(ent.kind)) appended.push(i);
      } else {
        needFull = true;
        break;
      }
    }
    if (!needFull) {
      this.visible.push(...appended);
      return { reset: false, appendedFrom: prevVisible, newToolResults: newResults };
    }

    const old = this.visible;
    this.recompute();
    const isPrefix = old.length <= this.visible.length && old.every((v, i) => this.visible[i] === v);
    if (!isPrefix) this.epoch++;
    return { reset: !isPrefix, appendedFrom: isPrefix ? old.length : 0, newToolResults: newResults };
  }

  private recompute() {
    let leaf = -1;
    for (let i = this.ents.length - 1; i >= 0; i--) {
      if (!this.ents[i].side) {
        leaf = i;
        break;
      }
    }
    const chain: number[] = [];
    const seen = new Set<number>();
    let cur = leaf;
    while (cur >= 0 && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      const p = this.ents[cur].parent;
      cur = p ? (this.byUuid.get(p) ?? -1) : -1;
    }
    chain.reverse();
    this.leaf = leaf;
    this.visible = chain.filter((i) => VISIBLE.has(this.ents[i].kind));
  }

  async window(opts: { tail?: number; before?: number; after?: number; limit?: number }): Promise<WindowResult> {
    const { start, end: endExcl } = windowRange(this.visible.length, opts);
    return this.readSeqs(start, endExcl);
  }

  private async readSeqs(start: number, endExcl: number): Promise<WindowResult> {
    const idxs = this.visible.slice(start, endExcl);
    const ents = idxs.map((i) => this.ents[i]);
    const raw = await readRanges(this.file, ents);
    const items: ClientItem[] = [];
    const wanted = new Set<string>();
    raw.forEach((e, k) => {
      if (!e) {
        items.push({ seq: start + k, uuid: ents[k].uuid, kind: 'system', subtype: 'unreadable', text: '(не удалось прочитать запись)' });
        return;
      }
      const item = toClientItem(e, start + k, ents[k].kind);
      items.push(item);
      for (const b of item.blocks || []) if (b.type === 'tool_use' && b.id) wanted.add(b.id);
    });
    const toolResults = await this.readToolResults([...wanted]);
    return { total: this.visible.length, epoch: this.epoch, start, items, toolResults };
  }

  async readToolResults(ids: string[], limit = LIMITS.toolResultPreview): Promise<Record<string, ToolResult>> {
    const pairs = ids
      .map((id) => ({ id, idx: this.resultIdx.get(id) }))
      .filter((p): p is { id: string; idx: number } => p.idx !== undefined);
    const uniq = [...new Set(pairs.map((p) => p.idx))];
    const raw = await readRanges(this.file, uniq.map((i) => this.ents[i]));
    const byIdx = new Map(uniq.map((i, k) => [i, raw[k]]));
    const out: Record<string, ToolResult> = {};
    for (const p of pairs) {
      const r = toolResultOf(byIdx.get(p.idx), p.id, limit);
      if (r) out[p.id] = r;
    }
    return out;
  }

  async itemsFrom(seq: number): Promise<WindowResult> {
    return this.readSeqs(seq, this.visible.length);
  }

  async fullEntry(uuid: string): Promise<ClientItem | null> {
    const idx = this.byUuid.get(uuid);
    if (idx === undefined) return null;
    const [e] = await readRanges(this.file, [this.ents[idx]]);
    if (!e) return null;
    const seq = this.visible.indexOf(idx);
    return toClientItem(e, seq, this.ents[idx].kind, true);
  }

  async image(uuid: string, block: number): Promise<{ mediaType: string; data: Buffer } | null> {
    const idx = this.byUuid.get(uuid);
    if (idx === undefined) return null;
    const [e] = await readRanges(this.file, [this.ents[idx]]);
    const b = (e?.message?.content ?? e?.attachment?.prompt)?.[block];
    if (b?.type !== 'image' || b.source?.type !== 'base64') return null;
    const mediaType = String(b.source.media_type || '');
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mediaType)) return null;
    return { mediaType, data: Buffer.from(b.source.data, 'base64') };
  }
}

/** Small LRU so reopening a big chat doesn't re-index it. */
/**
 * Small LRU so reopening a big chat doesn't re-index it. Indexes used by live feeds
 * are pinned: HTTP reads and the feed must share one instance (same epoch).
 */
export class IndexCache {
  private map = new Map<string, SessionIndex>();
  private pinned = new Map<string, { idx: SessionIndex; refs: number }>();
  private max: number;

  constructor(max = 24) {
    this.max = max;
  }

  private instance(file: string): SessionIndex {
    const pin = this.pinned.get(file);
    if (pin) return pin.idx;
    let idx = this.map.get(file);
    if (idx) {
      this.map.delete(file);
      this.map.set(file, idx);
    } else {
      idx = new SessionIndex(file);
      this.map.set(file, idx);
      if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
    }
    return idx;
  }

  async get(file: string): Promise<SessionIndex> {
    const idx = this.instance(file);
    await idx.update();
    return idx;
  }

  async acquire(file: string): Promise<SessionIndex> {
    const pin = this.pinned.get(file);
    if (pin) pin.refs++;
    else {
      const idx = this.instance(file);
      this.map.delete(file);
      this.pinned.set(file, { idx, refs: 1 });
    }
    return this.get(file);
  }

  release(file: string) {
    const pin = this.pinned.get(file);
    if (!pin || --pin.refs > 0) return;
    this.pinned.delete(file);
    this.map.set(file, pin.idx);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
}

// =====================================================================
// Sessions currently open in a terminal / IDE (from ~/.claude/sessions)
// =====================================================================

export interface LiveProcess {
  pid: number;
  sessionId: string;
  kind?: string;
  entrypoint?: string;
}

export function liveProcesses(): Map<string, LiveProcess> {
  const out = new Map<string, LiveProcess>();
  const dir = path.join(CLAUDE_DIR, 'sessions');
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!d.sessionId || !d.pid) continue;
      try {
        process.kill(d.pid, 0);
      } catch {
        continue;
      }
      out.set(d.sessionId, { pid: d.pid, sessionId: d.sessionId, kind: d.kind, entrypoint: d.entrypoint });
    } catch {
      /* ignore */
    }
  }
  return out;
}
