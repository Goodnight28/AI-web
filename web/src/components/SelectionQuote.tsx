import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useDraft } from '../lib/drafts';
import {
  computePopoverPosition,
  extractAgentSelection,
  quotePreviewLine,
  readRangeGeometry,
  type PopoverPosition,
  type RectLike,
} from '../lib/quotes';
import { IconReply, IconSend, IconX } from './icons';

export interface ActiveSelectionQuote {
  text: string;
  mode: 'trigger' | 'comment';
  position: PopoverPosition | null;
  /** On coarse/touch pointers we dock above the composer instead of fighting iOS/Android callout bars. */
  docked: boolean;
}

const DEFAULT_TRIGGER_SIZE = { width: 122, height: 34 };
const DEFAULT_EDITOR_SIZE = { width: 380, height: 146 };
const TOUCH_MOUSE_GUARD_MS = 800;
const HIGHLIGHT_NAME = 'quote-draft';

const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const sendShortcutLabel = isMac ? '⌘↵' : 'Ctrl↵';
const sendShortcutTitle = isMac ? '⌘Enter' : 'Ctrl+Enter';

function isCoarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  );
}

function setDraftHighlight(range: Range | null) {
  try {
    const highlights = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
    const HighlightCtor = (globalThis as { Highlight?: new (...ranges: AbstractRange[]) => unknown }).Highlight;
    if (!highlights || !HighlightCtor) return;
    if (range) highlights.set(HIGHLIGHT_NAME, new HighlightCtor(range));
    else highlights.delete(HIGHLIGHT_NAME);
  } catch {
    /* CSS Custom Highlight API is progressive enhancement; ignore unsupported or detached ranges. */
  }
}

/**
 * Watches browser text selections inside agent responses (`root` = `.chat-body`),
 * renders a floating trigger (or touch-docked bar), and transitions into an inline
 * comment popover anchored right above the selected passage.
 */
export function useSelectionQuote(
  root: HTMLElement | null,
  resetKey: string,
  disabled = false,
) {
  const [active, setActive] = useState<ActiveSelectionQuote | null>(null);
  const activeRef = useRef<ActiveSelectionQuote | null>(null);
  activeRef.current = active;

  const [comment, setCommentState] = useState('');
  const commentRef = useRef('');
  const initialCommentRef = useRef('');

  const setComment = useCallback((value: string) => {
    commentRef.current = value;
    setCommentState(value);
  }, []);

  const popoverRef = useRef<HTMLDivElement>(null);
  const editorInputRef = useRef<HTMLTextAreaElement>(null);
  const triggerSizeRef = useRef(DEFAULT_TRIGGER_SIZE);
  const editorSizeRef = useRef(DEFAULT_EDITOR_SIZE);
  const rangeRef = useRef<Range | null>(null);
  const lastGeomRef = useRef<{ rect: RectLike; anchorRect: RectLike } | null>(null);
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

  const clearState = useCallback(() => {
    setDraftHighlight(null);
    rangeRef.current = null;
    lastGeomRef.current = null;
    initialCommentRef.current = '';
    commentRef.current = '';
    activeRef.current = null;
    setCommentState('');
    setActive(null);
  }, []);

  const dismiss = useCallback((clearNativeSelection = false) => {
    clearSuppress();
    clearState();
    if (clearNativeSelection) {
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* ignore detached range errors */
      }
    }
  }, [clearSuppress, clearState]);

  const computeEditorPos = useCallback(
    (fallback: PopoverPosition | null): PopoverPosition | null => {
      if (!root) return fallback;
      const fresh = readRangeGeometry(rangeRef.current, root);
      if (fresh) lastGeomRef.current = fresh;
      const geom = fresh ?? lastGeomRef.current;
      if (!geom) return fallback;
      const bounds = root.getBoundingClientRect();
      const size = {
        width: Math.min(editorSizeRef.current.width, Math.max(220, bounds.width - 20)),
        height: editorSizeRef.current.height,
      };
      return computePopoverPosition(geom.rect, bounds, size, geom.anchorRect, { pinOffscreen: true }) ?? fallback;
    },
    [root],
  );

  const repositionEditor = useCallback(() => {
    const cur = activeRef.current;
    if (!root || disabled || !cur || cur.mode !== 'comment' || cur.docked) return;
    const pos = computeEditorPos(cur.position);
    if (!pos) return;
    setActive((prev) => {
      if (
        !prev ||
        prev.mode !== 'comment' ||
        prev.docked ||
        (prev.position?.x === pos.x && prev.position?.y === pos.y && prev.position?.placement === pos.placement)
      ) {
        return prev;
      }
      return { ...prev, position: pos };
    });
  }, [root, disabled, computeEditorPos]);

  const syncSelection = useCallback(() => {
    if (!root || disabled) {
      clearState();
      return;
    }
    if (activeRef.current?.mode === 'comment') return;

    const extracted = extractAgentSelection(window.getSelection(), root);
    if (!extracted) {
      rangeRef.current = null;
      lastGeomRef.current = null;
      setActive(null);
      return;
    }
    rangeRef.current = extracted.range;
    lastGeomRef.current = { rect: extracted.rect, anchorRect: extracted.anchorRect };

    const docked = lastTouchRef.current || isCoarsePointer();
    if (docked) {
      setActive((prev) =>
        prev && prev.docked && prev.mode === 'trigger' && prev.text === extracted.text
          ? prev
          : { text: extracted.text, mode: 'trigger', position: null, docked: true },
      );
      return;
    }
    const bounds = root.getBoundingClientRect();
    const pos = computePopoverPosition(extracted.rect, bounds, triggerSizeRef.current, extracted.anchorRect);
    setActive((prev) => {
      if (
        prev &&
        !prev.docked &&
        prev.mode === 'trigger' &&
        prev.text === extracted.text &&
        prev.position?.x === pos?.x &&
        prev.position?.y === pos?.y &&
        prev.position?.placement === pos?.placement
      ) {
        return prev;
      }
      return { text: extracted.text, mode: 'trigger', position: pos, docked: false };
    });
  }, [root, disabled, clearState]);

  /** Transitions from the floating/docked quote trigger into the inline comment editor and focuses it synchronously. */
  const openComment = useCallback((initialComment = ''): boolean => {
    const cur = activeRef.current;
    if (!cur) return false;

    const nextPos = cur.docked ? null : computeEditorPos(cur.position);
    const next: ActiveSelectionQuote = { ...cur, mode: 'comment', position: nextPos };

    // Keep selectionchange ignored while clearing the native selection and opening the editor.
    suppressClearRef.current = true;
    activeRef.current = next;
    setDraftHighlight(rangeRef.current);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      /* ignore detached range errors */
    }

    flushSync(() => {
      initialCommentRef.current = initialComment;
      commentRef.current = initialComment;
      setCommentState(initialComment);
      setActive(next);
    });
    clearSuppress();

    const input = editorInputRef.current;
    if (input) {
      input.focus(cur.docked ? undefined : { preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }
    return true;
  }, [clearSuppress, computeEditorPos]);

  // Re-measure the rendered popover box (trigger pill or growing comment editor) so clamping and upward growth stay exact.
  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el || !active || active.docked || !active.position) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nextSize = { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
    if (active.mode === 'comment') {
      const prevSize = editorSizeRef.current;
      const changed = Math.abs(nextSize.width - prevSize.width) > 1 || Math.abs(nextSize.height - prevSize.height) > 1;
      editorSizeRef.current = nextSize;
      if (changed) repositionEditor();
    } else {
      const prevSize = triggerSizeRef.current;
      const changed = Math.abs(nextSize.width - prevSize.width) > 1 || Math.abs(nextSize.height - prevSize.height) > 1;
      triggerSizeRef.current = nextSize;
      if (changed) syncSelection();
    }
  }, [active, comment, syncSelection, repositionEditor]);

  // Reset when navigating to another chat or entering an incompatible mode (e.g. goal editing).
  useEffect(() => {
    dismiss(false);
  }, [resetKey, disabled, dismiss]);

  useEffect(() => () => {
    window.clearTimeout(suppressTimerRef.current);
    setDraftHighlight(null);
  }, []);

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

    const scheduleReposition = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        repositionEditor();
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
      const cur = activeRef.current;
      if (cur?.mode === 'comment') {
        // Keep an edited comment open against accidental outside clicks; close cleanly when untouched.
        if (commentRef.current !== initialCommentRef.current) return;
        clearState();
      } else if (cur) {
        setActive(null);
      }
      draggingRef.current = true;
    };

    const onWindowMouseDown = (e: MouseEvent) => {
      if (performance.now() - lastTouchAtRef.current < TOUCH_MOUSE_GUARD_MS) return;
      if (e.target instanceof Element && e.target.closest('.quote-popover, .quote-selection-bar')) return;
      if (e.target instanceof Node && root.contains(e.target)) return;
      const cur = activeRef.current;
      if (cur?.mode === 'comment') {
        if (commentRef.current !== initialCommentRef.current) return;
        clearState();
      } else if (cur) {
        setActive(null);
      }
    };

    const onMouseUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      if (suppressClearRef.current || activeRef.current?.mode === 'comment') return;
      scheduleSync();
    };

    const onSelectionChange = () => {
      if (suppressClearRef.current || draggingRef.current || activeRef.current?.mode === 'comment') return;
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
      const cur = activeRef.current;
      if (!cur) return;
      if (cur.mode === 'comment') scheduleReposition();
      else scheduleSync();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeRef.current) {
        e.preventDefault();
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
  }, [root, disabled, syncSelection, repositionEditor, dismiss, clearState]);

  return {
    active,
    comment,
    setComment,
    popoverRef,
    editorInputRef,
    beginAction,
    openComment,
    dismiss,
  };
}

function InlineQuoteEditor({
  quoteText,
  comment,
  onChangeComment,
  inputRef,
  docked,
  draftKey,
  hasOtherQuoteComments,
  sending,
  onSave,
  onQuickSend,
  onDismiss,
}: {
  quoteText: string;
  comment: string;
  onChangeComment: (value: string) => void;
  inputRef: React.RefObject<HTMLTextAreaElement>;
  docked: boolean;
  draftKey?: string;
  hasOtherQuoteComments: boolean;
  sending: boolean;
  onSave: () => void;
  onQuickSend: () => void;
  onDismiss: () => void;
}) {
  const [draftText] = useDraft(draftKey);
  const canQuickSend = Boolean(comment.trim() || hasOtherQuoteComments || draftText.trim());

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(el.scrollHeight, 120);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > 120 ? 'auto' : 'hidden';
  }, [comment, inputRef]);

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
      return;
    }
    if (e.key === 'Enter') {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        if (canQuickSend && !sending) onQuickSend();
        return;
      }
      if (!e.shiftKey && !docked) {
        e.preventDefault();
        if (!sending) onSave();
      }
    }
  }

  return (
    <>
      <div className="quote-editor-head" title={quoteText}>
        <span className="quote-editor-icon" aria-hidden="true">
          <IconReply size={13} />
        </span>
        <span className="quote-editor-excerpt">{quoteText}</span>
        <button
          type="button"
          className="icon-btn tiny quote-editor-close"
          disabled={sending}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onDismiss}
          aria-label="Отменить комментарий"
          title="Закрыть (Esc)"
        >
          <IconX size={13} />
        </button>
      </div>
      <textarea
        ref={inputRef}
        className="quote-editor-input"
        value={comment}
        disabled={sending}
        onChange={(e) => onChangeComment(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Комментарий к цитате…"
        aria-label="Комментарий к цитате"
        rows={1}
        spellCheck
      />
      <div className="quote-editor-foot">
        <div className="quote-editor-actions">
          <button
            type="button"
            className="quote-editor-save"
            disabled={sending}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onSave}
            title={docked ? 'Сохранить комментарий' : 'Сохранить комментарий и перейти в поле ввода (Enter)'}
          >
            <span>Сохранить</span>
            {!docked && <kbd>Enter</kbd>}
          </button>
          <button
            type="button"
            className="quote-editor-send"
            disabled={sending || !canQuickSend}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onQuickSend}
            title={docked ? 'Отправить сразу в чат' : `Отправить сразу в чат (${sendShortcutTitle})`}
            aria-label="Отправить сразу"
          >
            {sending ? <span className="spinner" /> : <IconSend size={13} />}
            <span>Отправить</span>
            {!docked && <kbd>{sendShortcutLabel}</kbd>}
          </button>
        </div>
      </div>
    </>
  );
}

export function SelectionQuotePopover({
  active,
  comment,
  onChangeComment,
  popoverRef,
  editorInputRef,
  draftKey,
  hasOtherQuoteComments,
  sending,
  onBeginAction,
  onOpenComment,
  onSave,
  onQuickSend,
  onDismiss,
}: {
  active: ActiveSelectionQuote | null;
  comment: string;
  onChangeComment: (value: string) => void;
  popoverRef: React.RefObject<HTMLDivElement>;
  editorInputRef: React.RefObject<HTMLTextAreaElement>;
  draftKey?: string;
  hasOtherQuoteComments: boolean;
  sending: boolean;
  onBeginAction: () => void;
  onOpenComment: () => void;
  onSave: () => void;
  onQuickSend: () => void;
  onDismiss: () => void;
}) {
  if (!active || active.docked || !active.position) return null;

  if (active.mode === 'comment') {
    return (
      <div
        ref={popoverRef}
        className={`quote-popover quote-popover-editor quote-popover-${active.position.placement}`}
        style={{ left: active.position.x, top: active.position.y }}
        role="dialog"
        aria-label="Комментарий к выделенному фрагменту"
      >
        <InlineQuoteEditor
          quoteText={active.text}
          comment={comment}
          onChangeComment={onChangeComment}
          inputRef={editorInputRef}
          docked={false}
          draftKey={draftKey}
          hasOtherQuoteComments={hasOtherQuoteComments}
          sending={sending}
          onSave={onSave}
          onQuickSend={onQuickSend}
          onDismiss={onDismiss}
        />
      </div>
    );
  }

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
        onClick={onOpenComment}
        aria-label="Цитировать выделенный текст"
        title="Добавить комментарий к выделенному фрагменту"
      >
        <IconReply size={14} />
        <span>Цитировать</span>
      </button>
    </div>
  );
}

export function SelectionQuoteBar({
  active,
  comment,
  onChangeComment,
  editorInputRef,
  draftKey,
  hasOtherQuoteComments,
  sending,
  onBeginAction,
  onOpenComment,
  onSave,
  onQuickSend,
  onDismiss,
}: {
  active: ActiveSelectionQuote | null;
  comment: string;
  onChangeComment: (value: string) => void;
  editorInputRef: React.RefObject<HTMLTextAreaElement>;
  draftKey?: string;
  hasOtherQuoteComments: boolean;
  sending: boolean;
  onBeginAction: () => void;
  onOpenComment: () => void;
  onSave: () => void;
  onQuickSend: () => void;
  onDismiss: () => void;
}) {
  if (!active || !active.docked) return null;

  if (active.mode === 'comment') {
    return (
      <div
        className="quote-selection-bar quote-selection-editor"
        role="dialog"
        aria-label="Комментарий к выделенному фрагменту"
      >
        <InlineQuoteEditor
          quoteText={active.text}
          comment={comment}
          onChangeComment={onChangeComment}
          inputRef={editorInputRef}
          docked
          draftKey={draftKey}
          hasOtherQuoteComments={hasOtherQuoteComments}
          sending={sending}
          onSave={onSave}
          onQuickSend={onQuickSend}
          onDismiss={onDismiss}
        />
      </div>
    );
  }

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
        onClick={onOpenComment}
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
