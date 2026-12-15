import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { api } from '../lib/api';
import { arrangeSessions, groupKey, moveKey, type DropTarget } from '../lib/order';
import { getState, patchSession, saveSidebarOrder, useStore } from '../lib/store';
import { closeTerminal, openTerminal, renameTerminal, terminalTitle } from '../lib/terminals';
import { navigate, useRoute } from '../lib/router';
import { handoff, toast } from '../lib/toast';
import { ENGINE_NAMES, baseName, chatEngine, money, relTime, shortPath } from '../lib/format';
import type { Engine, SessionItem, TerminalItem } from '../lib/types';
import {
  IconArchive,
  IconCopy,
  IconCheck,
  IconChevron,
  IconClock,
  IconClaude,
  IconEdit,
  IconFolder,
  IconGlobe,
  IconTeam,
  IconPlus,
  IconOpenAI,
  IconPenWrite,
  IconReset,
  IconSearch,
  IconSettings,
  IconSparkle,
  IconTerminal,
  IconUnarchive,
  IconX,
} from './icons';
import { useChatMenu } from './ChatMenu';
import { AccessMenu } from './AccessMenu';
import { ChatStatusDot, TeamSidebar, newTeamChat, useTeamSpace } from './TeamSpace';
import { localChatIndicator, type ChatIndicator } from '../lib/chatStatus';
import { ChatMoveDialog } from './ChatMoveDialog';
import { RateLimitMini } from './RateLimits';
import { cancelDrag, dragByMouse, dragByTouch, dragPointer, holdScrollWhileDragging, setDragHost, snapToHeld, useDragView, type DragItem } from './rowDrag';
import { SystemMini } from './SystemPage';
import { ScrollingTitle } from './ScrollingTitle';

const COLLAPSED_KEY = 'cw:collapsed-groups';
const TERMINALS_COLLAPSED_KEY = 'cw:terminals-collapsed';
const PROJECT_CHAT_LIMIT = 4;

/** `index`: position among the groups shown, or among the chats shown in the group, for dragging. */
type ListRow =
  | { type: 'group'; cwd: string; name: string; count: number; collapsed: boolean; custom: boolean; index: number; mac?: boolean }
  | { type: 'team-group'; key: string; name: string; count: number; collapsed: boolean; index: number }
  | { type: 'team-repo'; key: string; repoId: string; name: string; count: number; collapsed: boolean }
  | { type: 'more'; cwd: string; expanded: boolean; nested?: boolean }
  | { type: 'session'; s: SessionItem; index: number; markArchived: boolean; nested?: boolean };

interface HistoryMatch {
  sessionId: string;
  snippet: string;
  messageId?: string;
  title?: string;
  engine?: Engine;
}
interface HistorySearch {
  matches: HistoryMatch[];
  truncated: boolean;
  nextCursor?: string;
}
type SearchRow =
  | { type: 'search-heading'; key: string; text: string }
  | { type: 'search-note'; key: string; text: string }
  | { type: 'search-more'; key: string; pending: boolean }
  | { type: 'search-match'; key: string; match: HistoryMatch };

function SearchSnippet({ snippet, query }: { snippet: string; query: string }) {
  const index = snippet.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return <>{snippet}</>;
  return <>{snippet.slice(0, index)}<mark>{snippet.slice(index, index + query.length)}</mark>{snippet.slice(index + query.length)}</>;
}

function readCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

/** Inline text editor: Enter saves, Escape or blur-without-change cancels. */
function InlineEdit({ value, onSave, onDone, placeholder }: { value: string; onSave: (v: string) => void; onDone: () => void; placeholder?: string }) {
  const [v, setV] = useState(value);
  const finish = (save: boolean) => {
    if (save && v.trim() !== value) onSave(v.trim());
    onDone();
  };
  return (
    <input
      className="inline-edit"
      autoFocus
      value={v}
      placeholder={placeholder}
      onChange={(e) => setV(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onFocus={(e) => e.target.select()}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
        e.stopPropagation();
      }}
    />
  );
}

// ---------- touch: swipe a row left (or long-press it) to reveal its actions ----------

const touchUI = typeof matchMedia !== 'undefined' && matchMedia('(hover: none)').matches;
const SWIPE_W = 160;
/** Only one row is swiped open at a time. */
let openRowId: string | null = null;
const openRowSubs = new Set<() => void>();
function setOpenRow(id: string | null) {
  if (openRowId === id) return;
  openRowId = id;
  openRowSubs.forEach((f) => f());
}
const subscribeOpenRow = (f: () => void) => {
  openRowSubs.add(f);
  return () => openRowSubs.delete(f);
};
if (touchUI) {
  // A tap anywhere outside the open row closes it.
  document.addEventListener(
    'touchstart',
    (e) => {
      if (openRowId && !(e.target as Element).closest?.('.session-swipe.open')) setOpenRow(null);
    },
    { passive: true },
  );
}

/**
 * Swipe/long-press state of one row; `id` must be unique across every swipeable list.
 * With `reorder`, a long press picks the row up to drag it; let go without moving and its actions open.
 */
function useSwipe(id: string, enabled: boolean, reorder?: DragItem) {
  const open = useSyncExternalStore(subscribeOpenRow, () => openRowId === id);
  const [drag, setDrag] = useState<number | null>(null);
  const dragRef = useRef<number | null>(null);
  const gesture = useRef<{
    x: number;
    y: number;
    lastY: number;
    row: HTMLElement;
    target: EventTarget;
    axis?: 'x' | 'y';
    long?: boolean;
    lifted?: boolean;
    timer?: number;
  } | null>(null);
  /** Until when a click is the tail of a swipe or long-press. A swipe usually fires no click at all, so a flag would linger. */
  const swallowUntil = useRef(0);

  const moveTo = (v: number | null) => {
    dragRef.current = v;
    setDrag(v);
  };

  const handlers =
    touchUI && enabled
      ? {
          onTouchStart: (e: React.TouchEvent) => {
            const p = e.touches[0];
            const g: NonNullable<typeof gesture.current> = { x: p.clientX, y: p.clientY, lastY: p.clientY, row: e.currentTarget as HTMLElement, target: e.target };
            g.timer = window.setTimeout(() => {
              if (gesture.current !== g || g.axis) return;
              g.long = true;
              navigator.vibrate?.(10);
              const lifted =
                reorder &&
                dragByTouch(reorder, g.row, g.target, g.lastY, (moved) => {
                  swallowUntil.current = Date.now() + 400;
                  if (!moved) setOpenRow(id);
                });
              if (lifted) g.lifted = true;
              setOpenRow(lifted ? null : id);
            }, 500);
            gesture.current = g;
          },
          onTouchMove: (e: React.TouchEvent) => {
            const g = gesture.current;
            // A picked-up row is followed by the drag itself.
            if (!g || g.lifted) return;
            const p = e.touches[0];
            g.lastY = p.clientY;
            const dx = p.clientX - g.x;
            const dy = p.clientY - g.y;
            if (!g.axis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
              g.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
              clearTimeout(g.timer);
            }
            if (g.axis === 'x') moveTo(Math.max(-SWIPE_W - 24, Math.min(0, (open ? -SWIPE_W : 0) + dx)));
          },
          onTouchEnd: () => {
            const g = gesture.current;
            gesture.current = null;
            if (!g || g.lifted) return;
            clearTimeout(g.timer);
            if (g.axis === 'x') {
              const d = dragRef.current ?? 0;
              setOpenRow(d < -SWIPE_W / 2 ? id : openRowId === id ? null : openRowId);
            }
            if (g.axis === 'x' || g.long) swallowUntil.current = Date.now() + 400;
            moveTo(null);
          },
          onTouchCancel: () => {
            const g = gesture.current;
            gesture.current = null;
            if (!g || g.lifted) return;
            clearTimeout(g.timer);
            moveTo(null);
          },
        }
      : {};

  const offset = drag ?? (open ? -SWIPE_W : 0);
  return {
    open,
    swiping: drag !== null,
    offset,
    handlers,
    style: offset ? { transform: `translateX(${offset}px)` } : undefined,
    /** True when the tap ended a swipe or closed the open row, so it must not open the row. */
    consumeClick() {
      if (Date.now() < swallowUntil.current) return true;
      if (open) {
        setOpenRow(null);
        return true;
      }
      return false;
    },
  };
}

/** The buttons a swiped row slides over: two of them, SWIPE_W wide together. `inline` for one-line rows. */
function SwipeActions({ open, offset, inline, children }: { open: boolean; offset: number; inline?: boolean; children: React.ReactNode }) {
  if (!touchUI) return null;
  // Clipped to the strip the row has uncovered (plus its rounded corner), so they never show through the row
  // and slide away together with it when it closes.
  const shown = Math.min(SWIPE_W, -offset + Math.min(8, -offset));
  return (
    <div className={`swipe-actions${inline ? ' inline' : ''}`} aria-hidden={!open} style={{ clipPath: `inset(0 0 0 calc(100% - ${shown}px))` }}>
      {children}
    </div>
  );
}

const SessionRow = memo(function SessionRow({
  s,
  index,
  active,
  indicator,
  held,
  markArchived,
  nested,
  selected,
  onSelect,
}: {
  s: SessionItem;
  index: number;
  active: boolean;
  indicator: ChatIndicator;
  held: boolean;
  /** search results mix both tabs */
  markArchived: boolean;
  nested?: boolean;
  selected?: boolean;
  onSelect?: (id: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const context = useChatMenu();
  const group = groupKey(s);
  const reorder = useMemo((): DragItem => ({ kind: 'chat', key: s.id, group }), [s.id, group]);
  const swipe = useSwipe(s.id, !editing && !onSelect, reorder);
  const open = swipe.open;
  const running = indicator === 'running';
  const waiting = indicator === 'waiting';

  async function rename(title: string) {
    if (!title) return;
    try {
      await api.post(`/api/sessions/${s.id}/rename`, { title });
      patchSession(s.id, { title });
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  async function archive() {
    try {
      await api.post(`/api/sessions/${s.id}/archive`, { archived: !s.archived });
      patchSession(s.id, { archived: !s.archived });
      toast(s.archived ? 'Чат возвращён из архива' : 'Чат в архиве', 'ok');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  function onClick() {
    if (swipe.consumeClick() || editing) return;
    if (onSelect) onSelect(s.id);
    else navigate(`/s/${s.id}`);
  }

  return (
    <div
      className={`session-swipe${open ? ' open' : ''}${swipe.swiping ? ' swiping' : ''}${held ? ' drag-source' : ''}${nested ? ' nested' : ''}`}
      data-drag-kind="chat"
      data-drag-key={s.id}
      data-drag-group={group}
      data-drag-index={index}
    >
      {!onSelect && (
        <SwipeActions open={open} offset={swipe.offset}>
          <button
            className="swipe-btn rename"
            tabIndex={open ? 0 : -1}
            onClick={() => {
              setOpenRow(null);
              setEditing(true);
            }}
          >
            <IconEdit size={17} />
            Имя
          </button>
          <button
            className="swipe-btn archive"
            tabIndex={open ? 0 : -1}
            onClick={() => {
              setOpenRow(null);
              void archive();
            }}
          >
            {s.archived ? <IconUnarchive size={17} /> : <IconArchive size={17} />}
            {s.archived ? 'Вернуть' : 'В архив'}
          </button>
        </SwipeActions>
      )}
      <div
        className={`session-row${active ? ' active' : ''}${swipe.swiping ? ' dragging' : ''}${onSelect ? ' selectable' : ''}`}
        style={swipe.style}
        role={onSelect ? 'checkbox' : 'button'}
        aria-label={onSelect ? s.title : undefined}
        aria-checked={onSelect ? Boolean(selected) : undefined}
        tabIndex={0}
        onClick={onClick}
        onContextMenu={!editing && !onSelect ? context.open : undefined}
        onKeyDown={(e) => {
          if (e.currentTarget !== e.target || (e.key !== 'Enter' && !(onSelect && e.key === ' '))) return;
          e.preventDefault();
          onClick();
        }}
        onPointerDown={(e) => !editing && !onSelect && dragByMouse(e, reorder)}
        {...swipe.handlers}
      >
        {onSelect && <span className="session-check" aria-hidden="true">{selected && <IconCheck size={12} />}</span>}
        <div className="session-title">
          {s.teamChat && !nested && <span title="Чат команды" role="img" aria-label="Чат команды"><IconTeam size={14}/></span>}
          {s.live && <IconTerminal size={13} className="live-icon" aria-label="Открыт в терминале" />}
          <span className={`session-engine ${chatEngine(s)}`} role="img" aria-label={ENGINE_NAMES[chatEngine(s)]} title={`Чат ${ENGINE_NAMES[chatEngine(s)]}`}>
            {s.engine === 'gemini' ? <IconSparkle size={14} /> : s.engine === 'codex' ? <IconOpenAI size={14} /> : <IconClaude size={14} />}
          </span>
          {markArchived && <IconArchive size={13} className="archived-icon" aria-label="В архиве" />}
          {editing ? (
            <InlineEdit value={s.title} onSave={(t) => void rename(t)} onDone={() => setEditing(false)} />
          ) : (
            <ScrollingTitle text={s.title} />
          )}
          {!editing && <ChatStatusDot status={indicator} />}
        </div>
        {!editing && (
          <div className="session-meta">
            {running && !waiting ? (
              <span className="session-typing">
                <IconPenWrite size={12} className="session-typing-icon" />
                <span>Печатает <span className="session-typing-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span></span>
              </span>
            ) : (
              <span>{relTime(s.updatedAt)}</span>
            )}
            <span className="session-cost">{s.cost ? money(s.cost) : ''}</span>
          </div>
        )}
        {!editing && !onSelect && context.trigger}
        {context.menu(<>
          <button onClick={onClick}><IconChevron size={15}/> Открыть</button>
          <button onClick={() => navigate('/new?from=' + s.id)}><IconCopy size={15}/> Создать форк</button>
          <button onClick={() => setEditing(true)}><IconEdit size={15}/> Переименовать</button>
          <button onClick={archive}>{s.archived ? <IconUnarchive size={15}/> : <IconArchive size={15}/>}
            {s.archived ? 'Вернуть из архива' : 'В архив'}</button>
        </>)}
        {!editing && !onSelect && (
          <div className="row-actions">
            {context.trigger}
            <button
              className="icon-btn tiny"
              title="Переименовать"
              aria-label="Переименовать"
              onClick={(e) => {
                e.stopPropagation();
                setEditing(true);
              }}
            >
              <IconEdit size={13} />
            </button>
            <button
              className="icon-btn tiny"
              title={s.archived ? 'Вернуть из архива' : 'В архив'}
              aria-label={s.archived ? 'Вернуть из архива' : 'В архив'}
              onClick={(e) => {
                e.stopPropagation();
                void archive();
              }}
            >
              {s.archived ? <IconUnarchive size={13} /> : <IconArchive size={13} />}
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

/** Touch: a long press on a group header picks it up to drag. */
function useHoldToDrag(item: DragItem, enabled: boolean) {
  const hold = useRef<{ x: number; y: number; lastY: number; timer: number } | null>(null);
  const swallowUntil = useRef(0);
  const release = () => {
    if (hold.current) clearTimeout(hold.current.timer);
    hold.current = null;
  };
  const handlers =
    touchUI && enabled
      ? {
          onTouchStart: (e: React.TouchEvent) => {
            if ((e.target as Element).closest('button, input')) return;
            const p = e.touches[0];
            const row = e.currentTarget as HTMLElement;
            const target = e.target;
            const h = { x: p.clientX, y: p.clientY, lastY: p.clientY, timer: 0 };
            h.timer = window.setTimeout(() => {
              if (hold.current !== h) return;
              hold.current = null;
              if (dragByTouch(item, row, target, h.lastY, () => (swallowUntil.current = Date.now() + 400))) navigator.vibrate?.(10);
            }, 500);
            hold.current = h;
          },
          onTouchMove: (e: React.TouchEvent) => {
            const h = hold.current;
            if (!h) return;
            const p = e.touches[0];
            h.lastY = p.clientY;
            if (Math.abs(p.clientX - h.x) > 8 || Math.abs(p.clientY - h.y) > 8) {
              clearTimeout(h.timer);
              hold.current = null;
            }
          },
          onTouchEnd: release,
          onTouchCancel: release,
        }
      : {};
  return { handlers, consumeClick: () => Date.now() < swallowUntil.current };
}

function GroupRow({ row, home, held, onToggle }: { row: Extract<ListRow, { type: 'group' }>; home?: string; held: boolean; onToggle: (cwd: string) => void }) {
  const [editing, setEditing] = useState(false);
  const telegram = useStore(s => s.bootstrap?.telegramLinearFolder === row.cwd);
  const reorder = useMemo((): DragItem => ({ kind: 'group', key: row.cwd }), [row.cwd]);
  const hold = useHoldToDrag(reorder, !editing);

  async function rename(name: string) {
    try {
      // Empty name resets to the folder name.
      await api.post('/api/projects/name', { cwd: row.cwd, name });
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  return (
    <div
      className={`group-row${row.collapsed ? ' collapsed' : ''}${held ? ' drag-source' : ''}`}
      role="button"
      tabIndex={0}
      data-drag-kind="group"
      data-drag-key={row.cwd}
      data-drag-index={row.index}
      onClick={() => !editing && !hold.consumeClick() && onToggle(row.cwd)}
      onPointerDown={(e) => !editing && dragByMouse(e, reorder)}
      title={row.cwd ? shortPath(row.cwd, home) : undefined}
      {...hold.handlers}
    >
      <IconChevron size={11} className="group-chev" />
      <IconFolder size={13} className="group-icon" />
      {editing ? (
        <InlineEdit value={row.custom ? row.name : ''} placeholder={baseName(row.cwd)} onSave={(n) => void rename(n)} onDone={() => setEditing(false)} />
      ) : (
        <span className="group-name ellipsis">{row.name}</span>
      )}
      {!editing && telegram && <span className="group-source" title="Личные чаты задач Linear из Telegram">Telegram</span>}
      {!editing && <span className="group-count">{row.count}</span>}
      {!editing && row.cwd && (
        <span className="row-actions">
          <button
            className="icon-btn tiny"
            title="Переименовать группу"
            aria-label="Переименовать группу"
            onClick={(e) => {
              e.stopPropagation();
              setEditing(true);
            }}
          >
            <IconEdit size={12} />
          </button>
          <button
            className="icon-btn tiny"
            title="Новый чат в этой папке"
            aria-label="Новый чат в этой папке"
            onClick={(e) => {
              e.stopPropagation();
              handoff.newChatCwd = row.cwd;
              handoff.newChatMac = row.mac;
              navigate('/new');
            }}
          >
            <IconPlus size={13} />
          </button>
        </span>
      )}
    </div>
  );
}

function TeamGroupRow({ row, held, onToggle }: { row: Extract<ListRow, { type: 'team-group' }>; held: boolean; onToggle: (key: string) => void }) {
  const reorder = useMemo((): DragItem => ({ kind: 'group', key: row.key }), [row.key]);
  const hold = useHoldToDrag(reorder, true);

  return (
    <div
      className={`group-row team-group-row${row.collapsed ? ' collapsed' : ''}${held ? ' drag-source' : ''}`}
      role="button"
      tabIndex={0}
      aria-expanded={!row.collapsed}
      data-drag-kind="group"
      data-drag-key={row.key}
      data-drag-index={row.index}
      onClick={() => !hold.consumeClick() && onToggle(row.key)}
      onKeyDown={(e) => {
        if (e.currentTarget !== e.target || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onToggle(row.key);
      }}
      onPointerDown={(e) => dragByMouse(e, reorder)}
      title={`Команда · ${row.name}`}
      {...hold.handlers}
    >
      <IconChevron size={11} className="group-chev" />
      <IconTeam size={14} className="group-icon" />
      <span className="group-name ellipsis">{row.name}</span>
      <span className="group-count">{row.count}</span>
      <span className="row-actions">
        <button
          className="icon-btn tiny"
          title="Новый чат команды"
          aria-label="Новый чат команды"
          onClick={(e) => {
            e.stopPropagation();
            navigate('/team/new');
          }}
        >
          <IconPlus size={13} />
        </button>
      </span>
    </div>
  );
}

function TeamRepoRow({ row, onToggle }: { row: Extract<ListRow, { type: 'team-repo' }>; onToggle: (key: string) => void }) {
  return (
    <div
      className={`group-row team-repo-row${row.collapsed ? ' collapsed' : ''}`}
      role="button"
      tabIndex={0}
      aria-expanded={!row.collapsed}
      onClick={() => onToggle(row.key)}
      onKeyDown={(e) => {
        if (e.currentTarget !== e.target || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onToggle(row.key);
      }}
      title={row.name}
    >
      <IconChevron size={11} className="group-chev" />
      <IconFolder size={13} className="group-icon" />
      <span className="group-name ellipsis">{row.name}</span>
      <span className="group-count">{row.count}</span>
      <span className="row-actions">
        <button
          className="icon-btn tiny"
          title={row.repoId ? `Новый чат · ${row.name}` : 'Новый чат команды'}
          aria-label={row.repoId ? `Новый чат · ${row.name}` : 'Новый чат команды'}
          onClick={(e) => {
            e.stopPropagation();
            navigate(newTeamChat(row.repoId || null));
          }}
        >
          <IconPlus size={13} />
        </button>
      </span>
    </div>
  );
}

// ---------- terminals: pinned under the chat list ----------

const TerminalRow = memo(function TerminalRow({ t, active, home }: { t: TerminalItem; active: boolean; home?: string }) {
  const [editing, setEditing] = useState(false);
  const swipe = useSwipe(`t:${t.id}`, !editing);
  return (
    <div className={`session-swipe${swipe.open ? ' open' : ''}${swipe.swiping ? ' swiping' : ''}`}>
      <SwipeActions open={swipe.open} offset={swipe.offset} inline>
        <button
          className="swipe-btn rename"
          tabIndex={swipe.open ? 0 : -1}
          onClick={() => {
            setOpenRow(null);
            setEditing(true);
          }}
        >
          <IconEdit size={13} />
          Имя
        </button>
        <button
          className="swipe-btn close"
          tabIndex={swipe.open ? 0 : -1}
          onClick={() => {
            setOpenRow(null);
            void closeTerminal(t);
          }}
        >
          <IconX size={13} />
          Закрыть
        </button>
      </SwipeActions>
      <div
        className={`session-row term-row${active ? ' active' : ''}${swipe.swiping ? ' dragging' : ''}`}
        style={swipe.style}
        role="button"
        tabIndex={0}
        title={shortPath(t.cwd, home)}
        onClick={() => !swipe.consumeClick() && !editing && navigate(`/t/${t.id}`)}
        onKeyDown={(e) => e.key === 'Enter' && !editing && navigate(`/t/${t.id}`)}
        {...swipe.handlers}
      >
        <div className="session-title">
          {editing ? (
            <InlineEdit value={t.title} placeholder={terminalTitle({ ...t, title: '' }, home)} onSave={(v) => void renameTerminal(t.id, v)} onDone={() => setEditing(false)} />
          ) : (
            <span className="ellipsis">{terminalTitle(t, home)}</span>
          )}
          {!editing && t.command && <span className="term-cmd">{t.command}</span>}
        </div>
        {!editing && (
          <div className="row-actions">
            <button
              className="icon-btn tiny"
              title="Переименовать"
              aria-label="Переименовать"
              onClick={(e) => {
                e.stopPropagation();
                setEditing(true);
              }}
            >
              <IconEdit size={13} />
            </button>
            <button
              className="icon-btn tiny"
              title="Закрыть терминал"
              aria-label="Закрыть терминал"
              onClick={(e) => {
                e.stopPropagation();
                void closeTerminal(t);
              }}
            >
              <IconX size={13} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

function TerminalSection({ activeId, home }: { activeId: string | null; home?: string }) {
  const terminals = useStore((s) => s.terminals);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(TERMINALS_COLLAPSED_KEY) === '1');

  const toggle = () => {
    setCollapsed(!collapsed);
    try {
      localStorage.setItem(TERMINALS_COLLAPSED_KEY, collapsed ? '0' : '1');
    } catch {
      /* storage unavailable */
    }
  };

  return (
    <div className="term-section">
      <div className={`group-row term-group${collapsed ? ' collapsed' : ''}`} role="button" tabIndex={0} onClick={toggle} onKeyDown={(e) => e.key === 'Enter' && toggle()}>
        <IconChevron size={11} className="group-chev" />
        <IconTerminal size={13} className="group-icon" />
        <span className="group-name ellipsis">Терминалы</span>
        {terminals.length > 0 && <span className="group-count">{terminals.length}</span>}
        <button
          className="icon-btn tiny term-add"
          title="Новый терминал"
          aria-label="Новый терминал"
          onClick={(e) => {
            e.stopPropagation();
            void openTerminal();
          }}
        >
          <IconPlus size={13} />
        </button>
      </div>
      {!collapsed && terminals.length > 0 && (
        <div className="term-list">
          {terminals.map((t) => (
            <TerminalRow key={t.id} t={t} active={t.id === activeId} home={home} />
          ))}
        </div>
      )}
    </div>
  );
}

export function Sidebar({ onClose }: { onClose: () => void }) {
  const { active: teamView, project, setup } = useTeamSpace();
  const sessions = useStore((s) => s.sessions);
  const loaded = useStore((s) => s.sessionsLoaded);
  const activity = useStore((s) => s.activity);
  const computerPending = useStore((s) => s.computerPending);
  const chatSeen = useStore((s) => s.chatSeen);
  const connected = useStore((s) => s.connected);
  const names = useStore((s) => s.projectNames);
  const order = useStore((s) => s.sidebarOrder);
  const home = useStore((s) => s.bootstrap?.home);
  const route = useRoute();
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const searchText = query.trim();
  const [historySearch, setHistorySearch] = useState<{ query: string; result?: HistorySearch; error?: string; pendingMore?: boolean }>();
  const loadingMore = useRef<AbortController | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<'active' | 'archive'>('active');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [moveOpen, setMoveOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const held = useDragView();
  // While a group is dragged, every group is folded to its header: the whole list is in reach.
  const draggedGroup = held?.moving && held.item.kind === 'group' ? held.item.key : null;
  const virtuoso = useRef<VirtuosoHandle>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const listEl = useRef<HTMLDivElement>(null);
  /** A group let go: once the list unfolds again, scroll it back under the finger. */
  const dropped = useRef<{ cwd: string; top: number } | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {
      /* storage unavailable */
    }
  }, [collapsed]);

  useEffect(() => {
    if (!searching || searchText.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api.get<HistorySearch>(`/api/sessions/search?${new URLSearchParams({ q: searchText })}`, controller.signal).then(
        (result) => { if (!controller.signal.aborted) setHistorySearch({ query: searchText, result }); },
        (error) => { if (!controller.signal.aborted) setHistorySearch({ query: searchText, error: (error as Error).message }); },
      );
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      loadingMore.current?.abort();
      loadingMore.current = null;
    };
  }, [searching, searchText]);

  function searchMore() {
    const cursor = historySearch?.result?.nextCursor;
    if (loadingMore.current || !cursor || historySearch.query !== searchText) return;
    const controller = new AbortController();
    loadingMore.current = controller;
    setHistorySearch({ ...historySearch, pendingMore: true, error: undefined });
    const params = new URLSearchParams({ q: searchText, cursor });
    api.get<HistorySearch>(`/api/sessions/search?${params}`, controller.signal).then(
      (page) => {
        if (controller.signal.aborted) return;
        setHistorySearch((old) => {
          if (old?.query !== searchText || !old.result) return old;
          const seen = new Set(old.result.matches.map((match) => match.sessionId));
          const matches = old.result.matches.concat(page.matches.filter((match) => !seen.has(match.sessionId)));
          return { query: searchText, result: { ...page, matches } };
        });
      },
      (e) => {
        if (controller.signal.aborted) return;
        setHistorySearch((old) => old?.query === searchText ? { ...old, pendingMore: false, error: (e as Error).message } : old);
      },
    ).finally(() => { if (loadingMore.current === controller) loadingMore.current = null; });
  }

  const toggle = useCallback((cwd: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(cwd)) next.add(cwd);
      return next;
    });
  }, []);

  // Chats grouped by working directory, groups and chats in the order the user dragged them into.
  // Team chats live under one collapsible team section, nested by repository.
  const rows = useMemo((): ListRow[] => {
    const q = query.trim().toLowerCase();
    const shown = (s: SessionItem) => {
      // The search covers both tabs: they are hidden while it is open.
      if (!q && (tab === 'archive' ? !s.archived : s.archived)) return false;
      const name = (s.cwd && names[s.cwd]) || '';
      return (
        !q ||
        s.title.toLowerCase().includes(q) ||
        (s.firstPrompt || '').toLowerCase().includes(q) ||
        (s.lastPrompt || '').toLowerCase().includes(q) ||
        (s.cwd || '').toLowerCase().includes(q) ||
        name.toLowerCase().includes(q) ||
        (s.teamName || '').toLowerCase().includes(q) ||
        (s.teamRepo?.name || '').toLowerCase().includes(q) ||
        s.id.startsWith(q)
      );
    };
    const out: ListRow[] = [];
    let index = 0;
    for (const g of arrangeSessions(sessions.values(), order)) {
      if (g.kind === 'team') {
        const repos = g.repos
          .map((repo) => ({ ...repo, list: repo.list.filter(shown) }))
          .filter((repo) => repo.list.length > 0);
        const total = repos.reduce((sum, repo) => sum + repo.list.length, 0);
        if (!total) continue;
        const teamCollapsed = draggedGroup !== null || (!q && collapsed.has(g.key));
        out.push({ type: 'team-group', key: g.key, name: g.name, count: total, collapsed: teamCollapsed, index: index++ });
        if (!teamCollapsed) {
          for (const repo of repos) {
            const repoCollapsed = !q && collapsed.has(repo.key);
            out.push({ type: 'team-repo', key: repo.key, repoId: repo.repoId, name: repo.name, count: repo.list.length, collapsed: repoCollapsed });
            if (!repoCollapsed) {
              const expanded = expandedGroups.has(repo.key);
              const visible = q || expanded ? repo.list : repo.list.slice(0, PROJECT_CHAT_LIMIT);
              visible.forEach((s, i) => out.push({ type: 'session', s, index: i, markArchived: Boolean(q) && s.archived, nested: true }));
              if (!q && repo.list.length > PROJECT_CHAT_LIMIT) out.push({ type: 'more', cwd: repo.key, expanded, nested: true });
            }
          }
        }
        continue;
      }
      const list = g.list.filter(shown);
      if (!list.length) continue;
      const cwd = g.cwd;
      // While searching every group is open, so matches are never hidden.
      const isCollapsed = draggedGroup !== null || (!q && collapsed.has(cwd));
      const custom = Boolean(cwd && names[cwd]);
      out.push({ type: 'group', cwd, name: custom ? names[cwd] : cwd ? baseName(cwd) : 'Без папки', count: list.length, collapsed: isCollapsed, custom, index: index++, mac: list.every((s) => s.target === 'mac') });
      if (!isCollapsed) {
        const expanded = expandedGroups.has(cwd);
        const visible = q || expanded ? list : list.slice(0, PROJECT_CHAT_LIMIT);
        visible.forEach((s, i) => out.push({ type: 'session', s, index: i, markArchived: Boolean(q) && s.archived }));
        if (!q && list.length > PROJECT_CHAT_LIMIT) out.push({ type: 'more', cwd, expanded });
      }
    }
    return out;
  }, [sessions, order, query, tab, names, collapsed, expandedGroups, draggedGroup]);

  const onDragEnd = useCallback((item: DragItem, target: DropTarget | null, top: number) => {
    if (item.kind === 'group') dropped.current = { cwd: item.key, top };
    if (!target) return;
    // The full order, both tabs: the move is made next to a neighbour the user saw, which keeps hidden rows in place.
    const all = arrangeSessions(getState().sessions.values(), getState().sidebarOrder);
    if (item.kind === 'group') {
      const keys = all.map((g) => (g.kind === 'team' ? g.key : g.cwd));
      void saveSidebarOrder({ groups: moveKey(keys, item.key, target) });
    } else {
      const list = all
        .flatMap((g) => (g.kind === 'team' ? g.repos.map((r) => ({ key: r.key, list: r.list })) : [{ key: g.cwd, list: g.list }]))
        .find((x) => x.key === item.group)?.list;
      if (list) void saveSidebarOrder({ cwd: item.group, chats: moveKey(list.map((s) => s.id), item.key, target) });
    }
  }, []);

  const dragEnabled = !teamView && !query.trim() && !selecting;
  useEffect(() => setDragHost({ scroller: () => scroller.current, enabled: dragEnabled, onEnd: onDragEnd }));
  useEffect(() => {
    if (teamView || !listEl.current) return;
    const off = holdScrollWhileDragging(listEl.current);
    return () => {
      off();
      cancelDrag();
    };
  }, [teamView]);

  /** Puts a group header at `top` (viewport px, kept inside the list), as the list folds or unfolds under a held group. */
  const keepUnder = (cwd: string, top: number) => {
    const i = rows.findIndex((r) => (r.type === 'group' && r.cwd === cwd) || (r.type === 'team-group' && r.key === cwd));
    const box = scroller.current?.getBoundingClientRect();
    if (i >= 0 && box) virtuoso.current?.scrollToIndex({ index: i, align: 'start', offset: box.top - Math.max(box.top, Math.min(box.bottom - 40, top)) });
  };
  useLayoutEffect(() => {
    const p = dragPointer();
    if (draggedGroup === null || !p) return;
    keepUnder(draggedGroup, p.y - p.grab);
    // A short folded list can't scroll that far: then the held copy goes to where its header ended up.
    let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(snapToHeld)));
    return () => cancelAnimationFrame(frame);
  }, [draggedGroup]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const d = dropped.current;
    if (!d || draggedGroup !== null) return;
    dropped.current = null;
    keepUnder(d.cwd, d.top);
  }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps

  const openSearch = () => {
    // Focused within the tap itself, or iOS won't bring up the keyboard.
    flushSync(() => setSearching(true));
    searchInput.current?.focus();
  };
  const closeSearch = () => {
    setQuery('');
    setSearching(false);
    setHistorySearch(undefined);
  };

  const selectedChats = useMemo(() => {
    const chats: SessionItem[] = [];
    for (const id of selected) {
      const chat = sessions.get(id);
      if (chat) chats.push(chat);
    }
    return chats;
  }, [selected, sessions]);
  const toggleChat = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  function toggleSelection() {
    if (selecting) setSelected(new Set());
    else {
      cancelDrag();
      setOpenRow(null);
    }
    setSelecting(!selecting);
  }

  function chatsMoved(ids: string[], cwd: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
    if (ids.length === selectedChats.length) setSelecting(false);
    setCollapsed((prev) => {
      if (!prev.has(cwd)) return prev;
      const next = new Set(prev);
      next.delete(cwd);
      return next;
    });
    setExpandedGroups((prev) => new Set(prev).add(cwd));
  }

  const activeId = route.name === 'session' ? route.id : null;
  const listRows = useMemo(() => {
    if (searchText.length < 2) return rows;
    const searchRows: SearchRow[] = [];
    const current = historySearch?.query === searchText ? historySearch : undefined;
    searchRows.push({ type: 'search-heading', key: 'messages', text: 'Сообщения' });
    if (!current) searchRows.push({ type: 'search-note', key: 'pending', text: 'Ищем в истории…' });
    else if (current.error) searchRows.push({ type: 'search-note', key: 'error', text: current.error });
    if (current?.result) {
      searchRows.push(...current.result.matches.map((match): SearchRow => ({ type: 'search-match', key: match.sessionId, match })));
      if (!current.result.matches.length) searchRows.push({ type: 'search-note', key: 'empty', text: current.result.nextCursor ? 'В просмотренных сообщениях совпадений нет' : 'Совпадений в сообщениях нет' });
      if (current.result.nextCursor) searchRows.push({ type: 'search-more', key: 'more', pending: Boolean(current.pendingMore) });
      else if (current.result.truncated) searchRows.push({ type: 'search-note', key: 'truncated', text: 'Часть истории сейчас недоступна для поиска.' });
    }
    if (rows.length) searchRows.push({ type: 'search-heading', key: 'chats', text: 'Чаты' });
    return [...searchRows, ...rows];
  }, [historySearch, rows, searchText]);

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <div className="brand">
          <span>AI</span>
          <span className={`conn ${connected ? 'on' : 'off'}`} />
        </div>
        <div className="sidebar-head-actions">
          <button className="icon-btn" onClick={() => location.reload()} title="Обновить страницу" aria-label="Обновить страницу">
            <IconReset size={15} />
          </button>
          <AccessMenu />
          <button
            className="icon-btn"
            onClick={() => navigate('/browser')}
            aria-current={route.name === 'browser' ? 'page' : undefined}
            aria-label="Браузер"
            title="Браузер"
          >
            <IconGlobe size={15} />
          </button>
          <button className="icon-btn only-mobile" onClick={onClose} aria-label="Закрыть меню">
            <IconX />
          </button>
        </div>
      </div>
      <div className="tabs scope-tabs" role="group" aria-label="Раздел чатов">
        <button className={!teamView ? 'on' : ''} aria-pressed={!teamView} onClick={() => { if (teamView) navigate('/new'); }}>Мои чаты</button>
        <button className={teamView ? 'on' : ''} aria-pressed={teamView} onClick={() => navigate('/team')}><IconTeam size={15}/>Команда</button>
      </div>
      <div className="new-chat-row">
        <button className="btn btn-primary new-chat" onClick={() => navigate(teamView ? project ? '/team/new' : '/team' : '/new')}>
          <IconPlus /> {teamView ? setup ? 'Подключить команду' : 'Новый чат команды' : 'Новый чат'}
        </button>
        <button
          className={`btn schedules-btn${route.name === 'schedules' || route.name === 'schedule' ? ' on' : ''}`}
          onClick={() => navigate('/schedules')}
          title="Запланированные задачи"
          aria-label="Запланированные задачи"
        >
          <IconClock size={17} />
        </button>
      </div>
      {teamView ? <TeamSidebar/> : <>
      <div className="sidebar-filters">
        {searching ? (
          <div className="search">
            <IconSearch size={14} />
            <input
              ref={searchInput}
              placeholder="Поиск по чатам и сообщениям"
              aria-label="Поиск по чатам и сообщениям"
              maxLength={256}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && closeSearch()}
              onBlur={() => !query.trim() && closeSearch()}
            />
            <button className="icon-btn tiny" onMouseDown={(e) => e.preventDefault()} onClick={closeSearch} aria-label="Закрыть поиск">
              <IconX size={13} />
            </button>
          </div>
        ) : (
          <>
            <div className="tabs">
              <button className={tab === 'active' ? 'on' : ''} onClick={() => setTab('active')}>Чаты</button>
              <button className={tab === 'archive' ? 'on' : ''} onClick={() => setTab('archive')}>
                Архив
              </button>
            </div>
            {!selecting && (
              <button className="search-btn" onClick={openSearch} title="Поиск по чатам и сообщениям" aria-label="Поиск по чатам и сообщениям">
                <IconSearch size={15} />
              </button>
            )}
            <button className="btn btn-small" onClick={toggleSelection}
              aria-label={selecting ? 'Завершить выбор чатов' : 'Выбрать чаты'} aria-pressed={selecting}
              disabled={!selecting && !sessions.size}>
              {selecting ? 'Готово' : 'Выбрать'}
            </button>
          </>
        )}
      </div>
      {selecting && (
        <div className="sidebar-selection">
          <span role="status">{selectedChats.length ? `Выбрано ${selectedChats.length}` : 'Отметьте чаты'}</span>
          <button className="btn btn-small btn-primary" disabled={!selectedChats.length} onClick={() => setMoveOpen(true)}>
            <IconFolder size={14} /> Перенести
          </button>
        </div>
      )}
      <div className="session-list" ref={listEl}>
        {!loaded ? (
          <div className="empty-note">Загрузка…</div>
        ) : !listRows.length ? (
          <div className="empty-note">{query ? 'Ничего не найдено' : tab === 'archive' ? 'Архив пуст' : 'Чатов пока нет'}</div>
        ) : (
          <Virtuoso
            ref={virtuoso}
            scrollerRef={(el) => {
              scroller.current = el instanceof HTMLElement ? el : null;
            }}
            data={listRows}
            computeItemKey={(_, r) => ('key' in r ? `${r.type}:${r.key}` : r.type === 'session' ? r.s.id : `${r.type}:${r.cwd}`)}
            itemContent={(_, r) => {
              if (r.type === 'search-heading') return <div className="search-section-title">{r.text}</div>;
              if (r.type === 'search-note') return <div className="search-note" role="status">{r.text}</div>;
              if (r.type === 'search-more') return <div className="search-note"><button className="btn btn-small" disabled={r.pending} onClick={searchMore}>{r.pending ? 'Ищем…' : 'Искать дальше'}</button></div>;
              if (r.type === 'search-match') {
                const match = r.match;
                const chat = sessions.get(match.sessionId);
                return (
                  <button type="button" className="search-message" onClick={() => {
                    searchInput.current?.blur();
                    const params = match.messageId ? `?${new URLSearchParams({ message: match.messageId, ...(match.engine ? { engine: match.engine } : {}) })}` : '';
                    navigate(`/s/${match.sessionId}${params}`);
                  }}>
                    <span className="search-message-title ellipsis">{chat?.title || match.title || `Чат ${ENGINE_NAMES[chatEngine(match)]}`}</span>
                    <span className="search-message-snippet"><SearchSnippet snippet={match.snippet} query={searchText} /></span>
                  </button>
                );
              }
              return r.type === 'group' ? (
                <GroupRow row={r} home={home} held={held?.moving === true && held.item.kind === 'group' && held.item.key === r.cwd} onToggle={toggle} />
              ) : r.type === 'team-group' ? (
                <TeamGroupRow row={r} held={held?.moving === true && held.item.kind === 'group' && held.item.key === r.key} onToggle={toggle} />
              ) : r.type === 'team-repo' ? (
                <TeamRepoRow row={r} onToggle={toggle} />
              ) : r.type === 'more' ? (
                <button
                  type="button"
                  className={`group-more${r.nested ? ' nested' : ''}`}
                  aria-expanded={r.expanded}
                  onClick={() => setExpandedGroups((prev) => {
                    const next = new Set(prev);
                    if (!next.delete(r.cwd)) next.add(r.cwd);
                    return next;
                  })}
                >
                  {r.expanded ? 'Показать меньше' : 'Показать ещё'}
                </button>
              ) : (
                <SessionRow
                  s={r.s}
                  index={r.index}
                  active={r.s.id === activeId}
                  indicator={localChatIndicator(activity[r.s.id], computerPending[r.s.id]?.length ?? 0, chatSeen[r.s.id] ?? 0, r.s.id === activeId)}
                  held={held?.moving === true && held.item.key === r.s.id}
                  markArchived={r.markArchived}
                  nested={r.nested}
                  selected={selecting && selected.has(r.s.id)}
                  onSelect={selecting ? toggleChat : undefined}
                />
              );
            }}
            increaseViewportBy={400}
          />
        )}
      </div>
      </>}
      <TerminalSection activeId={route.name === 'terminal' ? route.id : null} home={home} />
      <div className="sidebar-foot">
        <RateLimitMini />
        <SystemMini />
        <div className="foot-links">
          <button className={`foot-link${route.name === 'files' ? ' on' : ''}`} onClick={() => navigate('/files')}>
            <IconFolder size={15} /> Файлы
          </button>
          {!desktopMode().unified && <button className={`foot-link${route.name === 'settings' ? ' on' : ''}`} onClick={() => navigate('/settings')}>
            <IconSettings size={15} /> Настройки
          </button>}
        </div>
      </div>
      {moveOpen && (
        <ChatMoveDialog chats={selectedChats} onClose={() => setMoveOpen(false)} onMoved={chatsMoved} />
      )}
    </aside>
  );
}
import { desktopMode } from '../lib/desktop';
