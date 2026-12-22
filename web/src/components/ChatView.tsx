import { Suspense, forwardRef, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { api, ApiError } from '../lib/api';
import { encodeAttachments } from '../lib/attachments';
import { socket } from '../lib/ws';
import { patchSession, rememberCodexSettings, rememberGeminiSettings, toLocalTime, toServerTime, useStore } from '../lib/store';
import { readDraft, writeDraft } from '../lib/drafts';
import { navigate } from '../lib/router';
import { handoff, toast } from '../lib/toast';
import { copyWithToast } from '../lib/markdown';
import { displayItems, isPersisted, parsePartialToolInput, persistedBlockIndices, retainStream, visibleRunnerError } from '../lib/chatDisplay';
import { buildRows, firstRowIndex, type ChatRow } from '../lib/chatRows';
import { EngineContext, effortLevelsFor, findModel } from '../lib/engine';
import { chatEngine, ENGINE_NAMES, engineData, uuid as makeUuid } from '../lib/format';
import { useFileLinks } from '../lib/files';
import { usesComputerFiles } from '../lib/computers';
import { composeQuotedMessage, MAX_QUOTES, mergeDraftQuote, splitMessageQuotes, useDraftQuotes, type DraftQuote } from '../lib/quotes';
import { useChatFilePreview } from '../lib/useFilePreview';
import { useChatTerminal } from '../lib/useChatTerminal';
import type {
  ChatFile,
  ClientItem,
  Engine,
  InflightMessage,
  PermissionMode,
  RunnerState,
  SessionSettings,
  SlashCommand,
  StreamSnapshot,
  ToolResult,
  WindowResult,
} from '../lib/types';
import { MessageRow, UserMessageText } from './MessageRow';
import { CapacityBanner } from './CapacityBanner';
import { ActivityGroup } from './ActivityGroup';
import { SubagentsPanel } from './SubagentsPanel';
import { toolSummary } from './ToolCard';
import { Composer, LOCAL_COMMANDS } from './Composer';
import { ComputerPermissions } from './ComputerPermissions';
import { ComputerFilePreview } from './ComputerFilePreview';
import { ChatComputers } from './ChatComputers';
import { ChatFiles } from './ChatFiles';
import { QueuePanel } from './QueuePanel';
import { PermissionCard } from './PermissionCard';
import { useTeamSpace } from './TeamSpace';
import { ChatHeader } from './ChatHeader';
import { ContextMeter, ModelEffortPicker, ModePicker } from './ChatControls';
import { useMacModels } from '../lib/mac';
import { GoalStrip, useGoal } from './GoalControl';
import { SelectionQuoteBar, SelectionQuotePopover, useSelectionQuote } from './SelectionQuote';
import { IconChevron, IconDown, IconTerminal } from './icons';

const BASE = 10_000_000;
const PAGE = 80;

const FilePreviewPanel = lazy(() =>
  import('./FilePreviewPanel').catch((err) => {
    location.reload();
    throw err;
  }),
);
const ChatTerminalDrawer = lazy(() =>
  import('./ChatTerminalDrawer').catch((err) => {
    location.reload();
    throw err;
  }),
);

interface ChatData {
  items: ClientItem[];
  start: number;
  total: number;
  epoch: number;
  loaded: boolean;
  missing: boolean;
}

const EMPTY: ChatData = { items: [], start: 0, total: 0, epoch: 0, loaded: false, missing: false };

/** A message sent from here that is not in the transcript yet. */
interface PendingMsg {
  uuid: string;
  text: string;
  /** previews of our own attachments; messages known only from the server carry a count */
  images: string[];
  imageCount?: number;
  files?: (ChatFile | { name: string })[];
  /** server clock */
  at: number;
  /** the server accepted it */
  acked?: boolean;
}

const isBusy = (r: RunnerState | null | undefined) =>
  Boolean(r && (r.status === 'running' || r.status === 'requires_action' || r.status === 'starting'));

const MODE_ALIASES: Record<string, PermissionMode> = {
  bypass: 'bypassPermissions',
  bypasspermissions: 'bypassPermissions',
  yolo: 'bypassPermissions',
  default: 'default',
  ask: 'default',
  normal: 'default',
  acceptedits: 'acceptEdits',
  edits: 'acceptEdits',
  plan: 'plan',
  auto: 'auto',
};

// ---------------------------------------------------------------------
// Footer: optimistic messages, status and permission prompts. Both live text
// and persisted messages belong to the list above it.
// ---------------------------------------------------------------------

interface FooterCtx {
  positionInitialChat: () => () => void;
  sessionId: string;
  cwd?: string | null;
  pending: PendingMsg[];
  runner: RunnerState | null;
  missing: boolean;
  empty: boolean;
  hasOlder: boolean;
  /** what the agent is doing right now, for the status line */
  activity: string;
  /** toggle the active turn's collapsible thought/activity group directly from the status line */
  activeGroupOpen?: boolean;
  onToggleActiveGroup?: () => void;
  /** the history already ends with this failed turn's own error row (Codex: `<turnId>:end`) */
  turnErrorShown: boolean;
  turnErrorItem?: ClientItem;
  /** name of the engine behind this chat, for error notes */
  engineName: string;
  engine: Engine;
}

function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return <span className="muted">{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</span>;
}

function CapacityRetryStatus({ retry }: { retry: NonNullable<RunnerState['capacityRetry']> }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((toLocalTime(retry.retryAt) - Date.now()) / 1000));
  return <span className="status-text">Модель занята · повтор через {seconds} с · {retry.attempt}/6</span>;
}

const Footer = memo(function Footer({ context }: { context?: FooterCtx }) {
  const c = context!;
  const r = c.runner;
  const busy = r && (r.status === 'running' || r.status === 'starting');
  return (
    <div className="chat-footer">
      {c.empty && !c.pending.length && !busy && (
        <div className="empty-chat">{c.missing ? 'Чат создаётся…' : 'Сообщений пока нет'}</div>
      )}
      {c.pending.map((p) => (
        <div key={p.uuid} className="row row-user">
          <div className="user-bubble pending">
            {p.images.length > 0 && (
              <div className="user-images">
                {p.images.map((src, k) => <img key={k} src={src} alt="" />)}
              </div>
            )}
            <ChatFiles files={p.files} sessionId={c.sessionId} />
            {p.text && <UserMessageText text={p.text} />}
            <div className="row-time">
              {p.imageCount ? `${p.imageCount} изобр. · ` : ''}
              {p.acked ? 'отправлено' : 'отправляется…'}
            </div>
          </div>
        </div>
      ))}
      {r && r.pending.map((p) => <PermissionCard key={p.id} sessionId={c.sessionId} req={p} cwd={c.cwd} engine={c.engine} />)}
      <ComputerPermissions id={c.sessionId} cwd={c.cwd} engine={c.engine} />
      {r && (busy || r.status === 'requires_action' || r.compacting) && (
        <div className="status-line">
          {r.status === 'requires_action' && !r.compacting ? <span className="dot dot-warn" /> : <span className="spinner" />}
          {r.capacityRetry ? <CapacityRetryStatus retry={r.capacityRetry} /> : <>
            {c.onToggleActiveGroup ? (
              <button
                className={`status-toggle${c.activeGroupOpen ? ' open' : ''}`}
                onClick={c.onToggleActiveGroup}
                aria-expanded={Boolean(c.activeGroupOpen)}
              >
                <span className="status-text ellipsis">{c.activity}</span>
                <IconChevron size={11} className="chev" />
              </button>
            ) : (
              <span className="status-text ellipsis">{c.activity}</span>
            )}
            {busy && r.busySince && <Elapsed since={toLocalTime(r.busySince)} />}
          </>}
        </div>
      )}
      {r?.status === 'error' && <div className="system-note error">Процесс {c.engineName} завершился с ошибкой: {r.error}</div>}
      {r?.capacityRetry && !c.turnErrorShown && <CapacityBanner text="Модель временно занята." sessionId={c.sessionId} canContinue retryAt={r.capacityRetry.retryAt} turnId={r.lastResult?.turnId} />}
      {r?.lastResult?.isError && !r.lastResult.interrupted && r.status === 'idle' && !r.error && !c.turnErrorShown && (
        r.lastResult.capacityError ? <CapacityBanner text={r.lastResult.errors?.join('; ') || 'Модель временно занята.'} sessionId={c.sessionId} canContinue turnId={r.lastResult.turnId} /> : <div className="system-note error">
          Ход завершился с ошибкой ({r.lastResult.subtype}){r.lastResult.errors?.length ? `: ${r.lastResult.errors.join('; ')}` : ''}
        </div>
      )}
      {/* a failed steer or turn puts the message back in the queue with the reason */}
      {visibleRunnerError(r, c.turnErrorItem) && (
        <div className="system-note error">{visibleRunnerError(r, c.turnErrorItem)}</div>
      )}
      <div className="footer-spacer" />
    </div>
  );
});

// The parent owns initial positioning and loading visibility, including chats
// whose rows keep growing while an answer is streaming.
const List = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement> & { context?: FooterCtx }>(function List({ context, ...props }, ref) {
  useLayoutEffect(() => {
    return context?.positionInitialChat();
  }, [context?.positionInitialChat]);
  return <div {...props} ref={ref} className="chat-list" />;
});

const Scroller = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(function Scroller(props, ref) {
  return <div {...props} ref={ref} className="chat-scroller" />;
});

// Rounding each row compounds into a visible drift across a prepended page.
const measureChatRow = (row: HTMLElement) => row.getBoundingClientRect().height;

function rowContentInset(row: HTMLElement, itemId?: string): number {
  const item = itemId ? row.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(itemId)}"]`) : row;
  const content = item?.querySelector<HTMLElement>('.md, .user-bubble, .activity-head, .thinking-head, .tool-head') || item || row;
  return content.getBoundingClientRect().top - row.getBoundingClientRect().top;
}

const UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);

/**
 * Keeps the list pinned to the bottom while new output arrives, until the user scrolls up.
 * Position alone can't decide it: a stream re-checks "near the bottom" dozens of times a second
 * while a scroll gesture moves a few pixels per frame, so scrolling up while Claude wrote snapped
 * straight back. Only the user's own upward scroll lets go; reaching the bottom again sticks.
 * All pinning happens here: Virtuoso's followOutput judges "at bottom" by position and races it.
 */
function useStickToBottom() {
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  /** a finger or mouse button is down on the list: don't move it from under the user */
  const held = useRef(false);
  const scroller = useRef<HTMLElement | null>(null);
  const detach = useRef<(() => void) | null>(null);

  const pin = useCallback(() => {
    const el = scroller.current;
    if (el && stick.current && !held.current) {
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    }
  }, []);

  const scrollerRef = useCallback(
    (node: HTMLElement | Window | null) => {
      const el = node instanceof HTMLElement ? node : null;
      if (el === scroller.current) return;
      detach.current?.();
      detach.current = null;
      scroller.current = el;
      held.current = false;
      if (!el) return;

      let lastTop = el.scrollTop;
      let inputAt = -Infinity;
      let touchStart: { x: number; y: number } | null = null;
      const mark = () => (inputAt = performance.now());
      // Let go before the smooth-scroll animation starts: a pin in between would cancel it.
      const onWheel = (e: WheelEvent) => {
        mark();
        if (e.deltaY < 0 && !e.ctrlKey && el.scrollTop > 0) stick.current = false;
      };
      const onKey = (e: KeyboardEvent) => {
        if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return;
        mark();
        if (UP_KEYS.has(e.key) && el.scrollTop > 0) stick.current = false;
      };
      const release = (e: Event) => {
        if ((e as TouchEvent).touches?.length) return;
        touchStart = null;
        e.target?.removeEventListener('touchmove', onTouchMove);
        e.target?.removeEventListener('touchend', release);
        e.target?.removeEventListener('touchcancel', release);
        held.current = false;
        mark();
        pin();
      };
      const onTouchMove = (e: Event) => {
        const touch = (e as TouchEvent).touches[0];
        if (!touch || !touchStart) return;
        const dx = touch.clientX - touchStart.x;
        const dy = touch.clientY - touchStart.y;
        // A touch can end before WebKit delivers its scroll event. Release the
        // bottom lock as soon as the reader starts dragging towards older text.
        if (dy > 8 && dy > Math.abs(dx) && el.scrollTop > 0) stick.current = false;
      };
      const hold = (e: Event) => {
        held.current = true;
        // Touch events stay with the touchstart target, and a row scrolled out of view is
        // unmounted: its touchend no longer bubbles up to window.
        if (e.type !== 'touchstart') return;
        const touch = (e as TouchEvent).touches[0];
        touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
        e.target?.addEventListener('touchmove', onTouchMove, { passive: true });
        e.target?.addEventListener('touchend', release);
        e.target?.addEventListener('touchcancel', release);
      };
      const onScroll = () => {
        const top = el.scrollTop;
        const gap = el.scrollHeight - el.clientHeight - top;
        const byUser = held.current || performance.now() - inputAt < 500;
        if (top < lastTop) {
          // Clamps (content shrank, viewport grew) and the iOS bounce-back also move up, but end at the bottom.
          if (byUser && gap > 2) stick.current = false;
        } else if (gap <= 2 || (byUser && top > lastTop && gap <= 80)) {
          stick.current = true;
        }
        lastTop = top;
        // Only an actual reading position above the tail needs the button.
        // Estimated list heights can briefly report "not at bottom" while pinned.
        setAtBottom(stick.current || gap <= 120);
      };
      // The viewport shrinks under the keyboard or a growing composer.
      const resize = new ResizeObserver(pin);
      resize.observe(el);
      const passive = { passive: true };
      el.addEventListener('scroll', onScroll, passive);
      el.addEventListener('wheel', onWheel, passive);
      el.addEventListener('keydown', onKey);
      el.addEventListener('touchstart', hold, passive);
      el.addEventListener('mousedown', hold);
      window.addEventListener('mouseup', release);
      detach.current = () => {
        resize.disconnect();
        el.removeEventListener('scroll', onScroll);
        el.removeEventListener('wheel', onWheel);
        el.removeEventListener('keydown', onKey);
        el.removeEventListener('touchstart', hold);
        el.removeEventListener('mousedown', hold);
        window.removeEventListener('mouseup', release);
      };
    },
    [pin],
  );

  return { stick, pin, scroller, scrollerRef, atBottom };
}

// ---------------------------------------------------------------------

export function ChatView({ id, onMenu }: { id: string; onMenu: () => void }) {
  const session = useStore((s) => s.sessions.get(id));
  const { project, archiveChat } = useTeamSpace();
  const shared = project?.chats.find(c => c.localId === id);
  function fork() {
    navigate(shared ? '/team/new?from=' + shared.id : '/new?from=' + id);
  }
  const boot = useStore((s) => s.bootstrap);
  const mac = session?.target === 'mac';
  const macModels = useMacModels(mac);
  const [data, setData] = useState<ChatData>(EMPTY);
  const dataRef = useRef<ChatData>(EMPTY);
  const results = useRef(new Map<string, ToolResult>());
  const [resultsVersion, setResultsVersion] = useState(0);
  const [runner, setRunner] = useState<RunnerState | null>(null);
  const [stream, setStream] = useState<StreamSnapshot | null>(null);
  const [settings, setSettings] = useState<SessionSettings>({});
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [pending, setPending] = useState<PendingMsg[]>([]);
  const [commandList, setCommandList] = useState<{ key: string; commands: SlashCommand[] }>();
  const [positioned, setPositioned] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const virtuoso = useRef<VirtuosoHandle>(null);
  const { stick, pin, scroller, scrollerRef, atBottom } = useStickToBottom();
  useLayoutEffect(() => {
    if (positioned) pin();
  }, [positioned, pin]);
  const positionInitialChat = useCallback(() => {
    let frame = 0;
    let resize: ResizeObserver | undefined;
    let previousBottom: number | undefined;
    let stableFrames = 0;
    let fillingHistory = false;
    let historyExhausted = false;
    const check = () => {
      pin();
      const el = scroller.current;
      if (el) {
        const list = el.querySelector('.chat-list');
        if (!resize && list) {
          // Pin before paint when live text or footer prompts change height;
          // Virtuoso's height notification can arrive on the next frame.
          resize = new ResizeObserver(pin);
          resize.observe(list);
          const footer = el.querySelector('.chat-footer');
          if (footer) resize.observe(footer);
        }
        const first = list?.firstElementChild as HTMLElement | null;
        const last = list?.lastElementChild as HTMLElement | null;
        const count = rowOrigin.current.rows.length;
        const tailMeasured = !count || (last && Number(last.dataset.index) === count - 1
          && Math.abs(Number(last.dataset.knownSize) - last.getBoundingClientRect().height) <= 1);
        const viewportCovered = !count || (first && (Number(first.dataset.index) === 0
          || first.getBoundingClientRect().top <= el.getBoundingClientRect().top + 1));
        // Collapsed tool groups can make an 80-item page shorter than the
        // viewport. Fill it under the loader, before exposing any messages.
        if (!historyExhausted && !fillingHistory && !loadingTail.current && !loadingOlder.current && !fetchingAfter.current
          && tailMeasured && viewportCovered && dataRef.current.start > 0 && el.scrollHeight <= el.clientHeight + 1) {
          fillingHistory = true;
          const before = dataRef.current.start;
          void loadOlder().then(() => {
            historyExhausted = dataRef.current.start >= before;
          }).catch(() => {
            historyExhausted = true;
          }).finally(() => {
            fillingHistory = false;
          });
        }
        // New tokens can change scrollHeight continuously. What must settle is
        // the tail's position in the viewport, rather than the whole history.
        const bottom = el.scrollHeight > el.clientHeight
          ? el.querySelector('.chat-footer')?.getBoundingClientRect().bottom
          : 0;
        const atEnd = Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1;
        stableFrames = !fillingHistory && !loadingTail.current && !loadingOlder.current && !fetchingAfter.current
          && tailMeasured && viewportCovered && atEnd && bottom !== undefined && previousBottom !== undefined
          && Math.abs(bottom - previousBottom) <= 1 ? stableFrames + 1 : 0;
        previousBottom = bottom;
        if (stableFrames >= 2) {
          setPositioned(true);
          return;
        }
      }
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
    };
  }, [pin, scroller]);
  const preserveDisclosure = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (stick.current) return;
    const button = (event.target as HTMLElement).closest<HTMLElement>('button[aria-expanded]');
    const row = button?.closest<HTMLElement>('[data-index]');
    const el = scroller.current;
    if (!row || !el) return;
    const offset = el.getBoundingClientRect().top - row.getBoundingClientRect().top;
    // Lock the current row position before toggling. Virtuoso then measures its
    // new height as part of this scroll target instead of compensating upward.
    virtuoso.current?.scrollToIndex({ index: Number(row.dataset.index), align: 'start', offset });
  }, [scroller, stick]);
  const loadingOlder = useRef(false);
  const olderAnchor = useRef<{ key: string; offset: number; inset: number; itemId?: string } | null>(null);
  const loadingTail = useRef(0);
  const fetchingAfter = useRef(false);
  const rowOrigin = useRef<{ rows: ChatRow[]; index: number }>({ rows: [], index: BASE });
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set());
  const toggleGroup = useCallback((key: string) => {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const commit = useCallback((next: ChatData) => {
    dataRef.current = next;
    setData(next);
  }, []);

  const addResults = useCallback((r: Record<string, ToolResult> | undefined) => {
    if (!r) return;
    const keys = Object.keys(r);
    if (!keys.length) return;
    for (const k of keys) results.current.set(k, r[k]);
    setResultsVersion((v) => v + 1);
  }, []);

  const dropPendingFor = useCallback((items: ClientItem[]) => {
    if (!items.some((i) => i.kind === 'user' || i.kind === 'queued')) return;
    setPending((prev) => {
      if (!prev.length) return prev;
      const next = prev.filter((p) => !isPersisted(p, items));
      return next.length === prev.length ? prev : next;
    });
  }, []);

  const loadTail = useCallback(async () => {
    loadingTail.current++;
    try {
      const w = await api.get<WindowResult>(`/api/sessions/${id}/messages?tail=${PAGE}`);
      setLoadError(null);
      results.current.clear();
      addResults(w.toolResults);
      commit({ items: w.items, start: w.start, total: w.total, epoch: w.epoch, loaded: true, missing: Boolean(w.missing) });
      dropPendingFor(w.items);
    } finally {
      loadingTail.current--;
    }
  }, [id, addResults, commit, dropPendingFor]);

  const appendWindow = useCallback(
    (w: { items: ClientItem[]; total: number; epoch: number; toolResults?: Record<string, ToolResult> }) => {
      const cur = dataRef.current;
      addResults(w.toolResults);
      if (w.epoch !== cur.epoch && cur.loaded) {
        void loadTail();
        return;
      }
      const end = cur.start + cur.items.length;
      const fresh = w.items.filter((i) => i.seq >= end);
      if (fresh.length && fresh[0].seq !== end) {
        void fetchAfter();
        return;
      }
      if (!fresh.length && w.total <= cur.total) return;
      const nextItems = fresh.length ? cur.items.concat(fresh) : cur.items;
      commit({ ...cur, items: nextItems, total: Math.max(w.total, end + fresh.length), loaded: true, missing: false });
      setStream((previous) => (previous?.ended ? retainStream(previous, null, nextItems) : previous));
      dropPendingFor(fresh);
    },
    [addResults, commit, dropPendingFor, loadTail], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const fetchAfter = useCallback(async () => {
    if (fetchingAfter.current) return;
    fetchingAfter.current = true;
    try {
      for (;;) {
        const cur = dataRef.current;
        const end = cur.start + cur.items.length;
        const w = await api.get<WindowResult>(`/api/sessions/${id}/messages?after=${end}&limit=300`);
        if (w.epoch !== cur.epoch && cur.loaded) {
          await loadTail();
          return;
        }
        appendWindow(w);
        if (dataRef.current.start + dataRef.current.items.length >= w.total || !w.items.length) return;
      }
    } finally {
      fetchingAfter.current = false;
    }
  }, [id, appendWindow, loadTail]);

  // Initial load + live subscription.
  useEffect(() => {
    let cancelled = false;
    let wsRunnerSeen = false;
    commit(EMPTY);
    rowOrigin.current = { rows: [], index: BASE };
    results.current.clear();
    setRunner(null);
    setStream(null);
    setSettings({});
    setSettingsLoaded(false);
    setPositioned(false);
    setLoadError(null);
    setCommandList(undefined);
    stick.current = true;
    const h = handoff.pending;
    if (h && h.sessionId === id) {
      setPending([{ uuid: h.uuid, text: h.text, images: h.images, files: h.files, at: toServerTime(Date.now()), acked: true }]);
      handoff.pending = undefined;
    } else setPending([]);

    api
      .get<{ runner: RunnerState | null; settings: SessionSettings }>(`/api/sessions/${id}`)
      .then((r) => {
        if (cancelled) return;
        setSettings(r.settings || {});
        // The WebSocket snapshot is newer than this HTTP response if it already arrived.
        if (wsRunnerSeen) return;
        setRunner(r.runner);
        if (r.runner?.stream) setStream(r.runner.stream);
      })
      .catch((err) => {
        if (!cancelled && err instanceof ApiError && err.status === 404 && !handoff.pending) setLoadError('Чат не найден');
      })
      .finally(() => {
        if (!cancelled) setSettingsLoaded(true);
      });

    loadTail()
      .catch((err) => !cancelled && setLoadError(err.message))
      .finally(() => {
        if (cancelled) return;
        unsub = socket.subscribe(id, () => ({ total: dataRef.current.start + dataRef.current.items.length, epoch: dataRef.current.epoch }));
      });

    let unsub: (() => void) | null = null;
    const off = socket.on((msg) => {
      if (msg.sessionId !== id) return;
      switch (msg.type) {
        case 'items':
          appendWindow(msg);
          break;
        case 'tool_results':
          addResults(msg.results);
          break;
        case 'reset': {
          const reload = !dataRef.current.loaded || msg.epoch !== dataRef.current.epoch ? loadTail() : fetchAfter();
          void reload.catch((err: Error) => {
            if (!cancelled && !dataRef.current.loaded) setLoadError(err.message);
          });
          break;
        }
        case 'runner': {
          wsRunnerSeen = true;
          setRunner(msg.state);
          setStream((previous) => retainStream(previous, msg.state?.stream ?? null, dataRef.current.items));
          const queuedIds = new Set((msg.state?.queued || []).map((q: InflightMessage) => q.uuid));
          // Idle means everything sent has been handled; also drop steers moved back into QueuePanel.
          setPending((prev) => {
            if (!prev.length) return prev;
            const dropAcked = !isBusy(msg.state);
            const next = prev.filter((p) => !queuedIds.has(p.uuid) && !(dropAcked && p.acked));
            return next.length === prev.length ? prev : next;
          });
          break;
        }
        case 'stream':
          setStream((prev) => applyStream(prev, msg.events));
          break;
        case 'turn_end':
          setStream((previous) => retainStream(previous, null, dataRef.current.items));
          break;
      }
    });
    return () => {
      cancelled = true;
      off();
      unsub?.();
    };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadOlder = useCallback(async () => {
    const cur = dataRef.current;
    if (loadingOlder.current || cur.start <= 0 || !cur.loaded) return;
    loadingOlder.current = true;
    try {
      const w = await api.get<WindowResult>(`/api/sessions/${id}/messages?before=${cur.start}&limit=${PAGE}`);
      const now = dataRef.current;
      if (w.epoch !== now.epoch) {
        await loadTail();
        return;
      }
      addResults(w.toolResults);
      const older = w.items.filter((i) => i.seq < now.start);
      // Only splice a page that ends right before what we have; otherwise the data
      // was replaced meanwhile (loadTail) and this page would leave a hole.
      if (older.length && older[older.length - 1].seq === now.start - 1) {
        const el = scroller.current;
        if (positioned && !stick.current && el) {
          const top = el.getBoundingClientRect().top;
          const visible = Array.from(el.querySelectorAll<HTMLElement>('[data-index]')).find(row => row.getBoundingClientRect().bottom > top);
          const key = visible && rowOrigin.current.rows[Number(visible.dataset.index)]?.key;
          if (key && visible) {
            const part = Array.from(visible.querySelectorAll<HTMLElement>('.activity-head, .activity-body > [data-message-id]')).find(item => item.getBoundingClientRect().bottom > top);
            const itemId = part?.dataset.messageId;
            olderAnchor.current = { key, offset: top - visible.getBoundingClientRect().top, inset: rowContentInset(visible, itemId), itemId };
          }
        }
        commit({ ...now, items: older.concat(now.items), start: older[0].seq });
      }
    } finally {
      loadingOlder.current = false;
    }
  }, [id, addResults, commit, loadTail, positioned, scroller, stick]);

  const loadOlderNearTop = useCallback(() => {
    const el = scroller.current;
    if (positioned && !stick.current && !olderAnchor.current && el && el.scrollTop <= 400) void loadOlder();
  }, [positioned, loadOlder, scroller, stick]);

  // startReached is deduplicated by the first row's index. It can fire while
  // initially pinned, or not fire again when another page only extends a group.
  // Check the actual distance and recheck after every successful page instead.
  useEffect(() => {
    const el = scroller.current;
    if (!positioned || !el || data.start <= 0) return;
    el.addEventListener('scroll', loadOlderNearTop, { passive: true });
    loadOlderNearTop();
    return () => el.removeEventListener('scroll', loadOlderNearTop);
  }, [positioned, data.start, loadOlderNearTop, scroller]);

  const persistedBlocks = useMemo(() => persistedBlockIndices(data.items, stream), [data.items, stream?.msgId]);
  const visibleItems = useMemo(() => displayItems(data.items, stream, data.start), [data.items, stream, data.start]);

  const running = isBusy(runner);

  // Use stable row identities: Codex completion sequence numbers are not display order.
  const rows = useMemo(() => buildRows(visibleItems, rowOrigin.current.rows), [visibleItems]);
  const firstIndex = useMemo(() => {
    const previous = rowOrigin.current;
    let anchorKey: string | undefined;
    const el = scroller.current;
    const sameRows = rows.length === previous.rows.length && rows.every((row, i) => row.key === previous.rows[i].key);
    // Reading position matters for insertions inside a turn too, after an older
    // user row. Avoid reading layout on text deltas, whose row identities match.
    if (!sameRows && el && !stick.current) {
      const top = el.getBoundingClientRect().top;
      const visible = Array.from(el.querySelectorAll<HTMLElement>('[data-index]')).find((row) => row.getBoundingClientRect().bottom > top);
      if (visible) anchorKey = previous.rows[Number(visible.dataset.index)]?.key;
    }
    // Before the first reveal there is no reading position to preserve. Moving
    // the origin here schedules Virtuoso's prepend compensation after the pin.
    const index = positioned ? firstRowIndex(previous.rows, previous.index, rows, anchorKey) : BASE;
    rowOrigin.current = { rows, index };
    return index;
  }, [rows, positioned]);

  useLayoutEffect(() => {
    const anchor = olderAnchor.current;
    if (!anchor) return;
    if (stick.current) { olderAnchor.current = null; return; }
    const index = rows.findIndex(row => row.key === anchor.key);
    if (index < 0) { olderAnchor.current = null; return; }
    // Let Virtuoso apply its estimated prepend offset first. The explicit
    // target then follows remeasurement instead of leaving a size-based jump.
    let frame = 0;
    let stableFrames = 0;
    const until = performance.now() + 1200;
    const el = scroller.current!;
    const cancel = () => {
      cancelAnimationFrame(frame);
      olderAnchor.current = null;
    };
    el.addEventListener('wheel', cancel, { passive: true });
    el.addEventListener('touchmove', cancel, { passive: true });
    el.addEventListener('keydown', cancel);
    const restore = () => {
      if (stick.current || performance.now() >= until) { cancel(); return; }
      const row = scroller.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
      if (!row) {
        // The list's prepend update can mount the target on the following frame.
        virtuoso.current?.scrollToIndex({ index, align: 'start', offset: anchor.offset });
        frame = requestAnimationFrame(restore);
        return;
      }
      // The first assistant heading can disappear once its preceding row loads.
      const inset = rowContentInset(row, anchor.itemId);
      const offset = anchor.offset + inset - anchor.inset;
      virtuoso.current?.scrollToIndex({ index, align: 'start', offset });
      const top = el.getBoundingClientRect().top;
      const rect = row.getBoundingClientRect();
      const measured = Math.abs(Number(row.dataset.knownSize) - rect.height) <= 1;
      const delta = rect.top - top + offset;
      const clamped = (el.scrollTop <= 0 && delta < 0)
        || (el.scrollTop >= el.scrollHeight - el.clientHeight - 1 && delta > 0);
      stableFrames = measured && (Math.abs(delta) <= 1 || clamped) ? stableFrames + 1 : 0;
      if (stableFrames >= 2) {
        olderAnchor.current = null;
        loadOlderNearTop();
      } else frame = requestAnimationFrame(restore);
    };
    frame = requestAnimationFrame(restore);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener('wheel', cancel);
      el.removeEventListener('touchmove', cancel);
      el.removeEventListener('keydown', cancel);
    };
  }, [rows, firstIndex, stick, scroller, loadOlderNearTop]);

  // Sent but not in the transcript yet: ours, plus what the server still holds
  // (so it survives switching chats and reloads). Messages moved to `queued` belong to QueuePanel.
  const shownPending = useMemo(() => {
    const queuedIds = new Set((runner?.queued || []).map((q) => q.uuid));
    const own = new Set(pending.map((p) => p.uuid));
    const fromServer: PendingMsg[] = (runner?.inflight || [])
      .filter((m) => !own.has(m.uuid) && !queuedIds.has(m.uuid))
      .map((m) => ({ uuid: m.uuid, text: m.text, images: [], imageCount: m.images, files: m.files, at: m.at, acked: true }));
    return fromServer.concat(pending).filter((p) => !queuedIds.has(p.uuid) && !isPersisted(p, data.items));
  }, [pending, runner?.inflight, runner?.queued, data.items]);

  // What a (re)started process will actually use: explicit choice, else Claude Code's own defaults.
  const engine = chatEngine(session ?? runner);
  const models = mac ? macModels.models : engineData(boot, engine).models;
  const goal = useGoal(engine === 'codex' ? id : undefined, runner?.goal, runner?.goalError);
  const effective = useMemo(() => {
    // Claude Code's settings.json says nothing about Codex chats.
    const d = engine === 'claude' ? boot?.defaults : undefined;
    const model = runner?.settings.model ?? settings.model ?? d?.model;
    const resolved = models.find((m) => m.value === model)?.resolvedModel || model;
    const effort =
      runner?.settings.effort ??
      settings.effort ??
      (resolved ? (d?.modelSettings[resolved]?.effortLevel as SessionSettings['effort']) : undefined) ??
      (d?.effortLevel as SessionSettings['effort']);
    const permissionMode = runner?.settings.permissionMode ?? settings.permissionMode ?? (d?.permissionMode as PermissionMode) ?? 'default';
    const defaultEffort = ((resolved && d?.modelSettings[resolved]?.effortLevel) || d?.effortLevel) as SessionSettings['effort'];
    const fast = runner?.settings.fast ?? settings.fast ?? false;
    return { model, effort, permissionMode, defaultEffort, fast, resolved: runner?.model || resolved };
  }, [runner, settings, boot, engine, models]);

  // Prompt cache: alive for its TTL after the last API call (counted from the call's first entry).
  const cache = useMemo((): { ttl?: number; expiresAt?: number } => {
    if (engine !== 'claude') return {};
    let lastCall: number | undefined;
    for (let k = data.items.length - 1; k >= 0 && k >= data.items.length - 300; k--) {
      const it = data.items[k];
      if (it.kind !== 'assistant' || it.synthetic || !it.usage) continue;
      if (lastCall === undefined) {
        let j = k;
        while (j > 0 && it.msgId && data.items[j - 1].msgId === it.msgId) j--;
        lastCall = Date.parse(data.items[j].ts || '');
        if (Number.isNaN(lastCall)) return {};
      }
      if (it.cacheTtl) return { ttl: it.cacheTtl, expiresAt: toLocalTime(lastCall) + it.cacheTtl * 1000 };
    }
    if (lastCall === undefined) return {};
    const ttl = boot?.defaults.subscription ? 3600 : 300;
    return { ttl, expiresAt: toLocalTime(lastCall) + ttl * 1000 };
  }, [data.items, boot, engine]);

  // Context as of the latest API call. Right after a compaction there is no call yet:
  // estimate it as the kept messages plus the system prompt + tools part.
  const context = useMemo((): { tokens?: number; estimate: boolean } => {
    if (engine === 'gemini') return { tokens: runner?.context?.used ?? session?.contextTokens, estimate: false };
    for (let k = data.items.length - 1; k >= 0; k--) {
      const it = data.items[k];
      if (it.kind === 'system' && it.subtype === 'compact_boundary') {
        return { tokens: it.postTokens === undefined ? undefined : it.postTokens + (session?.baseTokens || 0), estimate: true };
      }
      if (it.kind === 'assistant' && !it.synthetic && it.usage) {
        return { tokens: it.usage.input + it.usage.cacheRead + it.usage.cacheWrite, estimate: false };
      }
    }
    return { tokens: session?.contextTokens, estimate: Boolean(session?.contextEstimate) };
  }, [data.items, engine, runner?.context?.used, session?.contextTokens, session?.contextEstimate, session?.baseTokens]);

  async function updateSettings(patch: SessionSettings) {
    const prev = settings;
    setSettings((s) => ({ ...s, ...patch }));
    try {
      const r = await api.post<{ settings?: SessionSettings }>(`/api/sessions/${id}/settings`, patch);
      if (patch.model) toast('Модель выбрана для следующего сообщения', 'ok');
      // Codex & Gemini: the server normalizes effort / fast mode for the chosen model — show & remember what is in force
      if ((engine === 'codex' || engine === 'gemini') && r.settings) {
        setSettings(r.settings);
        if (engine === 'codex' && !mac) rememberCodexSettings(r.settings);
        if (engine === 'gemini') rememberGeminiSettings(r.settings);
      }
    } catch (err) {
      // the server refused (400: not valid for this engine/model): show what is really in force
      setSettings(prev);
      toast(`Не удалось применить: ${(err as Error).message}`, 'error');
    }
  }

  const cwd = session?.cwd || runner?.cwd || null;
  const commandKey = `${engine}:${mac}:${cwd ?? ''}`;
  const commands = commandList?.key === commandKey ? commandList.commands : undefined;
  const loadCommands = useCallback(() => {
    if (commands?.length) return;
    api
      .get<{ commands: SlashCommand[] }>(`/api/commands?engine=${engine}&cwd=${encodeURIComponent(cwd || '')}${mac ? '&target=mac' : ''}`)
      .then((r) => setCommandList({ key: commandKey, commands: r.commands }))
      .catch(() => {});
  }, [commandKey, commands?.length, cwd, engine, mac]);

  async function archive(archived: boolean) {
    if (session?.teamChat) {
      if (!shared) {
        toast('Чат ещё не появился в списке команды. Проверьте синхронизацию.', 'error');
        return;
      }
      return archiveChat(shared.id, archived);
    }
    await api.post(`/api/sessions/${id}/archive`, { archived });
    patchSession(id, { archived });
    toast(archived ? 'Чат в архиве' : 'Чат возвращён из архива', 'ok');
  }

  async function rename(title: string) {
    await api.post(`/api/sessions/${id}/rename`, { title });
    patchSession(id, { title });
  }

  async function interrupt() {
    await api.post(`/api/sessions/${id}/interrupt`).catch(() => {});
  }

  async function handleLocal(text: string): Promise<boolean | null> {
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
    if (!m) return null;
    const [, cmd, argRaw] = m;
    const arg = argRaw.trim();
    switch (cmd) {
      case 'new':
      case 'clear':
        handoff.newChatCwd = arg || session?.cwd || undefined;
        navigate('/new');
        return true;
      case 'model': {
        if (!arg) {
          toast('Укажите модель: /model opus — или выберите в шапке');
          return false;
        }
        const info = findModel(models, arg);
        const disableFast = engine === 'claude' && effective.fast && info && !info.supportsFastMode;
        await updateSettings(disableFast ? { model: arg, fast: false } : { model: arg });
        toast(`Модель: ${arg}`, 'ok');
        return true;
      }
      case 'effort': {
        const levels = effortLevelsFor(engine, models, effective.model, effective.resolved, boot?.efforts);
        if (!levels.includes(arg)) {
          toast(`Effort: ${levels.join(', ') || 'недоступен для этой модели'}`);
          return false;
        }
        await updateSettings({ effort: arg as SessionSettings['effort'] });
        toast(`Effort: ${arg}`, 'ok');
        return true;
      }
      case 'mode': {
        const mode = MODE_ALIASES[arg.toLowerCase()];
        if (!mode) {
          toast('Режимы: bypass, default, acceptEdits, plan, auto');
          return false;
        }
        await updateSettings({ permissionMode: mode });
        toast(`Режим: ${mode}`, 'ok');
        return true;
      }
      case 'stop':
        await interrupt();
        return true;
      case 'archive':
        await archive(true);
        return true;
      case 'unarchive':
        await archive(false);
        return true;
      case 'rename':
        if (!arg) return false;
        await rename(arg);
        return true;
      case 'help':
        toast(LOCAL_COMMANDS.map((c) => `/${c.name}`).join('  ') + '  — остальные «/» команды передаются Claude Code', 'info', 8000);
        return true;
      default:
        return null;
    }
  }

  const draftKey = `draft:${id}`;
  const { quotes, add: addQuote, updateComment: updateQuoteComment, remove: removeQuote, clear: clearQuotes } = useDraftQuotes(draftKey);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const quoteInputRefs = useRef(new Map<string, HTMLTextAreaElement>());
  const composerSubmitRef = useRef<((opts?: { queue?: boolean; quotesOverride?: DraftQuote[] }) => Promise<boolean>) | null>(null);
  const [quickSendingQuote, setQuickSendingQuote] = useState(false);

  async function send(
    text: string,
    attachments: File[],
    queue = false,
    quoteSource: boolean | DraftQuote[] = true,
  ): Promise<boolean> {
    const attachedQuotes = Array.isArray(quoteSource) ? quoteSource : quoteSource ? quotes : [];
    const composed = attachedQuotes.length ? composeQuotedMessage(attachedQuotes, text) : text;
    if (!attachedQuotes.length && composed.startsWith('/') && !attachments.length) {
      const handled = await handleLocal(composed);
      if (handled !== null) return handled;
    }
    const msgUuid = makeUuid();
    try {
      const { images, files, preview } = await encodeAttachments(attachments);
      // The queue panel gets waiting messages from the runner state.
      if (!queue) setPending((p) => [...p, { uuid: msgUuid, text: composed, ...preview, at: toServerTime(Date.now()) }]);
      stick.current = true;
      const r = await api.post<{ id: string; forked?: boolean }>(`/api/sessions/${id}/send`, {
        text: composed,
        uuid: msgUuid,
        queue: Boolean(queue),
        images,
        files,
        fork: session?.live ? true : undefined,
      });
      setPending((p) => p.map((x) => (x.uuid === msgUuid ? { ...x, acked: true } : x)));
      if (attachedQuotes.length) clearQuotes();
      if (r.forked) {
        handoff.pending = { sessionId: r.id, uuid: msgUuid, text: composed, ...preview };
        toast('Создана копия чата — оригинал открыт в терминале', 'info', 5000);
        navigate(`/s/${r.id}`);
      }
      return true;
    } catch (err) {
      setPending((p) => p.filter((x) => x.uuid !== msgUuid));
      toast((err as Error).message, 'error', 6000);
      return false;
    }
  }

  async function queueAction(uuid: string, action: 'now' | 'cancel') {
    if (action === 'now') stick.current = true;
    try {
      await api.post(`/api/sessions/${id}/queue/${uuid}/${action}`);
      if (action === 'cancel') setPending((prev) => prev.filter((p) => p.uuid !== uuid));
    } catch (err) {
      toast((err as Error).message, 'error', 6000);
    }
  }

  async function editQueued(item: InflightMessage) {
    try {
      await api.post(`/api/sessions/${id}/queue/${item.uuid}/cancel`);
      setPending((prev) => prev.filter((p) => p.uuid !== item.uuid));
      const { entries, body: msgBody } = item.text ? splitMessageQuotes(item.text) : { entries: [], body: '' };
      for (const entry of entries) addQuote(entry.quote, entry.comment);
      const restText = entries.length ? msgBody : item.text;
      if (restText) {
        const cur = readDraft(draftKey);
        writeDraft(draftKey, cur.trim() ? `${cur.trimEnd()}\n${restText}` : restText);
      }
      requestAnimationFrame(() => {
        const el = composerInputRef.current;
        if (el) {
          el.focus();
          const end = el.value.length;
          el.setSelectionRange(end, end);
        }
      });
    } catch (err) {
      toast((err as Error).message, 'error', 6000);
    }
  }

  async function clearQueue() {
    const ids = new Set((runner?.queued || []).map((q) => q.uuid));
    try {
      await api.post(`/api/sessions/${id}/queue/clear`);
      if (ids.size) setPending((prev) => prev.filter((p) => !ids.has(p.uuid)));
    } catch (err) {
      toast((err as Error).message, 'error', 6000);
    }
  }

  const [body, setBody] = useState<HTMLDivElement | null>(null);
  useFileLinks(body, cwd);
  const selectionQuote = useSelectionQuote(body, id, Boolean(engine === 'codex' && goal.draft));
  const preview = useChatFilePreview(id);
  const localCwd = mac || usesComputerFiles(session?.computer) ? undefined : cwd || undefined;
  const chatTerminal = useChatTerminal(id, localCwd);

  function openSelectionComment() {
    const selected = selectionQuote.active?.text;
    if (!selected) return;
    const existing = quotes.find((q) => q.text === selected);
    if (!existing && quotes.length >= MAX_QUOTES) {
      selectionQuote.dismiss(true);
      toast('К сообщению можно добавить до 8 цитат', 'error');
      return;
    }
    selectionQuote.openComment(existing?.comment || '');
  }

  function saveSelectionComment() {
    const selected = selectionQuote.active?.text;
    if (!selected) return;
    let res: ReturnType<typeof addQuote> = { status: 'empty' };
    // Flush synchronously so focus jumps to the prompt input within the same key/tap gesture.
    flushSync(() => {
      res = addQuote(selected, selectionQuote.comment);
      if (res.status !== 'limit') selectionQuote.dismiss(true);
    });
    if (res.status === 'limit') {
      toast('К сообщению можно добавить до 8 цитат', 'error');
      return;
    }
    const target = composerInputRef.current;
    if (target) {
      target.focus();
      const end = target.value.length;
      target.setSelectionRange(end, end);
    }
  }

  async function quickSendSelectionComment() {
    const selected = selectionQuote.active?.text;
    if (!selected || quickSendingQuote) return;
    const merged = mergeDraftQuote(quotes, selected, selectionQuote.comment);
    if (merged.status === 'empty') return;
    if (merged.status === 'limit') {
      toast('К сообщению можно добавить до 8 цитат', 'error');
      return;
    }
    setQuickSendingQuote(true);
    try {
      const ok = (await composerSubmitRef.current?.({ quotesOverride: merged.quotes })) ?? false;
      if (ok) selectionQuote.dismiss(true);
    } finally {
      setQuickSendingQuote(false);
    }
  }

  const hasOtherQuoteComments = Boolean(
    selectionQuote.active && quotes.some((q) => q.text !== selectionQuote.active!.text && Boolean(q.comment?.trim())),
  );
  const lastItem = visibleItems[visibleItems.length - 1];

  // The single "working" indicator: what is happening right now.
  const activity = useMemo(() => {
    if (!runner) return '';
    if (runner.compacting) return 'Сжимаю контекст';
    if (runner.status === 'requires_action') return 'Ждёт вашего решения';
    const liveBlocks = stream?.blocks.filter((b) => !persistedBlocks.has(b.i)) ?? [];
    const sb = [...liveBlocks].reverse().find((b) => b.status !== 'completed' && b.status !== 'failed') ?? liveBlocks.at(-1);
    if (sb?.type === 'thinking') return 'Размышляет';
    if (sb?.type === 'text') return 'Пишет ответ';
    if (sb?.type === 'image') return 'Создаёт изображение';
    if (sb?.type === 'tool_use' && /image_?gen/i.test(sb.name || '')) return sb.text?.trim().split('\n').at(-1) || 'Создаёт изображение';
    if ((sb?.type === 'tool_use' || sb?.type === 'server_tool_use') && sb.status !== 'completed' && sb.status !== 'failed') {
      const input = sb.input !== undefined ? sb.input : (sb.inputJson ? parsePartialToolInput(sb.text) : undefined);
      if (input !== undefined) {
        const s = toolSummary(sb.name || '', input, cwd);
        return s.detail ? `${s.label}: ${s.detail}` : s.label;
      }
      return sb.inputJson ? `Готовит ${sb.name || 'вызов'}` : sb.name || 'Выполняет действие';
    }
    // A call that went out and has no result yet.
    for (let k = data.items.length - 1; k >= 0 && k >= data.items.length - 20; k--) {
      const it = data.items[k];
      if (it.kind !== 'assistant') break;
      const tu = [...(it.blocks || [])].reverse().find((b) => b.type === 'tool_use' || b.type === 'image');
      if (!tu) continue;
      if (tu.id && results.current.has(tu.id)) break;
      if (tu.type === 'image' || /image_?gen/i.test(tu.name || '')) return 'Создаёт изображение';
      const s = toolSummary(tu.name || '', tu.input, cwd);
      return s.detail ? `${s.label}: ${s.detail}` : s.label;
    }
    return `${ENGINE_NAMES[engine]} работает`;
  }, [runner, stream, persistedBlocks, data.items, resultsVersion, cwd, engine]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeGroupKey = useMemo(() => {
    if (!running) return undefined;
    for (let k = rows.length - 1; k >= 0; k--) {
      const row = rows[k];
      if (row.kind === 'item' && (row.item.kind === 'user' || row.item.kind === 'queued')) break;
      if (row.kind === 'group') return row.key;
    }
    return undefined;
  }, [rows, running]);
  const activeGroupOpen = activeGroupKey ? openGroups.has(activeGroupKey) : false;
  const onToggleActiveGroup = useMemo(
    () => (activeGroupKey ? () => toggleGroup(activeGroupKey) : undefined),
    [activeGroupKey, toggleGroup],
  );

  const turnErrorShown = Boolean(lastItem && lastItem.kind === 'system' && lastItem.level === 'error' && lastItem.uuid.endsWith(':end'));
  const footerCtx: FooterCtx = useMemo(
    () => ({
      positionInitialChat,
      sessionId: id,
      cwd: session?.cwd || runner?.cwd,
      pending: shownPending,
      runner,
      missing: data.missing,
      empty: data.loaded && data.total === 0,
      hasOlder: data.start > 0,
      activity,
      activeGroupOpen,
      onToggleActiveGroup,
      turnErrorShown,
      turnErrorItem: turnErrorShown ? lastItem : undefined,
      engineName: ENGINE_NAMES[engine],
      engine,
    }),
    [positionInitialChat, id, session?.cwd, runner, shownPending, data.missing, data.loaded, data.total, data.start, activity, activeGroupOpen, onToggleActiveGroup, turnErrorShown, lastItem, engine],
  );

  if (loadError && !data.items.length && !shownPending.length) {
    return (
      <div className="chat">
        <ChatHeader id={id} shared={shared} onFork={fork} onMenu={onMenu} session={session} onArchive={archive} onRename={rename} runner={runner} />
        <div className="empty-chat">
          {loadError}
          {mac && <> <button className="link-btn" onClick={() => {
            macModels.retry();
            void loadTail().catch((error: Error) => setLoadError(error.message));
          }}>Повторить</button></>}
        </div>
      </div>
    );
  }

  return (
    <div className={`chat-layout${preview.active ? ' has-file-preview' : ''}`}>
      <ComputerFilePreview sessionId={id} />
    <div className="chat">
      <ChatHeader id={id} shared={shared} onFork={fork} onMenu={onMenu} session={session} onArchive={archive} onRename={rename} runner={runner} />
      <ChatComputers key={id} id={id} />
      <EngineContext.Provider value={engine}>
      <div className="chat-body" data-loading={!positioned || undefined} ref={setBody} onClickCapture={preserveDisclosure}>
        {/* Mount with both history and the live snapshot so the initial scroll sees the entire tail. */}
        {data.loaded && settingsLoaded ? (
          <Virtuoso
            key={id}
            ref={virtuoso}
            scrollerRef={scrollerRef}
            data={rows}
            firstItemIndex={firstIndex}
            itemSize={measureChatRow}
            computeItemKey={(_, row) => row.key}
            totalListHeightChanged={pin}
            increaseViewportBy={{ top: 800, bottom: 400 }}
            context={footerCtx}
            components={{ List, Footer, Scroller, Header: OlderHeader }}
            itemContent={(index, row) => {
              const prev = row.prev;
              const afterAssistant = prev?.kind === 'assistant' && !prev.synthetic;
              if (row.kind === 'group') {
                return (
                  <ActivityGroup
                    items={row.items}
                    showHead={!afterAssistant}
                    open={openGroups.has(row.key)}
                    onToggle={() => toggleGroup(row.key)}
                    sessionId={id}
                    cwd={cwd}
                    results={results.current}
                    resultsVersion={resultsVersion}
                    running={running}
                  />
                );
              }
              return (
                <MessageRow
                  item={row.item}
                  prevKind={afterAssistant ? 'assistant' : prev?.kind}
                  sessionId={id}
                  cwd={cwd}
                  results={results.current}
                  resultsVersion={resultsVersion}
                  running={running}
                  capacityAction={engine === 'codex' && row.item.uuid === lastItem?.uuid && (!runner?.lastResult || (runner.lastResult.capacityError && runner.lastResult.turnId === row.item.msgId)) && (runner?.capacityRetry || (!running && !runner?.compacting)) ? { retryAt: runner?.capacityRetry?.retryAt } : undefined}
                />
              );
            }}
          />
        ) : null}
        {!positioned && <div className="empty-chat chat-loading" role="status"><span className="spinner" /> Загрузка…</div>}
        <SelectionQuotePopover
          active={selectionQuote.active}
          comment={selectionQuote.comment}
          onChangeComment={selectionQuote.setComment}
          popoverRef={selectionQuote.popoverRef}
          editorInputRef={selectionQuote.editorInputRef}
          draftKey={draftKey}
          hasOtherQuoteComments={hasOtherQuoteComments}
          sending={quickSendingQuote}
          onBeginAction={selectionQuote.beginAction}
          onOpenComment={openSelectionComment}
          onSave={saveSelectionComment}
          onQuickSend={() => void quickSendSelectionComment()}
          onDismiss={() => selectionQuote.dismiss(true)}
        />
        {positioned && !atBottom && (
          <button
            className="to-bottom"
            onClick={() => {
              stick.current = true;
              virtuoso.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
              setTimeout(() => {
                const el = scroller.current;
                if (el) el.scrollTop = el.scrollHeight;
              }, 50);
            }}
            aria-label="Вниз"
          >
            <IconDown size={16} />
          </button>
        )}
      </div>
      </EngineContext.Provider>
      {chatTerminal.active && (
        <Suspense
          fallback={
            <section className="chat-term-drawer" aria-label="Загрузка терминала">
              <div className="chat-term-head">
                <div className="chat-term-title">
                  <IconTerminal size={14} className="chat-term-icon" />
                  <span className="ellipsis">{chatTerminal.active.title}</span>
                  <span className="spinner" />
                </div>
              </div>
            </section>
          }
        >
          <ChatTerminalDrawer
            tabs={chatTerminal.tabs}
            active={chatTerminal.active}
            minimized={chatTerminal.minimized}
            onSelect={chatTerminal.select}
            onDismissTab={chatTerminal.dismissTab}
            onKillTab={chatTerminal.killTab}
            onRerun={chatTerminal.runCommand}
            onToggleMinimized={chatTerminal.toggleMinimized}
            onClose={chatTerminal.closeAll}
          />
        </Suspense>
      )}
      <Composer
        draftKey={draftKey}
        mac={mac}
        engine={engine}
        onSend={(text, files, queue, quotesOverride) => send(text, files, queue, quotesOverride)}
        onStop={running ? interrupt : undefined}
        running={running}
        hasQueue={Boolean(runner?.queued?.length)}
        goal={engine === 'codex' ? goal : undefined}
        quotes={quotes}
        onChangeQuoteComment={updateQuoteComment}
        onRemoveQuote={removeQuote}
        inputRef={composerInputRef}
        quoteInputRefs={quoteInputRefs}
        submitRef={composerSubmitRef}
        commands={commands ?? []}
        onNeedCommands={loadCommands}
        controls={
          <>
            <ModelEffortPicker
              loading={!settingsLoaded && !runner}
              model={effective.model}
              resolved={effective.resolved}
              effort={effective.effort}
              defaultEffort={effective.defaultEffort}
              onFork={fork}
              onModel={(model) => void updateSettings({ model })}
              onEffort={(effort) => void updateSettings({ effort })}
              fast={effective.fast}
              fastState={runner?.fast}
              onFast={(fast, model) => void updateSettings({ fast, ...(model ? { model } : {}) })}
              engine={engine}
              availableModels={mac ? models : undefined}
            />
            <ModePicker loading={!settingsLoaded && !runner} value={effective.permissionMode} onChange={(permissionMode) => void updateSettings({ permissionMode })} engine={engine} />
          </>
        }
        meter={
          <ContextMeter
            key={id}
            tokens={context.tokens}
            estimate={context.estimate}
            model={effective.resolved || effective.model}
            cacheExpiresAt={cache.expiresAt}
            cacheTtl={cache.ttl}
            running={running}
            engine={engine}
            window={engine === 'gemini' ? runner?.context?.size ?? session?.contextWindow : session?.contextWindow}
            hasHistory={data.items.some(item => item.kind === 'user' || item.kind === 'assistant')}
            compacting={runner?.compacting}
            onCompact={() => send('/compact', [], false, false)}
          />
        }
        autoFocus
        notice={
          <>
            {!running && (runner?.lastResult?.isError || runner?.status === 'error' || lastItem?.apiError ||
              lastItem?.level === 'error' || lastItem?.subtype === 'api_error') &&
              <div className="composer-notice">
                <button className="link-btn" onClick={fork}>Продолжить на другой модели · экспериментально</button>
              </div>}
            <SelectionQuoteBar
              active={selectionQuote.active}
              comment={selectionQuote.comment}
              onChangeComment={selectionQuote.setComment}
              editorInputRef={selectionQuote.editorInputRef}
              draftKey={draftKey}
              hasOtherQuoteComments={hasOtherQuoteComments}
              sending={quickSendingQuote}
              onBeginAction={selectionQuote.beginAction}
              onOpenComment={openSelectionComment}
              onSave={saveSelectionComment}
              onQuickSend={() => void quickSendSelectionComment()}
              onDismiss={() => selectionQuote.dismiss(true)}
            />
            {engine === 'codex' && <GoalStrip control={goal} />}
            <QueuePanel
              items={runner?.queued || []}
              running={running}
              onNow={(uuid) => queueAction(uuid, 'now')}
              onEdit={editQueued}
              onCancel={(uuid) => queueAction(uuid, 'cancel')}
              onClear={clearQueue}
            />
            {session?.live && (
              <div className="composer-notice">
                <IconTerminal size={14} />
                <span>
                  Этот чат сейчас открыт в терминале (PID {session.live.pid}). Сообщение отсюда создаст копию чата, чтобы не конфликтовать с ним.
                </span>
                <button className="link-btn" onClick={() => copyWithToast(`claude --resume ${id}`)}>
                  claude --resume
                </button>
              </div>
            )}
          </>
        }
      />
    </div>
    {preview.active && (
      <Suspense
        fallback={
          <aside className="file-preview-panel" aria-label="Загрузка предпросмотра">
            <div className="file-preview-state" role="status"><span className="spinner" /> Загрузка…</div>
          </aside>
        }
      >
        <FilePreviewPanel
          tabs={preview.tabs}
          active={preview.active}
          cwd={cwd}
          onSelect={preview.select}
          onCloseTab={preview.closeTab}
          onClose={preview.close}
          onOpenPath={preview.open}
        />
      </Suspense>
    )}
    <SubagentsPanel key={id} parentId={id} engine={engine} cwd={cwd} />
    </div>
  );
}

function OlderHeader({ context }: { context?: FooterCtx }) {
  // Keep the header mounted so Virtuoso measures zero when history is exhausted.
  return context?.hasOlder ? <div className="older-loading"><span className="spinner" /> Загружаю более ранние сообщения…</div> : null;
}

const MAX_LIVE_TOOL_OUTPUT = 64_000;

function applyStream(prev: StreamSnapshot | null, events: any[]): StreamSnapshot | null {
  let s = prev ? { ...prev, blocks: prev.blocks.slice() } : null;
  for (const e of events) {
    if (e.k === 'start') s = { msgId: e.msgId, model: e.model, effort: e.effort, blocks: [] };
    else if (!s) continue;
    else if (e.k === 'block') {
      s.blocks.push({
        i: e.i,
        itemId: e.itemId,
        type: e.type,
        name: e.name,
        text: '',
        ...(e.input !== undefined ? { input: e.input } : {}),
        ...(e.inputJson ? { inputJson: true } : {}),
        ...(e.status ? { status: e.status } : {}),
      });
    } else if (e.k === 'd') {
      const idx = s.blocks.findIndex((b) => b.i === e.i);
      if (idx >= 0) {
        const blk = s.blocks[idx];
        let text = blk.text + e.t;
        if (blk.type === 'tool_use' && !blk.inputJson && text.length > MAX_LIVE_TOOL_OUTPUT) {
          text = text.slice(-MAX_LIVE_TOOL_OUTPUT);
        }
        s.blocks[idx] = { ...blk, text };
      }
    } else if (e.k === 'patch') {
      const idx = s.blocks.findIndex((b) => b.i === e.i);
      if (idx >= 0) {
        const blk = s.blocks[idx];
        s.blocks[idx] = {
          ...blk,
          ...(e.name !== undefined ? { name: e.name } : {}),
          ...(e.input !== undefined ? { input: e.input } : {}),
          ...(e.status !== undefined ? { status: e.status } : {}),
          ...(e.text !== undefined ? { text: e.text } : {}),
        };
      }
    }
  }
  return s;
}
