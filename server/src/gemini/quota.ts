import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { geminiEnvironment } from './transport.ts';

interface Window {
  utilization: number;
  resetsAt?: number;
}

export interface GeminiLimits {
  fiveHour: Window;
  sevenDay: Window;
  at: number;
}

interface UsageJsonBucket {
  id?: unknown;
  name?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  remainingFraction?: unknown;
  reset_time?: unknown;
  resetTime?: unknown;
  disabled?: unknown;
}

interface UsageJsonGroup {
  name?: unknown;
  displayName?: unknown;
  buckets?: unknown;
}

const run = promisify(execFile);
const PROFILE = '.gemini/antigravity-cli';
const CREDENTIAL = 'antigravity-oauth-token';
const MAX_AGE = 5 * 60_000;

function resetAt(line: string, at: number): number | undefined {
  const timer = /^Refreshes in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s\s*)?$/.exec(line);
  if (!timer || !timer.slice(1).some(Boolean)) return undefined;
  const [, days, hours, minutes, seconds] = timer;
  return at + (Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000;
}

function parseIsoTimestamp(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function bucketWindow(bucket: UsageJsonBucket): Window | undefined {
  if (bucket.disabled === true) return undefined;
  const frac = typeof bucket.remaining_fraction === 'number'
    ? bucket.remaining_fraction
    : typeof bucket.remainingFraction === 'number'
      ? bucket.remainingFraction
      : NaN;
  if (!Number.isFinite(frac) || frac < 0 || frac > 1) return undefined;
  const resetsAt = parseIsoTimestamp(bucket.reset_time ?? bucket.resetTime);
  return {
    utilization: Math.round((1 - frac) * 10000) / 100,
    resetsAt,
  };
}

/** Parse JSON output of `agy usage --json`. */
export function parseGeminiUsageJson(raw: string, at = Date.now()): GeminiLimits | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  const command = parsed.command as { data?: { groups?: unknown } } | undefined;
  const groups = Array.isArray(command?.data?.groups) ? (command!.data!.groups as UsageJsonGroup[]) : undefined;
  if (groups) {
    const geminiGroup = groups.find((g) => /^gemini models$/i.test(String(g?.name ?? g?.displayName ?? '').trim()));
    const buckets = Array.isArray(geminiGroup?.buckets) ? (geminiGroup!.buckets as UsageJsonBucket[]) : [];
    const fiveBucket = buckets.find(
      (b) => b?.window === '5h' || b?.id === 'gemini-5h' || /five hour/i.test(String(b?.name ?? '')),
    );
    const weekBucket = buckets.find(
      (b) => b?.window === 'weekly' || b?.id === 'gemini-weekly' || /weekly/i.test(String(b?.name ?? '')),
    );
    const fiveHour = fiveBucket ? bucketWindow(fiveBucket) : undefined;
    const sevenDay = weekBucket ? bucketWindow(weekBucket) : undefined;
    if (fiveHour && sevenDay) return { fiveHour, sevenDay, at };
  }

  // Fallback to TSV summary in `response` ("Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-28T12:11:43Z").
  if (typeof parsed.response === 'string' && parsed.response.trim()) {
    let fiveHour: Window | undefined;
    let sevenDay: Window | undefined;
    for (const line of parsed.response.split(/\r?\n/)) {
      const [group, label, pctRaw, resetRaw] = line.split('\t');
      if (!group || !/^gemini models$/i.test(group.trim())) continue;
      const m = /^(\d+(?:\.\d+)?)%$/.exec((pctRaw ?? '').trim());
      if (!m) continue;
      const remaining = Number(m[1]);
      if (!(remaining >= 0 && remaining <= 100)) continue;
      const win: Window = {
        utilization: Math.round((100 - remaining) * 100) / 100,
        resetsAt: parseIsoTimestamp(resetRaw),
      };
      if (/five hour/i.test(label ?? '')) fiveHour = win;
      else if (/weekly/i.test(label ?? '')) sevenDay = win;
    }
    if (fiveHour && sevenDay) return { fiveHour, sevenDay, at };
  }

  return null;
}

/** Legacy TUI screen parser kept for backward compatibility with older CLI screens and tests. */
export function parseGeminiLimits(screen: string, at = Date.now()): GeminiLimits | null {
  const lines = screen.split('\n').map((line) => line.trim()).filter(Boolean);
  const heading = lines.findIndex((line) => /^gemini models$/i.test(line));
  if (!lines.some((line) => /Models & Quota$/i.test(line)) || heading < 0) return null;
  const end = lines.findIndex((line, i) => i > heading && (/^[A-Z][A-Z &]+ MODELS$/.test(line) || /^Claude and GPT models$/i.test(line)));
  const group = lines.slice(heading + 1, end === -1 ? undefined : end);

  function window(label: string): Window | undefined {
    const title = group.findIndex((line) => line.toLowerCase() === label.toLowerCase());
    if (title < 0) return;
    const match = /^\[[^\]]+\]\s+(\d+(?:\.\d+)?)%$/.exec(group[title + 1] ?? '');
    const remaining = match ? Number(match[1]) : NaN;
    if (!(remaining >= 0 && remaining <= 100)) return;
    const refresh = group[title + 2] ?? '';
    const resetsAt = resetAt(refresh, at);
    if (resetsAt === undefined && refresh !== 'Quota available') return;
    return { utilization: Math.round((100 - remaining) * 100) / 100, resetsAt };
  }

  const fiveHour = window('Five Hour Limit Remaining');
  const sevenDay = window('Weekly Limit Remaining');
  return fiveHour && sevenDay ? { fiveHour, sevenDay, at } : null;
}

async function probeLimits(binary: string): Promise<GeminiLimits | null> {
  const { stdout } = await run(binary, ['usage', '--json'], {
    env: geminiEnvironment(),
    timeout: 12_000,
    maxBuffer: 256 * 1024,
  });
  return parseGeminiUsageJson(stdout) ?? parseGeminiLimits(stdout);
}

let recent: { key: string; until: number; result: Promise<GeminiLimits | null> } | undefined;

export async function geminiLimits(binary: string): Promise<GeminiLimits | null> {
  const credential = path.join(homedir(), PROFILE, CREDENTIAL);
  try {
    const info = await stat(credential);
    if (!info.isFile()) return null;
    const key = `${binary}:${info.ino}:${info.mtimeMs}`;
    if (recent?.key === key && recent.until > Date.now()) return recent.result;
    const result = probeLimits(binary).catch(() => null);
    recent = { key, until: Date.now() + MAX_AGE, result };
    return result;
  } catch {
    return null;
  }
}
