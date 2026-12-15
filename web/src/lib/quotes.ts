import { useState, useSyncExternalStore } from 'react';
import { uuid } from './format';

export interface DraftQuote {
  id: string;
  text: string;
  /** Optional comment specifically addressing this quoted excerpt. */
  comment?: string;
}

export interface MessageQuoteEntry {
  quote: string;
  comment: string;
}

export interface ParsedQuotedMessage {
  entries: MessageQuoteEntry[];
  quotes: string[];
  body: string;
}

export interface RectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface PopoverPosition {
  x: number;
  y: number;
  placement: 'above' | 'below' | 'inside';
}

export interface ExtractedSelection {
  text: string;
  rect: RectLike;
  anchorRect: RectLike;
  range: Range;
}

export const MAX_QUOTES = 8;
export const MAX_QUOTE_CHARS = 8000;

const EMPTY_QUOTES: DraftQuote[] = [];
const STORAGE_PREFIX = 'quotes:';

const cache = new Map<string, DraftQuote[]>();
const listeners = new Map<string, Set<() => void>>();

const AGENT_OUTPUT_SELECTOR = '.row-assistant, .perm-card .plan-body';
const DISALLOWED_CONTAINER_SELECTOR =
  'input, textarea, select, [contenteditable], .composer-wrap, .quote-popover, .quote-selection-bar, .row-user, .to-bottom, .perm-actions, .chat-term-drawer';
const CHROME_ONLY_SELECTOR =
  '.assistant-head, .code-actions, .code-run, .code-copy, .code-lang, .activity-head, .thinking-head, .tool-head, button';

/**
 * Cleans selected agent text for quoting: normalizes line endings & NBSP,
 * strips outer blank lines, dedents common leading indentation on multi-line
 * excerpts, collapses excessive blank lines, and caps extreme selections.
 */
export function normalizeQuoteText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
  const lines = normalized.split('\n').map((line) => line.replace(/[ \t]+$/, ''));

  let start = 0;
  while (start < lines.length && !lines[start].trim()) start++;
  let end = lines.length;
  while (end > start && !lines[end - 1].trim()) end--;
  if (start >= end) return '';

  const trimmed = lines.slice(start, end);
  let out: string;
  if (trimmed.length === 1) {
    out = trimmed[0].trim();
  } else {
    let minIndent = Infinity;
    for (const line of trimmed) {
      if (!line.trim()) continue;
      const match = /^[ \t]*/.exec(line);
      const indent = match ? match[0].length : 0;
      if (indent < minIndent) minIndent = indent;
    }
    const strip = Number.isFinite(minIndent) ? minIndent : 0;
    const dedented: string[] = [];
    let blankRun = 0;
    for (const line of trimmed) {
      if (!line.trim()) {
        blankRun++;
        if (blankRun <= 1) dedented.push('');
      } else {
        blankRun = 0;
        dedented.push(line.slice(strip));
      }
    }
    out = dedented.join('\n');
  }

  if (out.length > MAX_QUOTE_CHARS) {
    return out.slice(0, MAX_QUOTE_CHARS - 1).trimEnd() + '…';
  }
  return out;
}

/** Single-line summary for compact UI previews (selection bar, queue items). */
export function quotePreviewLine(text: string, max = 120): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

/**
 * Encodes attached quotes (with optional per-quote comments) and optional general reply text
 * as clean Markdown blockquotes so all engines (Claude, Codex, Gemini) and terminal sessions
 * read them natively.
 */
export function composeQuotedMessage(
  quotes: readonly Pick<DraftQuote, 'text' | 'comment'>[],
  body: string,
): string {
  const cleanBody = body.trim();
  const items: { quoteBlock: string; comment: string }[] = [];
  for (const item of quotes) {
    const clean = normalizeQuoteText(item.text);
    if (!clean) continue;
    const quoteBlock = clean
      .split('\n')
      .map((line) => (line.length ? `> ${line}` : '>'))
      .join('\n');
    const comment = (item.comment || '').replace(/\r\n?/g, '\n').trim();
    items.push({ quoteBlock, comment });
  }
  if (!items.length) return cleanBody;

  const hasPerQuoteComments = items.some((it) => it.comment.length > 0);
  const parts: string[] = [];
  for (const it of items) {
    parts.push(it.quoteBlock);
    if (it.comment) parts.push(it.comment);
  }
  const joined = parts.join('\n\n');
  if (!cleanBody) return joined;

  // Keep the concise `> quote\n\nreply` format for a single uncommented quote + reply.
  if (items.length === 1 && !hasPerQuoteComments) {
    return `${joined}\n\n${cleanBody}`;
  }
  // Separate a general closing message with a Markdown horizontal rule so it stays unambiguous
  // from the last quote's comment for both LLMs and the UI parser.
  return `${joined}\n\n---\n\n${cleanBody}`;
}

function readQuoteBlock(lines: string[], start: number): { content: string; next: number } | null {
  if (start >= lines.length || !/^>(?: |$)/.test(lines[start])) return null;
  const blockLines: string[] = [];
  let i = start;
  while (i < lines.length && /^>(?: |$)/.test(lines[i])) {
    blockLines.push(lines[i].replace(/^> ?/, ''));
    i++;
  }
  const content = blockLines.join('\n');
  if (!content.trim()) return null;
  // A quote block must end at EOF or a blank line (not a lazy single-newline continuation).
  if (i < lines.length && lines[i] !== '') return null;
  return { content, next: i };
}

function splitTrailingGeneralBody(lines: string[]): { comment: string; body: string } {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start++;
  while (end > start && lines[end - 1] === '') end--;
  const slice = lines.slice(start, end);
  if (!slice.length) return { comment: '', body: '' };

  // Case 1: immediately starts with `---` followed by blank line(s) and general body (no comment on last quote).
  if (slice[0] === '---' && slice.length >= 3 && slice[1] === '') {
    let bodyStart = 2;
    while (bodyStart < slice.length && slice[bodyStart] === '') bodyStart++;
    if (bodyStart < slice.length) {
      return { comment: '', body: slice.slice(bodyStart).join('\n') };
    }
  }

  // Case 2: comment text, blank line(s), `---`, blank line(s), then general body.
  for (let idx = slice.length - 2; idx >= 1; idx--) {
    if (slice[idx] !== '---') continue;
    if (slice[idx - 1] !== '' || slice[idx + 1] !== '') continue;
    let commentEnd = idx - 1;
    while (commentEnd > 0 && slice[commentEnd - 1] === '') commentEnd--;
    let bodyStart = idx + 2;
    while (bodyStart < slice.length && slice[bodyStart] === '') bodyStart++;
    if (commentEnd > 0 && bodyStart < slice.length) {
      return {
        comment: slice.slice(0, commentEnd).join('\n'),
        body: slice.slice(bodyStart).join('\n'),
      };
    }
  }

  return { comment: slice.join('\n'), body: '' };
}

/**
 * Extracts Markdown quote-and-comment blocks (plus optional trailing general body) from a user message.
 * Preserves lossless round-tripping with `composeQuotedMessage` without mis-parsing ordinary text,
 * shell redirects (`>>file`), or lazy single-newline continuations.
 */
export function splitMessageQuotes(text: string): ParsedQuotedMessage {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const first = readQuoteBlock(lines, 0);
  if (!first) {
    return { entries: [], quotes: [], body: text };
  }

  const rawEntries: { quote: string; trailingLines: string[] }[] = [];
  let i = 0;

  while (i < lines.length) {
    const block = readQuoteBlock(lines, i);
    if (!block) break;
    i = block.next;

    // Skip blank line separator(s) after the quote block.
    while (i < lines.length && lines[i] === '') i++;

    const trailingLines: string[] = [];
    while (i < lines.length) {
      // Check if a new quote block starts at the beginning of a paragraph (either right after the previous quote or after a blank line).
      const atParagraphBoundary = trailingLines.length === 0 || trailingLines[trailingLines.length - 1] === '';
      if (atParagraphBoundary && readQuoteBlock(lines, i)) {
        break;
      }
      trailingLines.push(lines[i]);
      i++;
    }

    rawEntries.push({ quote: block.content, trailingLines });
  }

  if (!rawEntries.length) return { entries: [], quotes: [], body: text };

  const entries: MessageQuoteEntry[] = [];
  let body = '';

  for (let idx = 0; idx < rawEntries.length; idx++) {
    const raw = rawEntries[idx];
    const isLast = idx === rawEntries.length - 1;
    if (isLast) {
      const split = splitTrailingGeneralBody(raw.trailingLines);
      entries.push({ quote: raw.quote, comment: split.comment });
      body = split.body;
    } else {
      let s = 0;
      let e = raw.trailingLines.length;
      while (s < e && raw.trailingLines[s] === '') s++;
      while (e > s && raw.trailingLines[e - 1] === '') e--;
      entries.push({ quote: raw.quote, comment: raw.trailingLines.slice(s, e).join('\n') });
    }
  }

  return {
    entries,
    quotes: entries.map((e) => e.quote),
    body,
  };
}

/**
 * Computes the floating quote popover position relative to `bounds` (`.chat-body`),
 * preferring above the selection, flipping below when near the top, and clamping
 * horizontally inside the chat column. Returns null when scrolled out of view
 * unless `opts.pinOffscreen` is enabled (used to keep an open comment editor visible).
 */
export function computePopoverPosition(
  selectionRect: RectLike,
  bounds: Pick<RectLike, 'top' | 'bottom' | 'left' | 'right'>,
  popoverSize: { width: number; height: number },
  anchorRect: RectLike = selectionRect,
  opts: { gap?: number; pad?: number; pinOffscreen?: boolean } = {},
): PopoverPosition | null {
  const gap = opts.gap ?? 8;
  const pad = opts.pad ?? 10;
  if (selectionRect.width <= 0 && selectionRect.height <= 0) return null;

  let top: number;
  let placement: PopoverPosition['placement'] = 'above';

  if (selectionRect.bottom < bounds.top) {
    if (!opts.pinOffscreen) return null;
    top = bounds.top + pad;
    placement = 'inside';
  } else if (selectionRect.top > bounds.bottom) {
    if (!opts.pinOffscreen) return null;
    top = Math.max(bounds.top + pad, bounds.bottom - popoverSize.height - pad);
    placement = 'inside';
  } else {
    const visTop = Math.max(selectionRect.top, bounds.top);
    const visBottom = Math.min(selectionRect.bottom, bounds.bottom);

    top = visTop - popoverSize.height - gap;
    if (top < bounds.top + pad) {
      const belowTop = visBottom + gap;
      if (belowTop + popoverSize.height <= bounds.bottom - pad) {
        top = belowTop;
        placement = 'below';
      } else {
        top = bounds.top + pad;
        placement = 'inside';
      }
    }
  }

  const refRect = anchorRect.width > 0 ? anchorRect : selectionRect;
  const centerX = (refRect.left + refRect.right) / 2;
  const minLeft = bounds.left + pad;
  const maxLeft = Math.max(minLeft, bounds.right - popoverSize.width - pad);
  const left = Math.min(Math.max(centerX - popoverSize.width / 2, minLeft), maxLeft);

  return {
    x: Math.round(left - bounds.left),
    y: Math.round(top - bounds.top),
    placement,
  };
}

// ---------- DOM selection inspection ----------

function nearestElement(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function deepestFirst(node: Node): Node {
  let cur = node;
  while (cur.firstChild) cur = cur.firstChild;
  return cur;
}

function deepestLast(node: Node): Node {
  let cur = node;
  while (cur.lastChild) cur = cur.lastChild;
  return cur;
}

/** Walks to the immediately preceding node in document order inside `limit`. */
function previousNode(node: Node, limit: Node): Node | null {
  let cur: Node | null = node;
  while (cur && cur !== limit) {
    if (cur.previousSibling) return deepestLast(cur.previousSibling);
    cur = cur.parentNode;
  }
  return null;
}

function effectiveStartElement(range: Range): Element | null {
  const { startContainer, startOffset } = range;
  if (startContainer.nodeType === 1 && startOffset < startContainer.childNodes.length) {
    return nearestElement(deepestFirst(startContainer.childNodes[startOffset]));
  }
  return nearestElement(startContainer);
}

function effectiveEndElement(range: Range, root: Node): Element | null {
  const { endContainer, endOffset } = range;
  if (endOffset > 0) {
    if (endContainer.nodeType === 1) {
      const idx = Math.min(endOffset - 1, endContainer.childNodes.length - 1);
      if (idx >= 0) return nearestElement(deepestLast(endContainer.childNodes[idx]));
    }
    return nearestElement(endContainer);
  }
  // Browsers often place the end of a triple-click or line-end drag at offset 0 of the next sibling.
  let prev = previousNode(endContainer, root);
  while (prev && prev !== range.startContainer && prev.nodeType === 3 && !(prev.textContent || '').trim()) {
    prev = previousNode(prev, root);
  }
  return nearestElement(prev ?? endContainer);
}

/** Reads viewport geometry of a connected DOM Range inside `root`, picking the first visible line for horizontal centering. */
export function readRangeGeometry(
  range: Range | null,
  root: HTMLElement | null,
): { rect: RectLike; anchorRect: RectLike } | null {
  if (!range || !root || range.collapsed) return null;
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  const rawRect = range.getBoundingClientRect();
  const rect: RectLike = {
    top: rawRect.top,
    bottom: rawRect.bottom,
    left: rawRect.left,
    right: rawRect.right,
    width: rawRect.width,
    height: rawRect.height,
  };
  if (rect.width <= 0 && rect.height <= 0) return null;

  const bounds = root.getBoundingClientRect();
  let anchorRect = rect;
  const clientRects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
  const firstVisible = clientRects.find((r) => r.bottom >= bounds.top && r.top <= bounds.bottom) ?? clientRects[0];
  if (firstVisible) {
    anchorRect = {
      top: firstVisible.top,
      bottom: firstVisible.bottom,
      left: firstVisible.left,
      right: firstVisible.right,
      width: firstVisible.width,
      height: firstVisible.height,
    };
  }

  return { rect, anchorRect };
}

/**
 * Inspects the active browser Selection inside `root` (`.chat-body`).
 * Returns normalized quoted text, selection geometry, and a cloned Range only when the selection
 * belongs strictly to agent output (not user bubbles, chrome, or form inputs).
 */
export function extractAgentSelection(selection: Selection | null, root: HTMLElement | null): ExtractedSelection | null {
  if (!selection || !root || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (range.collapsed) return null;

  const startEl = effectiveStartElement(range);
  const endEl = effectiveEndElement(range, root);
  if (!startEl || !endEl || !root.contains(startEl) || !root.contains(endEl)) return null;

  if (startEl.closest(DISALLOWED_CONTAINER_SELECTOR) || endEl.closest(DISALLOWED_CONTAINER_SELECTOR)) return null;

  const startAgent = startEl.closest(AGENT_OUTPUT_SELECTOR);
  const endAgent = endEl.closest(AGENT_OUTPUT_SELECTOR);
  if (!startAgent || !endAgent) return null;

  // Reject selections confined strictly to non-content UI chrome (e.g. header, copy button, disclosure button).
  const startChrome = startEl.closest(CHROME_ONLY_SELECTOR);
  const endChrome = endEl.closest(CHROME_ONLY_SELECTOR);
  if (startChrome && startChrome === endChrome) return null;

  // Reject selections spanning from one assistant turn across a user message into another assistant turn.
  if (startAgent !== endAgent) {
    for (const userRow of root.querySelectorAll('.row-user')) {
      const afterStart = Boolean(startEl.compareDocumentPosition(userRow) & 4 /* DOCUMENT_POSITION_FOLLOWING */);
      const beforeEnd = Boolean(userRow.compareDocumentPosition(endEl) & 4 /* DOCUMENT_POSITION_FOLLOWING */);
      if (afterStart && beforeEnd) return null;
    }
  }

  const text = normalizeQuoteText(selection.toString());
  if (!text) return null;

  const geom = readRangeGeometry(range, root);
  if (!geom) return null;

  return { text, rect: geom.rect, anchorRect: geom.anchorRect, range: range.cloneRange() };
}

// ---------- Per-chat draft quote store ----------

function storageKey(key?: string): string | undefined {
  return key ? `${STORAGE_PREFIX}${key}` : undefined;
}

function parseStoredQuotes(raw: string | null): DraftQuote[] {
  if (!raw) return EMPTY_QUOTES;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_QUOTES;
    const valid: DraftQuote[] = [];
    for (const entry of parsed) {
      if (entry && typeof entry.id === 'string' && typeof entry.text === 'string' && entry.text.trim()) {
        const comment = typeof entry.comment === 'string' && entry.comment ? entry.comment : undefined;
        valid.push(comment ? { id: entry.id, text: entry.text, comment } : { id: entry.id, text: entry.text });
        if (valid.length >= MAX_QUOTES) break;
      }
    }
    return valid.length ? valid : EMPTY_QUOTES;
  } catch {
    return EMPTY_QUOTES;
  }
}

export function readDraftQuotes(key?: string): DraftQuote[] {
  const sk = storageKey(key);
  if (!sk) return EMPTY_QUOTES;
  const hit = cache.get(sk);
  if (hit) return hit;
  try {
    const loaded = parseStoredQuotes(localStorage.getItem(sk));
    cache.set(sk, loaded);
    return loaded;
  } catch {
    return EMPTY_QUOTES;
  }
}

export function writeDraftQuotes(key: string | undefined, quotes: DraftQuote[]) {
  const sk = storageKey(key);
  if (!sk) return;
  const next = quotes.length ? quotes : EMPTY_QUOTES;
  cache.set(sk, next);
  try {
    if (next.length) localStorage.setItem(sk, JSON.stringify(next));
    else localStorage.removeItem(sk);
  } catch {
    /* Storage may be unavailable or full; in-memory cache still preserves draft quotes. */
  }
  listeners.get(sk)?.forEach((notify) => notify());
}

export type DraftQuoteMutationStatus = 'added' | 'updated' | 'duplicate' | 'limit' | 'empty';

function normalizeCommentForSave(comment?: string): string | undefined {
  if (comment === undefined) return undefined;
  const trimmed = comment.replace(/\r\n?/g, '\n').trim();
  return trimmed || undefined;
}

/**
 * Pure helper that adds a quote (with optional comment) or updates an existing duplicate quote's
 * comment when `comment` is explicitly provided. Used both by persistent draft storage and by
 * immediate quick-send so failed network requests leave saved drafts untouched.
 */
export function mergeDraftQuote(
  current: readonly DraftQuote[],
  rawText: string,
  comment?: string,
): { status: DraftQuoteMutationStatus; quotes: DraftQuote[]; quote?: DraftQuote } {
  const text = normalizeQuoteText(rawText);
  if (!text) return { status: 'empty', quotes: [...current] };
  const hasExplicitComment = comment !== undefined;
  const normalizedComment = normalizeCommentForSave(comment);
  const existing = current.find((q) => q.text === text);
  if (existing) {
    if (!hasExplicitComment || existing.comment === normalizedComment) {
      return { status: 'duplicate', quotes: [...current], quote: existing };
    }
    const updated: DraftQuote = normalizedComment
      ? { ...existing, comment: normalizedComment }
      : { id: existing.id, text: existing.text };
    return {
      status: 'updated',
      quotes: current.map((q) => (q.id === existing.id ? updated : q)),
      quote: updated,
    };
  }
  if (current.length >= MAX_QUOTES) return { status: 'limit', quotes: [...current] };
  const quote: DraftQuote = normalizedComment ? { id: uuid(), text, comment: normalizedComment } : { id: uuid(), text };
  return { status: 'added', quotes: [...current, quote], quote };
}

export function addDraftQuote(
  key: string | undefined,
  rawText: string,
  comment?: string,
): { status: DraftQuoteMutationStatus; quote?: DraftQuote } {
  const current = readDraftQuotes(key);
  const res = mergeDraftQuote(current, rawText, comment);
  if (res.status === 'added' || res.status === 'updated') {
    writeDraftQuotes(key, res.quotes);
  }
  return { status: res.status, quote: res.quote };
}

export function updateDraftQuoteComment(key: string | undefined, quoteId: string, comment: string) {
  const current = readDraftQuotes(key);
  let changed = false;
  const next = current.map((q) => {
    if (q.id !== quoteId) return q;
    const normalized = comment || undefined;
    if (q.comment === normalized) return q;
    changed = true;
    return normalized ? { ...q, comment: normalized } : { id: q.id, text: q.text };
  });
  if (changed) writeDraftQuotes(key, next);
}

export function removeDraftQuote(key: string | undefined, quoteId: string) {
  const current = readDraftQuotes(key);
  const next = current.filter((q) => q.id !== quoteId);
  if (next.length !== current.length) writeDraftQuotes(key, next);
}

export function clearDraftQuotes(key: string | undefined) {
  if (readDraftQuotes(key).length) writeDraftQuotes(key, EMPTY_QUOTES);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key) {
      if (!event.key.startsWith(STORAGE_PREFIX)) return;
      cache.delete(event.key);
      listeners.get(event.key)?.forEach((notify) => notify());
    } else {
      cache.clear();
      listeners.forEach((subs) => subs.forEach((notify) => notify()));
    }
  });
}

function subscribeQuotes(key: string | undefined, notify: () => void) {
  const sk = storageKey(key);
  if (!sk) return () => {};
  let subs = listeners.get(sk);
  if (!subs) listeners.set(sk, (subs = new Set()));
  subs.add(notify);
  return () => {
    subs.delete(notify);
    if (!subs.size) listeners.delete(sk);
  };
}

/** Reactive per-chat quote list, safe with useSyncExternalStore (stable snapshot refs). */
export function useDraftQuotes(key?: string) {
  const [local, setLocal] = useState<DraftQuote[]>(EMPTY_QUOTES);
  const stored = useSyncExternalStore(
    (notify) => subscribeQuotes(key, notify),
    () => readDraftQuotes(key),
  );
  const quotes = key ? stored : local;

  function add(rawText: string, comment?: string): { status: DraftQuoteMutationStatus; quote?: DraftQuote } {
    if (key) return addDraftQuote(key, rawText, comment);
    const res = mergeDraftQuote(local, rawText, comment);
    if (res.status === 'added' || res.status === 'updated') setLocal(res.quotes);
    return { status: res.status, quote: res.quote };
  }

  function updateComment(quoteId: string, comment: string) {
    if (key) updateDraftQuoteComment(key, quoteId, comment);
    else {
      setLocal((prev) =>
        prev.map((q) => {
          if (q.id !== quoteId) return q;
          const normalized = comment || undefined;
          return normalized ? { ...q, comment: normalized } : { id: q.id, text: q.text };
        }),
      );
    }
  }

  function remove(quoteId: string) {
    if (key) removeDraftQuote(key, quoteId);
    else setLocal((prev) => prev.filter((q) => q.id !== quoteId));
  }

  function clear() {
    if (key) clearDraftQuotes(key);
    else setLocal(EMPTY_QUOTES);
  }

  return { quotes, add, updateComment, remove, clear };
}
