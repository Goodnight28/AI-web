import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import type { UsageBucket } from '../transcripts.ts';
import { estimateCodexCost, type CodexTokens } from './pricing.ts';

export interface CodexUsage {
  tokens: UsageBucket;
  buckets: { hour: string; model: string; u: UsageBucket }[];
  contextTokens?: number;
  contextWindow?: number;
}

interface Cached {
  ino: number;
  size: number;
  mtimeMs: number;
  offset: number;
  model: string;
  serviceTier?: string;
  previous: CodexTokens;
  usage: CodexUsage;
}

const count = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0;
const copy = (u: CodexUsage): CodexUsage => ({ ...u, tokens: { ...u.tokens }, buckets: u.buckets.map((b) => ({ ...b, u: { ...b.u } })) });
const keys = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'] as const;

/** Reads only newly appended complete records. The rollout remains the durable source of accounting. */
export class CodexUsageReader {
  private files = new Map<string, Cached>();

  retain(paths: Set<string>) {
    for (const file of this.files.keys()) if (!paths.has(file)) this.files.delete(file);
  }

  async read(file: string, fallbackModel = ''): Promise<CodexUsage | undefined> {
    try {
      const s = await stat(file);
      if (!s.isFile()) return undefined;
      let c = this.files.get(file);
      if (!c || c.ino !== s.ino || s.size < c.size || (s.size === c.size && s.mtimeMs !== c.mtimeMs)) {
        c = {
          ino: s.ino, size: 0, mtimeMs: 0, offset: 0, model: fallbackModel, previous: {},
          usage: { tokens: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, buckets: [] },
        };
      }
      if (s.size === c.size && s.mtimeMs === c.mtimeMs) return copy(c.usage);
      // Work on a copy: an interrupted read cannot leave half-updated cached counters.
      c = { ...c, previous: { ...c.previous }, usage: copy(c.usage) };
      let pending: Buffer = Buffer.alloc(0);
      if (s.size > c.offset) {
        for await (const chunk of fs.createReadStream(file, { start: c.offset, end: s.size - 1 })) {
          pending = Buffer.concat([pending, chunk as Buffer]);
          let start = 0;
          for (let end; (end = pending.indexOf(10, start)) !== -1; start = end + 1) {
            this.record(c, pending.subarray(start, end).toString('utf8'));
            c.offset += end - start + 1;
          }
          pending = pending.subarray(start);
        }
      }
      c.size = s.size;
      c.mtimeMs = s.mtimeMs;
      this.files.set(file, c);
      return copy(c.usage);
    } catch {
      // A removed/unreadable rollout should not break the chat list or erase a known cost.
      const cached = this.files.get(file);
      return cached ? copy(cached.usage) : undefined;
    }
  }

  private record(c: Cached, line: string) {
    let row: any;
    try { row = JSON.parse(line); } catch { return; }
    const p = row?.payload;
    if (row?.type === 'turn_context') {
      if (typeof p?.model === 'string') c.model = p.model;
      // CLI 0.164.0 omits the tier here; keep the last applied settings unless explicitly overridden.
      if (p && Object.hasOwn(p, 'service_tier')) c.serviceTier = typeof p.service_tier === 'string' ? p.service_tier : undefined;
      return;
    }
    if (row?.type === 'event_msg' && p?.type === 'thread_settings_applied') {
      const settings = p.thread_settings;
      if (typeof settings?.model === 'string') c.model = settings.model;
      if (settings && Object.hasOwn(settings, 'service_tier')) c.serviceTier = typeof settings.service_tier === 'string' ? settings.service_tier : undefined;
      return;
    }
    if (row?.type !== 'event_msg' || p?.type !== 'token_count') return;
    const info = p.info;
    const total = info?.total_token_usage;
    if (!total || typeof total.input_tokens !== 'number' || typeof total.output_tokens !== 'number') return;
    const delta: CodexTokens = {};
    const reset = keys.some((k) => count(total[k]) < count(c.previous[k]));
    for (const k of keys) delta[k] = Math.max(0, count(total[k]) - count(c.previous[k]));
    c.previous = Object.fromEntries(keys.map((k) => [k, count(total[k])]));
    // A lower cumulative total after compaction/revert establishes a new baseline, not a refund or charge.
    if (!reset) {
      const read = Math.min(delta.input_tokens!, delta.cached_input_tokens!);
      const write = Math.min(delta.input_tokens! - read, delta.cache_write_input_tokens!);
      const u: UsageBucket = {
        input: delta.input_tokens! - read - write, cacheRead: read, cacheWrite: write,
        output: delta.output_tokens!, cost: estimateCodexCost(c.model, delta, c.serviceTier),
      };
      for (const k of Object.keys(u) as (keyof UsageBucket)[]) c.usage.tokens[k] += u[k];
      const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
      if (Number.isFinite(ts) && Object.values(u).some((v) => v > 0)) {
        const hour = new Date(ts).toISOString().slice(0, 13);
        let bucket = c.usage.buckets.find((b) => b.hour === hour && b.model === c.model);
        if (!bucket) {
          bucket = { hour, model: c.model, u: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
          c.usage.buckets.push(bucket);
        }
        for (const k of Object.keys(u) as (keyof UsageBucket)[]) bucket.u[k] += u[k];
      }
    }
    if (info.last_token_usage) c.usage.contextTokens = count(info.last_token_usage.total_tokens);
    c.usage.contextWindow = count(info.model_context_window) || undefined;
  }
}
