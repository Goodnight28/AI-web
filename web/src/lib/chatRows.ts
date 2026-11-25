import type { ClientItem } from './types';
import { displayItemKey } from './chatDisplay';

/** Thinking and tool calls only — the "work" between the parts Claude actually says. */
export function isActivity(it: ClientItem): boolean {
  if (it.kind !== 'assistant' || it.synthetic || it.apiError) return false;
  const blocks = it.blocks || [];
  return blocks.length > 0 && blocks.every((b) => b.type === 'thinking' || b.type === 'tool_use');
}

export type ChatRow =
  | { kind: 'item'; key: string; item: ClientItem; prev?: ClientItem }
  | { kind: 'group'; key: string; items: ClientItem[]; prev?: ClientItem };

/** Consecutive activity items collapse into one row. */
export function buildRows(items: ClientItem[], previous: ChatRow[] = []): ChatRow[] {
  // Codex can persist reasoning without a public summary. It has no details to
  // expand, and must not suppress the next visible assistant's heading.
  items = items.filter((it) => !(isActivity(it) && it.blocks!.every((b) => b.type === 'thinking' && !b.text?.trim())));
  const rows: ChatRow[] = [];
  let group: ClientItem[] | null = null;
  items.forEach((it, i) => {
    if (isActivity(it)) {
      if (group) group.push(it);
      else {
        group = [it];
        rows.push({ kind: 'group', key: `g:${displayItemKey(it)}`, items: group, prev: items[i - 1] });
      }
    } else {
      group = null;
      rows.push({ kind: 'item', key: displayItemKey(it), item: it, prev: items[i - 1] });
    }
  });
  const previousItems = previous.filter((row): row is Extract<ChatRow, { kind: 'item' }> => row.kind === 'item');
  const itemKeys = new Map(previousItems.map((row) => [displayItemKey(row.item), row.key]));
  const previousIds = new Map(previousItems.map((row) => [row.item.uuid, row.key]));
  const usedItemKeys = new Set<string>();
  for (const row of rows) if (row.kind === 'item') {
    const candidate = previousIds.get(row.item.uuid) || itemKeys.get(row.key);
    const existing = candidate && !usedItemKeys.has(candidate) ? candidate : undefined;
    // A stream from an older server may have neither item IDs nor matching block
    // numbers. Its finalized text still identifies the row within this message.
    const legacy = existing ? undefined : previousItems.find((old) =>
      !usedItemKeys.has(old.key) && old.item.uuid.startsWith('stream:') &&
      row.item.kind === 'assistant' && !row.item.provisional &&
      old.item.msgId === row.item.msgId && old.item.blocks?.length === row.item.blocks?.length &&
      old.item.blocks?.every((block, i) => block.type === 'text' && row.item.blocks?.[i].type === 'text' && block.text === row.item.blocks[i].text));
    row.key = existing || legacy?.key || row.key;
    const base = row.key;
    for (let suffix = 1; usedItemKeys.has(row.key); suffix++) row.key = `${base}:${suffix}`;
    usedItemKeys.add(row.key);
  }
  const previousGroups = new Map<string, string>();
  for (const row of previous) if (row.kind === 'group') {
    for (const item of row.items) {
      previousGroups.set(displayItemKey(item), row.key);
      previousGroups.set(`uuid:${item.uuid}`, row.key);
      for (const b of item.blocks ?? []) if (b.id) previousGroups.set(`tool:${b.id}`, row.key);
    }
  }
  const usedKeys = new Set<string>();
  for (const row of rows) if (row.kind === 'group') {
    for (const item of row.items) {
      const candidates = [displayItemKey(item), `uuid:${item.uuid}`, ...(item.blocks ?? []).flatMap((b) => (b.id ? [`tool:${b.id}`] : []))];
      const key = candidates.map((k) => previousGroups.get(k)).find((k) => k && !usedKeys.has(k));
      if (key) { row.key = key; break; }
    }
    const base = row.key;
    for (let suffix = 1; usedKeys.has(row.key); suffix++) row.key = `${base}:${suffix}`;
    usedKeys.add(row.key);
  }
  return rows;
}

/** Preserve the absolute index of a surviving row, even when completion order
 * inserts an older block at the front or an older page extends the first group. */
export function firstRowIndex(previous: ChatRow[], firstIndex: number, next: ChatRow[], anchorKey?: string): number {
  const positions = new Map<string, number>();
  next.forEach((row, i) => {
    positions.set(row.key, i);
    for (const item of row.kind === 'item' ? [row.item] : row.items) positions.set(displayItemKey(item), i);
  });
  const anchor = anchorKey ? previous.findIndex((row) => row.key === anchorKey) : -1;
  if (anchor >= 0) {
    const row = previous[anchor];
    const sameRow = positions.get(row.key);
    if (sameRow !== undefined) return firstIndex + anchor - sameRow;
    for (const item of row.kind === 'item' ? [row.item] : row.items) {
      const position = positions.get(displayItemKey(item));
      if (position !== undefined) return firstIndex + anchor - position;
    }
  }
  for (let i = 0; i < previous.length; i++) {
    const row = previous[i];
    for (const item of row.kind === 'item' ? [row.item] : row.items) {
      const position = positions.get(displayItemKey(item));
      if (position !== undefined) return firstIndex + i - position;
    }
  }
  return firstIndex;
}
