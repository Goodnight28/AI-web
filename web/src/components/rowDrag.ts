import { useSyncExternalStore } from 'react';
import type { DropTarget } from '../lib/order';

// Dragging sidebar rows to reorder them: a group among groups, a chat among the chats of its group.
// The row floats under the pointer as a copy (the list is virtualized, the row itself may unmount);
// the rows it passes slide aside to open a gap where it lands, and the list scrolls near its edges.
// Rows carry data-drag-kind / -key / -index (position among the rows shown) / -group (chats),
// and must be direct children of the list's item wrappers: the wrapper gives a row's place without its slide.

export type DragItem = { kind: 'group'; key: string } | { kind: 'chat'; key: string; group: string };

/** What the list renders differently while a row is held. */
export interface DragView {
  item: DragItem;
  /** pulled past the threshold: being reordered, not just held */
  moving: boolean;
}

interface Host {
  /** the list's scroll container: rows are looked up inside it */
  scroller: () => HTMLElement | null;
  enabled: boolean;
  /** A drag ended: dropped at `target`, or put back (null). `top` is where the held row's top edge was, in viewport px. */
  onEnd: (item: DragItem, target: DropTarget | null, top: number) => void;
}

interface Drag {
  item: DragItem;
  /** the row's position among the rows shown */
  index: number;
  /** where the pointer holds the row, from its top edge */
  grab: number;
  /** how far the held row sits off the pointer: set when the list changed under it and could not scroll it back */
  shift: number;
  startY: number;
  y: number;
  ghost: HTMLElement;
  target: DropTarget | null;
  moving: boolean;
  frame: number;
  /** rows slid aside, to put back */
  slid: Set<HTMLElement>;
  off?: () => void;
}

const MOVE_PX = 6;
const EDGE_PX = 48;
const touchUI = typeof matchMedia !== 'undefined' && matchMedia('(hover: none)').matches;

let host: Host = { scroller: () => null, enabled: false, onEnd: () => {} };
let cur: Drag | null = null;
let view: DragView | null = null;
const subs = new Set<() => void>();

export function setDragHost(h: Host) {
  host = h;
  if (!h.enabled) cancelDrag();
}

const setView = (v: DragView | null) => {
  view = v;
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export const useDragView = () => useSyncExternalStore(subscribe, () => view);

/** Pointer position of the drag in progress, for keeping the held row under it as the list changes. */
export const dragPointer = () => (cur ? { y: cur.y, grab: cur.grab } : null);

/**
 * Stops the list scrolling under a touch drag. Safari only lets a touchmove be cancelled if a non-passive listener
 * was there before the touch began; on the list alone, so scrolling elsewhere never waits for it.
 */
export function holdScrollWhileDragging(list: HTMLElement) {
  const f = (e: TouchEvent) => cur && e.preventDefault();
  list.addEventListener('touchmove', f, { passive: false });
  return () => list.removeEventListener('touchmove', f);
}

// A drag that somehow missed its touchend must not linger: it would hold the list still until a reload.
if (touchUI) document.addEventListener('touchstart', () => cur && cancelDrag(), { capture: true, passive: true });
document.addEventListener('visibilitychange', () => document.hidden && cancelDrag());

/** After the list changed under the held row (groups folded), puts the floating copy back over the row. */
export function snapToHeld() {
  const d = cur;
  const el = d && [...(host.scroller()?.querySelectorAll<HTMLElement>(`[data-drag-kind="${d.item.kind}"]`) ?? [])].find((e) => e.dataset.dragKey === d.item.key);
  if (!d || !el) return;
  d.shift = el.getBoundingClientRect().top - (d.y - d.grab);
  d.ghost.style.top = `${d.y - d.grab + d.shift}px`;
}

function lift(item: DragItem, from: HTMLElement, y: number): boolean {
  const row = from.closest<HTMLElement>('[data-drag-key]');
  if (!row || !host.enabled || !host.scroller() || cur) return false;
  const r = row.getBoundingClientRect();
  const ghost = row.cloneNode(true) as HTMLElement;
  ghost.classList.add('drag-ghost');
  ghost.removeAttribute('data-drag-key');
  ghost.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
  document.body.append(ghost);
  cur = { item, index: Number(row.dataset.dragIndex), grab: y - r.top, shift: 0, startY: y, y, ghost, target: null, moving: false, frame: 0, slid: new Set() };
  document.documentElement.classList.add('row-dragging');
  setView({ item, moving: false });
  return true;
}

function moveTo(y: number) {
  const d = cur;
  if (!d) return;
  d.y = y;
  if (!d.moving) {
    if (Math.abs(y - d.startY) < MOVE_PX) return;
    d.moving = true;
    window.getSelection()?.removeAllRanges();
    setView({ item: d.item, moving: true });
    d.frame = requestAnimationFrame(tick);
  }
  d.ghost.style.top = `${y - d.grab + d.shift}px`;
}

/** Every frame: scroll near the edges, and re-aim, since rows move under a still pointer as the list scrolls or re-renders. */
function tick() {
  const d = cur;
  const s = host.scroller();
  if (!d || !s) return;
  const r = s.getBoundingClientRect();
  // By where the held row is, which is off the pointer by `shift`.
  const y = d.y + d.shift;
  const over = y < r.top + EDGE_PX ? y - (r.top + EDGE_PX) : y > r.bottom - EDGE_PX ? y - (r.bottom - EDGE_PX) : 0;
  if (over) s.scrollTop += Math.sign(over) * Math.min(18, Math.max(1, Math.round(Math.abs(over) / 3)));
  aim(d, s, r);
  d.frame = requestAnimationFrame(tick);
}

function aim(d: Drag, s: HTMLElement, box: DOMRect) {
  const rows = [...s.querySelectorAll<HTMLElement>(`[data-drag-kind="${d.item.kind}"]`)]
    .filter((el) => d.item.kind === 'group' || el.dataset.dragGroup === d.item.group)
    .map((el) => ({ el, key: el.dataset.dragKey!, index: Number(el.dataset.dragIndex), place: el.parentElement!.getBoundingClientRect() }))
    .sort((a, b) => a.index - b.index);
  if (!rows.length) return;
  // Chats arriving meanwhile move the held row down.
  const self = rows.find((r) => r.key === d.item.key);
  if (self) d.index = self.index;
  // Where the row would go, judged by where the rows are, not where they slid.
  const y = Math.max(box.top, Math.min(box.bottom, d.y + d.shift));
  const next = rows.find((r) => y < r.place.top + r.place.height / 2);
  const last = rows[rows.length - 1];
  const to = next ? next.index : last.index + 1;
  // Right above or below itself the row stays put.
  const stays = to === d.index || to === d.index + 1;
  d.target = stays ? null : next ? { key: next.key, after: false } : { key: last.key, after: true };
  // Rows between the held row and its new place slide over by one row, into the gap it leaves.
  const pair = rows.findIndex((r, i) => rows[i + 1]?.index === r.index + 1);
  const step = pair >= 0 ? rows[pair + 1].place.top - rows[pair].place.top : d.ghost.offsetHeight;
  for (const r of rows) {
    const by = stays || r.index === d.index ? 0 : d.index < r.index && r.index < to ? -step : to <= r.index && r.index < d.index ? step : 0;
    r.el.style.transform = by ? `translateY(${by}px)` : '';
    if (by) d.slid.add(r.el);
  }
}

/** Lets go of the row, dropping it or putting it back. Returns whether it was dragged: false means it was only held. */
function finish(commit: boolean): boolean {
  const d = cur;
  if (!d) return false;
  cur = null;
  cancelAnimationFrame(d.frame);
  d.off?.();
  d.ghost.remove();
  // Without the class rows snap back instead of sliding: the list re-renders in the new order before the next paint.
  document.documentElement.classList.remove('row-dragging');
  for (const el of d.slid) el.style.transform = '';
  if (d.moving) host.onEnd(d.item, commit ? d.target : null, d.y - d.grab + d.shift);
  setView(null);
  return d.moving;
}

const drop = () => finish(true);
export const cancelDrag = () => void finish(false);

/** Mouse: press on a row and pull it to drag. A press without pulling stays a click. */
export function dragByMouse(e: React.PointerEvent, item: DragItem) {
  if (e.pointerType !== 'mouse' || e.button !== 0 || (e.target as Element).closest('button, input, a')) return;
  const row = e.currentTarget as HTMLElement;
  const y0 = e.clientY;
  let lifted = false;
  const move = (ev: PointerEvent) => {
    if (!lifted) {
      if (Math.abs(ev.clientY - y0) < MOVE_PX) return;
      if (!lift(item, row, y0)) return off();
      lifted = true;
      cur!.off = off;
    }
    moveTo(ev.clientY);
  };
  const up = () => {
    off();
    if (lifted && drop()) {
      // The release would land as a click on the row and open it.
      const stop = (ev: Event) => ev.stopPropagation();
      window.addEventListener('click', stop, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', stop, true), 0);
    }
  };
  const cancel = () => {
    off();
    cancelDrag();
  };
  const key = (ev: KeyboardEvent) => ev.key === 'Escape' && cancel();
  const off = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('keydown', key);
}

/**
 * Touch: picks the row up after a long press. The rest of the gesture is followed on the touched node itself:
 * if the list unmounts the row meanwhile, its events no longer reach React. `onRelease` gets whether it was dragged.
 */
export function dragByTouch(item: DragItem, row: HTMLElement, target: EventTarget, y: number, onRelease: (moved: boolean) => void): boolean {
  if (!lift(item, row, y)) return false;
  const move = (e: Event) => {
    e.preventDefault();
    const t = (e as TouchEvent).touches[0];
    if (t) moveTo(t.clientY);
  };
  const end = () => onRelease(drop());
  target.addEventListener('touchmove', move, { passive: false });
  target.addEventListener('touchend', end);
  target.addEventListener('touchcancel', cancelDrag);
  cur!.off = () => {
    target.removeEventListener('touchmove', move);
    target.removeEventListener('touchend', end);
    target.removeEventListener('touchcancel', cancelDrag);
  };
  return true;
}
