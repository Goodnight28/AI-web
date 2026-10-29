import { useEffect, useRef, useState, type DragEvent as ReactDragEvent, type RefObject, type TouchEvent as ReactTouchEvent } from 'react';
import { nameOf, parentOf } from './files';

const MIME = 'application/x-cw-files';
const HOLD_MS = 380;
const MOVE_TOLERANCE = 9;

interface Options {
  directory: string;
  selected: string[];
  disabled: boolean;
  list: RefObject<HTMLDivElement>;
  onDrop: (paths: string[], destination: string) => void;
}

interface Drag {
  paths: string[];
  touch: boolean;
  x: number;
  y: number;
  ghost: HTMLDivElement;
  target: HTMLElement | null;
}

/** Native mouse drag plus a touch hold. Touch listeners must be non-passive:
 * React's delegated touchmove cannot prevent Safari from scrolling mid-drag. */
export function useFileDrag(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const current = useRef<Drag | null>(null);
  const pending = useRef<{ id: number; x: number; y: number; path: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const frame = useRef(0);
  const suppressClickUntil = useRef(0);
  const [dragging, setDragging] = useState(false);

  function clearPending() {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  }

  function cancel() {
    clearPending();
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const d = current.current;
    if (d) {
      if (d.touch) suppressClickUntil.current = Date.now() + 650;
      d.target?.classList.remove('file-drop-active');
      d.ghost.remove();
    }
    current.current = null;
    setDragging(false);
  }

  function targetAt(x: number, y: number) {
    const d = current.current;
    if (!d) return;
    const candidate = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-file-drop]') || null;
    const destination = candidate?.dataset.fileDrop;
    const valid = !latest.current.disabled && destination && !d.paths.some((p) => destination === p || destination.startsWith(p + '/')) && !d.paths.every((p) => parentOf(p) === destination);
    const target = valid ? candidate : null;
    if (d.target !== target) {
      d.target?.classList.remove('file-drop-active');
      target?.classList.add('file-drop-active');
      d.target = target;
    }
    d.x = x;
    d.y = y;
    if (d.touch) {
      const left = Math.max(8, Math.min(x - 70, window.innerWidth - d.ghost.offsetWidth - 8));
      d.ghost.style.transform = `translate3d(${left}px, ${Math.max(8, y - 54)}px, 0)`;
    }
  }

  function autoScroll() {
    const d = current.current;
    const list = latest.current.list.current;
    if (!d?.touch || !list) return;
    const r = list.getBoundingClientRect();
    if (d.x >= r.left && d.x <= r.right && d.y >= r.top && d.y <= r.bottom) {
      const delta = d.y < r.top + 56 ? -Math.ceil((r.top + 56 - d.y) / 4) : d.y > r.bottom - 56 ? Math.ceil((d.y - r.bottom + 56) / 4) : 0;
      if (delta) {
        list.scrollTop += delta;
        targetAt(d.x, d.y);
      }
    }
    frame.current = requestAnimationFrame(autoScroll);
  }

  function begin(path: string, x: number, y: number, touch: boolean) {
    if (latest.current.disabled) return;
    const paths = latest.current.selected.includes(path) ? [...latest.current.selected] : [path];
    const ghost = document.createElement('div');
    ghost.className = 'files-drag-ghost';
    ghost.textContent = paths.length > 1 ? `Перенести: ${paths.length}` : nameOf(path);
    ghost.setAttribute('aria-hidden', 'true');
    if (!touch) ghost.style.left = '-9999px';
    document.body.appendChild(ghost);
    current.current = { paths, touch, x, y, ghost, target: null };
    setDragging(true);
    targetAt(x, y);
    if (touch) frame.current = requestAnimationFrame(autoScroll);
  }

  function finish() {
    const d = current.current;
    const destination = d?.target?.dataset.fileDrop;
    const paths = d?.paths;
    cancel();
    if (destination && paths && !latest.current.disabled) latest.current.onDrop(paths, destination);
  }

  useEffect(() => {
    const move = (e: TouchEvent) => {
      const p = pending.current;
      const d = current.current;
      if (!p && !d?.touch) return;
      if (e.touches.length !== 1) { cancel(); return; }
      const t = e.touches[0];
      if (d?.touch) {
        if (!e.cancelable) { cancel(); return; }
        e.preventDefault();
        targetAt(t.clientX, t.clientY);
      } else if (p && Math.hypot(t.clientX - p.x, t.clientY - p.y) > MOVE_TOLERANCE) {
        // A swipe belongs to the browser until the hold activates a drag.
        clearPending();
      }
    };
    const end = (e: TouchEvent) => {
      if (current.current?.touch) {
        if (e.cancelable) e.preventDefault();
        const t = e.changedTouches[0];
        if (t) targetAt(t.clientX, t.clientY);
        finish();
      } else clearPending();
    };
    const touchCancel = () => cancel();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (current.current || pending.current)) { e.preventDefault(); cancel(); }
    };
    const click = (e: MouseEvent) => {
      if (e.detail && Date.now() < suppressClickUntil.current && (e.target as Element).closest('.files-page')) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    const visibility = () => { if (document.hidden) cancel(); };
    document.addEventListener('touchmove', move, { passive: false, capture: true });
    document.addEventListener('touchend', end, { passive: false, capture: true });
    document.addEventListener('touchcancel', touchCancel, true);
    document.addEventListener('keydown', key);
    document.addEventListener('click', click, true);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', touchCancel);
    return () => {
      cancel();
      document.removeEventListener('touchmove', move, true);
      document.removeEventListener('touchend', end, true);
      document.removeEventListener('touchcancel', touchCancel, true);
      document.removeEventListener('keydown', key);
      document.removeEventListener('click', click, true);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', touchCancel);
    };
  }, [options.directory]); // listeners read the latest selection and callbacks through the ref

  function touchStart(e: ReactTouchEvent, path: string) {
    if (latest.current.disabled || (e.target as Element).closest('button, input, a')) return;
    // iOS can otherwise start its own HTML drag after the hold and cancel the
    // touch stream. Mouse down restores native dragging for hybrid devices.
    (e.currentTarget as HTMLElement).draggable = false;
    cancel();
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const timer = setTimeout(() => {
      const p = pending.current;
      if (!p || latest.current.disabled) return;
      begin(p.path, p.x, p.y, true);
      // Leave the touch identifier available until touchend/cancel.
      navigator.vibrate?.(15);
    }, HOLD_MS);
    pending.current = { id: t.identifier, x: t.clientX, y: t.clientY, path, timer };
  }

  function dragStart(e: ReactDragEvent, path: string) {
    if (current.current?.touch) { e.preventDefault(); return; }
    if (latest.current.disabled || (e.target as Element).closest('button, input, a')) { e.preventDefault(); return; }
    cancel();
    begin(path, e.clientX, e.clientY, false);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(MIME, '1');
    if (current.current) e.dataTransfer.setDragImage(current.current.ghost, 12, 12);
  }

  function dragOver(e: ReactDragEvent): boolean {
    if (!current.current || !e.dataTransfer.types.includes(MIME)) return false;
    e.preventDefault();
    targetAt(e.clientX, e.clientY);
    e.dataTransfer.dropEffect = current.current.target ? 'move' : 'none';
    return true;
  }

  function drop(e: ReactDragEvent): boolean {
    if (!current.current || !e.dataTransfer.types.includes(MIME)) return false;
    e.preventDefault();
    targetAt(e.clientX, e.clientY);
    finish();
    return true;
  }

  return { dragging, touchStart, dragStart, dragOver, drop, cancel };
}
