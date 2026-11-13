import type { ClientItem, RunnerState, StreamSnapshot } from './types';

function itemText(it: ClientItem): string | undefined {
  if (it.command) return it.command.name === '!' ? `!${it.command.args}` : `/${it.command.name} ${it.command.args}`.trim();
  return it.text?.trim();
}

/** Whether a pending message already shows up among these transcript items. */
export function isPersisted(p: { uuid: string; text: string; at: number; files?: { name: string }[] }, items: ClientItem[]): boolean {
  const text = p.text.trim();
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    if (it.kind !== 'user' && it.kind !== 'queued') continue;
    if (it.uuid === p.uuid) return true;
    if (it.files?.length || p.files?.length) {
      if (it.files?.length !== p.files?.length || !p.files?.every((file, i) => {
        const other = it.files?.[i];
        return other?.name === file.name && (!('batch' in file) || other.batch === file.batch);
      })) continue;
      if ((it.text ?? '').trim() === text && !(Date.parse(it.ts || '') < p.at - 15_000)) return true;
      continue;
    }
    // Slash commands and prompts queued mid-turn are written under ids of their own:
    // match by text, but never against an identical message sent earlier.
    if (text && itemText(it) === text && !(Date.parse(it.ts || '') < p.at - 15_000)) return true;
  }
  return false;
}

/** A preliminary snapshot stays visible only until the runner has the same live block. */
export function historyForStream(items: ClientItem[], stream: StreamSnapshot | null): ClientItem[] {
  if (!stream) return items;
  const live = new Set(stream.blocks.filter((block) => !block.itemId).map((block) => block.i));
  const ids = new Set(stream.blocks.flatMap((block) => block.itemId ? [block.itemId] : []));
  const shadowed = (item: ClientItem) => item.provisional && item.msgId === stream.msgId && (ids.has(item.uuid) || (item.blockIndex !== undefined && live.has(item.blockIndex)));
  return items.some(shadowed) ? items.filter((item) => !shadowed(item)) : items;
}

/** Only finalized history suppresses live text; thread/read can contain a growing prefix. */
export function persistedBlockIndices(items: ClientItem[], stream: StreamSnapshot | null): Set<number> {
  return new Set(persistedStreamItems(items, stream).keys());
}

function persistedStreamItems(items: ClientItem[], stream: StreamSnapshot | null): Map<number, ClientItem> {
  const matches = new Map<number, ClientItem>();
  if (!stream) return matches;
  const saved = items.filter((item) => !item.provisional && item.kind === 'assistant' && item.msgId === stream.msgId);
  const ids = new Map(saved.map((item) => [item.itemId || item.uuid, item]));
  for (const block of stream.blocks) {
    // Codex history snapshots can number blocks differently from the live runner.
    // The item ID is stable; legacy streams and Claude also need a text fallback.
    const exactText = !block.itemId && block.type === 'text' ? saved.find((item) =>
      item.blocks?.some((b) => b.type === 'text' && b.text === block.text)) : undefined;
    const matched = block.itemId ? ids.get(block.itemId) : exactText || saved.find((item) =>
      item.blockIndex === block.i && item.blocks?.some((b) => b.type === block.type));
    if (matched) matches.set(block.i, matched);
  }
  return matches;
}

/** Runner completion can precede the history update on the socket. Keep its text
 * until finalized history can replace it without briefly collapsing the list. */
export function retainStream(previous: StreamSnapshot | null, incoming: StreamSnapshot | null, items: ClientItem[]): StreamSnapshot | null {
  if (incoming || !previous) return incoming;
  const persisted = persistedBlockIndices(items, previous);
  return previous.blocks.some((b) => b.type === 'text' && b.text && !persisted.has(b.i)) ? (previous.ended ? previous : { ...previous, ended: true }) : null;
}

/** Live text occupies the same ordered row as its eventual history entry. History
 * arrives in completion order, which can differ from block start order in Codex. */
export function displayItems(items: ClientItem[], stream: StreamSnapshot | null, windowStart = 0): ClientItem[] {
  const persisted = persistedStreamItems(items, stream);
  const liveOrder = new Map(Array.from(persisted, ([index, item]) => [item.uuid, index]));
  const shown = historyForStream(items, stream).map((item) => {
    const index = liveOrder.get(item.uuid);
    return index !== undefined && item.blockIndex !== index ? { ...item, blockIndex: index } : item;
  });
  // A long-running turn's snapshot contains earlier blocks too. Do not revive
  // text from older pages at the end of the current history window.
  let firstLiveIndex = -Infinity;
  if (windowStart > 0 && stream) {
    const saved = items.filter((item) => item.msgId === stream.msgId);
    const ids = new Set(saved.map((item) => item.itemId || item.uuid));
    const indices = new Set(saved.map((item) => item.blockIndex));
    const first = stream.blocks.find((block) => block.itemId ? ids.has(block.itemId) : indices.has(block.i));
    if (first) firstLiveIndex = first.i;
  }
  const live: ClientItem[] = (stream?.blocks || [])
    .filter((b) => b.i >= firstLiveIndex && b.type === 'text' && b.text && !persisted.has(b.i))
    .map((b) => ({
      seq: items.at(-1)?.seq ?? 0,
      uuid: `stream:${stream!.msgId}:${b.i}`,
      itemId: b.itemId,
      kind: 'assistant',
      msgId: stream!.msgId,
      blockIndex: b.i,
      model: stream!.model,
      effort: stream!.effort,
      streaming: !stream!.ended,
      blocks: [{ type: 'text', text: b.text }],
    }));
  if (!live.length && !shown.some((i) => i.msgId && i.blockIndex !== undefined)) return shown;
  const merged = shown.concat(live);
  // Sort only the slots belonging to each message. User messages, turn-end notes,
  // generated images and pagination sequence numbers retain their places.
  const messages = new Map<string, ClientItem[]>();
  for (const item of merged) {
    if (item.kind !== 'assistant' || !item.msgId || item.blockIndex === undefined) continue;
    const group = messages.get(item.msgId);
    if (group) group.push(item);
    else messages.set(item.msgId, [item]);
  }
  for (const group of messages.values()) group.sort((a, b) => a.blockIndex! - b.blockIndex!);
  const offsets = new Map<string, number>();
  return merged.map((item) => {
    if (item.kind !== 'assistant' || !item.msgId || item.blockIndex === undefined) return item;
    const offset = offsets.get(item.msgId) || 0;
    offsets.set(item.msgId, offset + 1);
    return messages.get(item.msgId)![offset];
  });
}

/** Stable across live text becoming a completed item with a server-assigned UUID. */
export function displayItemKey(item: ClientItem): string {
  if (item.itemId) return `item:${item.itemId}`;
  return item.msgId && item.blockIndex !== undefined ? `block:${item.msgId}:${item.blockIndex}` : `${item.uuid}:${item.seq}`;
}

/** Dispatch errors belong to this send, independently of the previous turn's result. */
export function visibleRunnerError(runner: RunnerState | null, historyError?: Pick<ClientItem, 'text' | 'msgId'>): string | undefined {
  if (!runner?.error || runner.status === 'error') return undefined;
  const sameTurn = Boolean(historyError?.msgId && historyError.msgId === runner.stream?.msgId);
  const settledError = !runner.stream && runner.status === 'idle' && !runner.queued?.length && runner.lastResult?.isError && !runner.lastResult.interrupted && runner.lastResult.errors?.includes(historyError?.text || '');
  if ((sameTurn || settledError) && runner.error === historyError?.text) return undefined;
  return runner.error;
}
