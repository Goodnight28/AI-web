import { useState, useSyncExternalStore } from 'react';
import { uuid } from './format';

export interface DraftQuote {
  id: string;
  text: string;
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
}

export const MAX_QUOTES = 8;
export const MAX_QUOTE_CHARS = 8000;

const EMPTY_QUOTES: DraftQuote[] = [];
const STORAGE_PREFIX = 'quotes:';

const cache = new Map<string, DraftQuote[]>();
const listeners = new Map<string, Set<() => void>>();

const AGENT_OUTPUT_SELECTOR = '.row-assistant, .perm-card .plan-body';
const DISALLOWED_CONTAINER_SELECTOR =
  'input, textarea, select, [contenteditable], .composer-wrap, .quote-popover, .quote-selection-bar, .row-user, .to-bottom, .perm-actions';
const CHROME_ONLY_SELECTOR =
  '.assistant-head, .code-copy, .code-lang, .activity-head, .thinking-head, .tool-head, button';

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
 * Encodes attached quotes and the user's reply as standard Markdown blockquotes
 * so all engines (Claude, Codex, Gemini) and terminal sessions read them natively.
 */
export function composeQuotedMessage(quotes: readonly Pick<DraftQuote, 'text'>[], body: string): string {
  const cleanBody = body.trim();
  const blocks: string[] = [];
  for (const item of quotes) {
    const clean = normalizeQuoteText(item.text);
    if (!clean) continue;
    blocks.push(
      clean
        .split('\n')
        .map((line) => (line.length ? `> ${line}` : '>'))
        .join('\n'),
    );
  }
  if (!blocks.length) return cleanBody;
  const prefix = blocks.join('\n\n');
  return cleanBody ? `${prefix}\n\n${cleanBody}` : prefix;
}

/**
 * Extracts leading Markdown quote blocks from a user message for structured display.
 * Preserves lossless round-tripping with `composeQuotedMessage` without mis-parsing
 * ordinary text, shell redirects (`>>file`), or lazy single-newline continuations.
 */
export function splitMessageQuotes(text: string): { quotes: string[]; body: string } {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (!lines.length || !/^>(?: |$)/.test(lines[0])) {
    return { quotes: [], body: text };
  }

  const quotes: string[] = [];
  let i = 0;

  while (i < lines.length && /^>(?: |$)/.test(lines[i])) {
    const blockLines: string[] = [];
    while (i < lines.length && /^>(?: |$)/.test(lines[i])) {
      blockLines.push(lines[i].replace(/^> ?/, ''));
      i++;
    }
    const content = blockLines.join('\n');
    if (!content.trim()) return { quotes: [], body: text };
    quotes.push(content);

    // End of message right after quote(s) (e.g., quote + image attachment without extra text).
    if (i === lines.length) {
      return { quotes, body: '' };
    }
    // Must be followed by a blank line separating either the next quote block or the reply body.
    if (lines[i] !== '') {
      return { quotes: [], body: text };
    }
    while (i < lines.length && lines[i] === '') i++;
    if (i === lines.length) {
      return { quotes, body: '' };
    }
  }

  if (!quotes.length) return { quotes: [], body: text };
  return { quotes, body: lines.slice(i).join('\n') };
}

/**
 * Computes the floating quote button position relative to `bounds` (`.chat-body`),
 * preferring above the selection, flipping below when near the top, and clamping
 * horizontally inside the chat column. Returns null when scrolled out of view.
 */
export function computePopoverPosition(
  selectionRect: RectLike,
  bounds: Pick<RectLike, 'top' | 'bottom' | 'left' | 'right'>,
  popoverSize: { width: number; height: number },
  anchorRect: RectLike = selectionRect,
  opts: { gap?: number; pad?: number } = {},
): PopoverPosition | null {
  const gap = opts.gap ?? 8;
  const pad = opts.pad ?? 10;
  if (selectionRect.width <= 0 && selectionRect.height <= 0) return null;
  if (selectionRect.bottom < bounds.top || selectionRect.top > bounds.bottom) return null;

  const visTop = Math.max(selectionRect.top, bounds.top);
  const visBottom = Math.min(selectionRect.bottom, bounds.bottom);

  let top = visTop - popoverSize.height - gap;
  let placement: PopoverPosition['placement'] = 'above';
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

/**
 * Inspects the active browser Selection inside `root` (`.chat-body`).
 * Returns normalized quoted text and selection geometry only when the selection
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

  return { text, rect, anchorRect };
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
        valid.push({ id: entry.id, text: entry.text });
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

export function addDraftQuote(
  key: string | undefined,
  rawText: string,
): { status: 'added' | 'duplicate' | 'limit' | 'empty'; quote?: DraftQuote } {
  const text = normalizeQuoteText(rawText);
  if (!text) return { status: 'empty' };
  const current = readDraftQuotes(key);
  const existing = current.find((q) => q.text === text);
  if (existing) return { status: 'duplicate', quote: existing };
  if (current.length >= MAX_QUOTES) return { status: 'limit' };
  const quote: DraftQuote = { id: uuid(), text };
  writeDraftQuotes(key, [...current, quote]);
  return { status: 'added', quote };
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

  function add(rawText: string): { status: 'added' | 'duplicate' | 'limit' | 'empty'; quote?: DraftQuote } {
    if (key) return addDraftQuote(key, rawText);
    const text = normalizeQuoteText(rawText);
    if (!text) return { status: 'empty' };
    const existing = local.find((q) => q.text === text);
    if (existing) return { status: 'duplicate', quote: existing };
    if (local.length >= MAX_QUOTES) return { status: 'limit' };
    const quote: DraftQuote = { id: uuid(), text };
    setLocal((prev) => [...prev, quote]);
    return { status: 'added', quote };
  }

  function remove(quoteId: string) {
    if (key) removeDraftQuote(key, quoteId);
    else setLocal((prev) => prev.filter((q) => q.id !== quoteId));
  }

  function clear() {
    if (key) clearDraftQuotes(key);
    else setLocal(EMPTY_QUOTES);
  }

  return { quotes, add, remove, clear };
}
