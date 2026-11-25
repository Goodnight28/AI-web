import type { ClientItem, RunnerState, StreamBlock, StreamSnapshot } from './types';

function itemText(it: ClientItem): string | undefined {
  if (it.command) return it.command.name === '!' ? `!${it.command.args}` : `/${it.command.name} ${it.command.args}`.trim();
  return it.text?.trim();
}

export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

const PARTIAL_INPUT_KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'path', 'url', 'query', 'description', 'prompt', 'skill', 'name'] as const;

/** Best-effort preview of tool arguments while Claude streams partial JSON (`input_json_delta`). */
export function parsePartialToolInput(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* still streaming partial JSON */
  }
  const out: Record<string, unknown> = {};
  for (const key of PARTIAL_INPUT_KEYS) {
    const match = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`).exec(trimmed);
    if (!match) continue;
    const rawVal = match[1];
    try {
      out[key] = JSON.parse(`"${rawVal.replace(/\\$/, '')}"`);
    } catch {
      out[key] = rawVal;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function isLiveStreamBlock(b: StreamBlock): boolean {
  if (b.type === 'text') return Boolean(b.text);
  if (b.type === 'thinking') return Boolean(b.text.trim());
  return b.type === 'tool_use' || b.type === 'server_tool_use';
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

/** Only finalized history suppresses live blocks; thread/read can contain a growing prefix. */
export function persistedBlockIndices(items: ClientItem[], stream: StreamSnapshot | null): Set<number> {
  return new Set(persistedStreamItems(items, stream).keys());
}

function sameBlockType(savedType: string, streamType: string): boolean {
  return savedType === streamType || (savedType === 'tool_use' && streamType === 'server_tool_use');
}

function persistedStreamItems(items: ClientItem[], stream: StreamSnapshot | null): Map<number, ClientItem> {
  const matches = new Map<number, ClientItem>();
  if (!stream) return matches;
  const saved = items.filter((item) => !item.provisional && item.kind === 'assistant' && item.msgId === stream.msgId);
  const ids = new Map<string, ClientItem>();
  const toolIds = new Map<string, ClientItem>();
  for (const item of saved) {
    ids.set(item.itemId || item.uuid, item);
    for (const b of item.blocks ?? []) {
      if ((b.type === 'tool_use' || b.type === 'server_tool_use') && b.id) toolIds.set(b.id, item);
    }
  }
  const used = new Set<ClientItem>();
  for (const block of stream.blocks) {
    // Codex and Gemini item IDs (and Claude tool_use IDs) are stable across snapshot numbering;
    // legacy streams and Claude text/thinking blocks also fall back to exact text and blockIndex.
    const exactText = !block.itemId && (block.type === 'text' || block.type === 'thinking')
      ? saved.find((item) => !used.has(item) && item.blocks?.some((b) => b.type === block.type && b.text === block.text))
      : undefined;
    const matched = block.itemId
      ? (ids.get(block.itemId) || toolIds.get(block.itemId))
      : exactText || saved.find((item) =>
        !used.has(item) && item.blockIndex === block.i && item.blocks?.some((b) => sameBlockType(b.type, block.type)));
    if (matched) {
      matches.set(block.i, matched);
      used.add(matched);
    }
  }
  return matches;
}

/** Runner completion can precede the history update on the socket. Keep its live blocks
 * until finalized history can replace them without briefly collapsing the list. */
export function retainStream(previous: StreamSnapshot | null, incoming: StreamSnapshot | null, items: ClientItem[]): StreamSnapshot | null {
  if (incoming || !previous) return incoming;
  const persisted = persistedBlockIndices(items, previous);
  return previous.blocks.some((b) => isLiveStreamBlock(b) && !persisted.has(b.i)) ? (previous.ended ? previous : { ...previous, ended: true }) : null;
}

function liveItemFor(block: StreamBlock, stream: StreamSnapshot, seq: number): ClientItem {
  const base = {
    seq,
    uuid: `stream:${stream.msgId}:${block.i}`,
    itemId: block.itemId,
    kind: 'assistant' as const,
    msgId: stream.msgId,
    blockIndex: block.i,
    model: stream.model,
    effort: stream.effort,
  };
  if (block.type === 'text') {
    return { ...base, streaming: !stream.ended, blocks: [{ type: 'text', text: block.text }] };
  }
  if (block.type === 'thinking') {
    return { ...base, streaming: !stream.ended, blocks: [{ type: 'thinking', text: block.text }] };
  }
  const input = block.input !== undefined ? block.input : (block.inputJson ? parsePartialToolInput(block.text) : undefined);
  const liveOutput = !block.inputJson && block.text ? stripAnsi(block.text) : undefined;
  const done = block.status === 'completed' || block.status === 'failed';
  return {
    ...base,
    streaming: !stream.ended && !done,
    blocks: [{
      type: 'tool_use',
      id: block.itemId || `stream:${stream.msgId}:${block.i}`,
      name: block.name,
      input,
      ...(liveOutput ? { liveOutput } : {}),
      ...(block.status ? { status: block.status } : {}),
    }],
  };
}

/** Live text, thoughts and tool activity occupy the same ordered rows as their eventual history entries.
 * History arrives in completion order, which can differ from block start order in Codex and Gemini. */
export function displayItems(items: ClientItem[], stream: StreamSnapshot | null, windowStart = 0): ClientItem[] {
  const persisted = persistedStreamItems(items, stream);
  const liveOrder = new Map(Array.from(persisted, ([index, item]) => [item.uuid, index]));
  const shown = historyForStream(items, stream).map((item) => {
    const index = liveOrder.get(item.uuid);
    return index !== undefined && item.blockIndex !== index ? { ...item, blockIndex: index } : item;
  });
  // A long-running turn's snapshot contains earlier blocks too. Do not revive
  // blocks from older pages at the end of the current history window.
  let firstLiveIndex = -Infinity;
  if (windowStart > 0 && stream) {
    const saved = items.filter((item) => item.msgId === stream.msgId);
    const ids = new Set(saved.map((item) => item.itemId || item.uuid));
    for (const item of saved) for (const b of item.blocks ?? []) if (b.id) ids.add(b.id);
    const indices = new Set(saved.map((item) => item.blockIndex));
    const first = stream.blocks.find((block) => block.itemId ? ids.has(block.itemId) : indices.has(block.i));
    if (first) firstLiveIndex = first.i;
  }
  const seq = items.at(-1)?.seq ?? 0;
  const live: ClientItem[] = (stream?.blocks || [])
    .filter((b) => b.i >= firstLiveIndex && isLiveStreamBlock(b) && !persisted.has(b.i))
    .map((b) => liveItemFor(b, stream!, seq));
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

/** Stable across live blocks becoming completed items with server-assigned UUIDs. */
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
