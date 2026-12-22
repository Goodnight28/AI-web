import path from 'node:path';
import { CLAUDE_DIR, CLAUDE_JSON, cachedFile } from './config.ts';
import type { UsageBucket } from './transcripts.ts';

const getClaudeJson = cachedFile<any>(CLAUDE_JSON, (t) => JSON.parse(t), {});
const getUserSettings = cachedFile<any>(path.join(CLAUDE_DIR, 'settings.json'), (t) => JSON.parse(t), {});

export function hasUserModelPicker() {
  return Boolean(getUserSettings()?.modelPicker);
}

export interface RateLimitInfo {
  fiveHour?: { utilization: number; resetsAt?: number };
  sevenDay?: { utilization: number; resetsAt?: number };
  status?: string;
  /** when the numbers were fetched */
  at: number;
}

// One source of truth: the claude.ai plan usage endpoint (what claude.ai itself shows).
// We get it either from our own fetch or from the copy any Claude Code process caches
// in ~/.claude.json — whichever is newer. The per-request rate_limit_event numbers are
// computed differently (and round reset times differently), so they only trigger a refresh.
let fetched: RateLimitInfo | null = null;
let lastStatus: string | undefined;

function fromWindows(w: any, at: number): RateLimitInfo {
  // Reset times come back as 17:59:59.68 one time and 18:00:00.20 the next: snap to the minute.
  const conv = (x: any) =>
    x && typeof x.utilization === 'number'
      ? { utilization: Math.round(x.utilization), resetsAt: x.resets_at ? Math.round(Date.parse(x.resets_at) / 60_000) * 60_000 : undefined }
      : undefined;
  return { fiveHour: conv(w?.five_hour), sevenDay: conv(w?.seven_day), at };
}

/** Response of the SDK's usage request. */
export function recordPlanUsage(r: any, at = Date.now()) {
  if (r?.rate_limits) fetched = fromWindows(r.rate_limits, at);
}

/** From the SDK's rate_limit_event: only the allowed/warning/rejected status is used. */
export function recordRateLimitStatus(info: any) {
  if (typeof info?.status === 'string') lastStatus = info.status;
}

export function rateLimits(): RateLimitInfo | null {
  const cached = getClaudeJson()?.cachedUsageUtilization;
  const fromCache = cached?.utilization ? fromWindows(cached.utilization, cached.fetchedAtMs || 0) : null;
  const best = fetched && (!fromCache || fetched.at >= fromCache.at) ? fetched : fromCache;
  return best && lastStatus ? { ...best, status: lastStatus } : best;
}

export function claudeDefaults() {
  const s = getUserSettings();
  const cj = getClaudeJson();
  return {
    model: typeof s.model === 'string' ? s.model : undefined,
    effortLevel: s.effortLevel as string | undefined,
    modelSettings: (s.modelSettings || {}) as Record<string, { effortLevel?: string }>,
    permissionMode: s.permissions?.defaultMode as string | undefined,
    subscription: cj?.oauthAccount?.billingType === 'stripe_subscription',
  };
}

function validTz(tz: string | undefined): string {
  if (!tz) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

const add = (into: UsageBucket, b: UsageBucket) => {
  into.cost += b.cost;
  into.input += b.input;
  into.output += b.output;
  into.cacheRead += b.cacheRead;
  into.cacheWrite += b.cacheWrite;
};
const empty = (): UsageBucket => ({ cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export interface UsageSource {
  usageRows(): { id: string; cwd: string | null; hour: string; model: string; u: UsageBucket; estimated: boolean }[];
  get(id: string): { title: string; cwd: string | null; updatedAt: number } | undefined;
}

export function usageReport(catalog: UsageSource, days: number, tzIn?: string, limits: RateLimitInfo | null = rateLimits()) {
  const tz = validTz(tzIn);
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const since = Date.now() - days * 86400_000;
  const sinceHour = new Date(since).toISOString().slice(0, 13);

  const total = empty();
  const byDay = new Map<string, { u: UsageBucket; models: Record<string, number> }>();
  const byModel = new Map<string, UsageBucket>();
  const byProject = new Map<string, UsageBucket>();
  const bySession = new Map<string, UsageBucket>();
  let estimated = false;

  const dayCache = new Map<string, string>();
  for (const row of catalog.usageRows()) {
    if (row.hour < sinceHour) continue;
    let day = dayCache.get(row.hour);
    if (!day) {
      day = dayFmt.format(new Date(`${row.hour}:00:00Z`));
      dayCache.set(row.hour, day);
    }
    if (row.estimated) estimated = true;
    add(total, row.u);
    const d = byDay.get(day) || { u: empty(), models: {} };
    add(d.u, row.u);
    d.models[row.model] = (d.models[row.model] || 0) + row.u.cost;
    byDay.set(day, d);
    const m = byModel.get(row.model) || empty();
    add(m, row.u);
    byModel.set(row.model, m);
    const projectKey = row.cwd || '—';
    const p = byProject.get(projectKey) || empty();
    add(p, row.u);
    byProject.set(projectKey, p);
    const s = bySession.get(row.id) || empty();
    add(s, row.u);
    bySession.set(row.id, s);
  }

  // Contiguous list of days so the chart has no gaps.
  const dayList: { day: string; u: UsageBucket; models: Record<string, number> }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = dayFmt.format(new Date(Date.now() - i * 86400_000));
    if (dayList.length && dayList[dayList.length - 1].day === day) continue;
    const d = byDay.get(day);
    dayList.push({ day, u: d?.u || empty(), models: d?.models || {} });
  }

  const sessions = [...bySession.entries()]
    .sort((a, b) => b[1].cost - a[1].cost || b[1].output - a[1].output)
    .slice(0, 30)
    .map(([id, u]) => {
      const s = catalog.get(id);
      return { id, title: s?.title || id, cwd: s?.cwd || null, updatedAt: s?.updatedAt || 0, u };
    });

  return {
    tz,
    days,
    estimated,
    total,
    sessionCount: bySession.size,
    byDay: dayList,
    byModel: [...byModel.entries()].map(([model, u]) => ({ model, u })).sort((a, b) => b.u.cost - a.u.cost),
    byProject: [...byProject.entries()].map(([cwd, u]) => ({ cwd, u })).sort((a, b) => b.u.cost - a.u.cost),
    sessions,
    rateLimits: limits,
  };
}
