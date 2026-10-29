import type { WindowResult } from './types.js';

export function subagentWindowQuery(data: WindowResult | null): string {
  const query = new URLSearchParams();
  const last = data?.items.at(-1)?.seq;
  if (last === undefined) query.set('tail', '80');
  else { query.set('after', String(last)); query.set('limit', '100'); }
  const pending = data?.items.flatMap((i) => (i.blocks ?? []).filter((b) => b.id && (b.type === 'tool_use' || b.type === 'image') && !data.toolResults[b.id]).map((b) => b.id!)) ?? [];
  if (pending.length) query.set('pending', pending.slice(0, 100).join(','));
  return query.toString();
}

export function mergeSubagentWindow(old: WindowResult | null, next: WindowResult): WindowResult {
  if (!old || old.epoch !== next.epoch || next.total < old.total) return next;
  const items = new Map(old.items.map((i) => [i.seq, i]));
  for (const item of next.items) items.set(item.seq, item);
  return { ...next, start: Math.min(old.start, next.start), items: [...items.values()].sort((a, b) => a.seq - b.seq), toolResults: { ...old.toolResults, ...next.toolResults } };
}
