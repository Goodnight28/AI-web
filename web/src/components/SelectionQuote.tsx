import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  computePopoverPosition,
  extractAgentSelection,
  quotePreviewLine,
  type PopoverPosition,
} from '../lib/quotes';
import { IconReply, IconX } from './icons';

export interface ActiveSelectionQuote {
  text: string;
  position: PopoverPosition | null;
  /** On coarse/touch pointers we dock above the composer instead of fighting iOS/Android callout bars. */
  docked: boolean;
}

const DEFAULT_POPOVER_SIZE = { width: 122, height: 34 };
const TOUCH_MOUSE_GUARD_MS = 800;

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

/**
 * Watches browser text selections inside agent responses (`root` = `.chat-body`)
 * and returns either a floating desktop anchor or a touch-friendly docked prompt.
 */
export function useSelectionQuote(
  root: HTMLElement | null,
  resetKey: string,
  disabled = false,
) {
  const [active, setActive] = useState<ActiveSelectionQuote | null>(null);
  const activeRef = useRef<ActiveSelectionQuote | null>(null);
  activeRef.current = active;

  const popoverRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef(DEFAULT_POPOVER_SIZE);
  const draggingRef = useRef(false);
  const lastTouchRef = useRef(false);
  const lastTouchAtRef = useRef(-Infinity);
  const suppressClearRef = useRef(false);
  const suppressTimerRef = useRef<number>(0);

  const clearSuppress = useCallback(() => {
    window.clearTimeout(suppressTimerRef.current);
    suppressClearRef.current = false;
  }, []);

  /** Keeps the quote button alive during tap/click even if the browser collapses selection on touchstart. */
  const beginAction = useCallback(() => {
    suppressClearRef.current = true;
    window.clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClearRef.current = false;
    }, 450);
  }, []);

  const dismiss = useCallback((clearNativeSelection = false) => {
    clearSuppress();
    setActive(null);
    if (clearNativeSelection) {
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* ignore detached range errors */
      }
    }
  }, [clearSuppress]);

  const syncSelection = useCallback(() => {
    if (!root || disabled) {
      setActive(null);
      return;
    }
    const extracted = extractAgentSelection(window.getSelection(), root);
    if (!extracted) {
      setActive(null);
      return;
    }
    const docked = lastTouchRef.current || isCoarsePointer();
    if (docked) {
      setActive((prev) => (prev && prev.docked && prev.text === extracted.text ? prev : { text: extracted.text, position: null, docked: true }));
      return;
    }
    const bounds = root.getBoundingClientRect();
    const pos = computePopoverPosition(extracted.rect, bounds, sizeRef.current, extracted.anchorRect);
    setActive((prev) => {
      if (
        prev &&
        !prev.docked &&
        prev.text === extracted.text &&
        prev.position?.x === pos?.x &&
        prev.position?.y === pos?.y &&
        prev.position?.placement === pos?.placement
      ) {
        return prev;
      }
      return { text: extracted.text, position: pos, docked: false };
    });
  }, [root, disabled]);

  // Re-measure the actual popover box once rendered so horizontal clamping stays exact.
  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el || !active || active.docked || !active.position) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const changed = Math.abs(rect.width - sizeRef.current.width) > 1 || Math.abs(rect.height - sizeRef.current.height) > 1;
      sizeRef.current = { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
      if (changed) syncSelection();
    }
  }, [active, syncSelection]);

  // Reset when navigating to another chat or entering an incompatible mode (e.g. goal editing).
  useEffect(() => {
    dismiss(false);
  }, [resetKey, disabled, dismiss]);

  useEffect(() => () => window.clearTimeout(suppressTimerRef.current), []);

  useEffect(() => {
    if (!root || disabled) return;
    let frame = 0;
    let debounce = 0;

    const scheduleSync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        syncSelection();
      });
    };

    const onTouchStart = () => {
      lastTouchRef.current = true;
      lastTouchAtRef.current = performance.now();
    };

    const onRootMouseDown = (e: MouseEvent) => {
      if (performance.now() - lastTouchAtRef.current < TOUCH_MOUSE_GUARD_MS) return;
      if (e.target instanceof Element && e.target.closest('.quote-popover, .quote-selection-bar')) return;
      lastTouchRef.current = false;
      draggingRef.current = true;
      if (activeRef.current) setActive(null);
    };

    const onWindowMouseDown = (e: MouseEvent) => {
      if (performance.now() - lastTouchAtRef.current < TOUCH_MOUSE_GUARD_MS) return;
      if (e.target instanceof Element && e.target.closest('.quote-popover, .quote-selection-bar')) return;
      if (e.target instanceof Node && root.contains(e.target)) return;
      if (activeRef.current) setActive(null);
    };

    const onMouseUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      if (suppressClearRef.current) return;
      scheduleSync();
    };

    const onSelectionChange = () => {
      if (suppressClearRef.current || draggingRef.current) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        window.clearTimeout(debounce);
        if (activeRef.current) setActive(null);
        return;
      }
      window.clearTimeout(debounce);
      debounce = window.setTimeout(scheduleSync, 60);
    };

    const onScrollOrResize = () => {
      if (!activeRef.current) return;
      scheduleSync();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeRef.current) {
        dismiss(false);
      }
    };

    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('mousedown', onRootMouseDown);
    // Capture scroll events from `.chat-scroller` and inner scrollable code/table blocks.
    root.addEventListener('scroll', onScrollOrResize, { capture: true, passive: true });
    window.addEventListener('mousedown', onWindowMouseDown);
    window.addEventListener('mouseup', onMouseUp);
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(debounce);
      root.removeEventListener('touchstart', onTouchStart);
      root.removeEventListener('mousedown', onRootMouseDown);
      root.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('mousedown', onWindowMouseDown);
      window.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [root, disabled, syncSelection, dismiss]);

  return { active, popoverRef, beginAction, dismiss };
}

export function SelectionQuotePopover({
  active,
  popoverRef,
  onBeginAction,
  onApply,
}: {
  active: ActiveSelectionQuote | null;
  popoverRef: React.RefObject<HTMLDivElement>;
  onBeginAction: () => void;
  onApply: () => void;
}) {
  if (!active || active.docked || !active.position) return null;
  return (
    <div
      ref={popoverRef}
      className={`quote-popover quote-popover-${active.position.placement}`}
      style={{ left: active.position.x, top: active.position.y }}
      role="toolbar"
      aria-label="Действия с выделенным текстом"
    >
      <button
        type="button"
        className="quote-popover-btn"
        onMouseDown={(e) => {
          e.preventDefault();
          onBeginAction();
        }}
        onClick={onApply}
        aria-label="Цитировать выделенный текст"
        title="Ответить на выделенный фрагмент"
      >
        <IconReply size={14} />
        <span>Цитировать</span>
      </button>
    </div>
  );
}

export function SelectionQuoteBar({
  active,
  onBeginAction,
  onApply,
  onDismiss,
}: {
  active: ActiveSelectionQuote | null;
  onBeginAction: () => void;
  onApply: () => void;
  onDismiss: () => void;
}) {
  if (!active || !active.docked) return null;
  return (
    <div className="quote-selection-bar" role="region" aria-label="Цитирование выделенного фрагмента">
      <button
        type="button"
        className="quote-selection-apply"
        onTouchStart={onBeginAction}
        onMouseDown={(e) => {
          e.preventDefault();
          onBeginAction();
        }}
        onClick={onApply}
        aria-label="Цитировать выделенный текст"
      >
        <span className="quote-selection-icon" aria-hidden="true">
          <IconReply size={15} />
        </span>
        <span className="quote-selection-copy">
          <span className="quote-selection-title">Цитировать выделенное</span>
          <span className="quote-selection-preview ellipsis">{quotePreviewLine(active.text, 120)}</span>
        </span>
      </button>
      <button
        type="button"
        className="icon-btn tiny quote-selection-dismiss"
        onTouchStart={onBeginAction}
        onMouseDown={(e) => {
          e.preventDefault();
          onBeginAction();
        }}
        onClick={onDismiss}
        aria-label="Скрыть панель цитирования"
        title="Скрыть"
      >
        <IconX size={14} />
      </button>
    </div>
  );
}
