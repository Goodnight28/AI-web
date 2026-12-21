import type { ComputerInfo } from '../../../server/src/computer/protocol';
import type { PendingRequest } from './types';
import { useSyncExternalStore } from 'react';
import { api } from './api';
import { socket } from './ws';
import type { SidebarOrder } from './order';
import { toast } from './toast';
import type { AccessToggle, Activity, Bootstrap, BusySendMode, CodexLimits, Engine, RateLimits, ScheduledTask, SessionItem, SessionSettings, SystemNow, TerminalItem, UpdateStatus } from './types';

interface GlobalState {
  computers: ComputerInfo[];
  computerPending: Record<string, PendingRequest[]>;
  bootstrap: Bootstrap | null;
  sessions: Map<string, SessionItem>;
  sessionsLoaded: boolean;
  activity: Activity;
  rateLimits: RateLimits | null;
  /** host CPU / memory / disk, pushed every few seconds */
  system: SystemNow | null;
  connected: boolean;
  /** the server has a newer frontend build than the one running in this tab */
  updateAvailable: boolean;
  /** server auto-update status, release history, and pending "What's new" */
  updates: UpdateStatus | null;
  /** custom sidebar group names by working directory */
  projectNames: Record<string, string>;
  sidebarOrder: SidebarOrder;
  /** web terminals (tmux sessions), oldest first */
  terminals: TerminalItem[];
  /** scheduled tasks; null until first loaded */
  schedules: ScheduledTask[] | null;
  /** site and Tailscale toggles; empty when none are set up */
  access: AccessToggle[];
  /** server timestamps when each chat (sessionId or "team:<id>") was last viewed */
  chatSeen: Record<string, number>;
  /** default action when sending a message while an agent is responding */
  busySendMode: BusySendMode;
}

const SEEN_KEY = 'cw:chat-seen';
function readChatSeen(): Record<string, number> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}
function writeChatSeen(seen: Record<string, number>) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    /* storage unavailable */
  }
}

let state: GlobalState = {
  computers: [],
  computerPending: {},
  bootstrap: null,
  sessions: new Map(),
  sessionsLoaded: false,
  activity: {},
  rateLimits: null,
  system: null,
  connected: false,
  updateAvailable: false,
  updates: null,
  projectNames: {},
  sidebarOrder: { groups: [], chats: {} },
  terminals: [],
  schedules: null,
  access: [],
  chatSeen: readChatSeen(),
  busySendMode: 'steer',
};

let activeChatKey: string | null = null;
function isTabVisible() {
  return typeof document === 'undefined' || !document.hidden;
}

export function markChatSeen(key: string, at?: number) {
  const stamp = Math.max(at ?? 0, toServerTime(Date.now()));
  if ((state.chatSeen[key] ?? 0) >= stamp) return;
  const next = { ...state.chatSeen, [key]: stamp };
  const keys = Object.keys(next);
  if (keys.length > 500) {
    keys.sort((a, b) => next[b] - next[a]);
    for (const old of keys.slice(500)) delete next[old];
  }
  writeChatSeen(next);
  set({ chatSeen: next });
}

export function setActiveChat(key: string | null) {
  activeChatKey = key;
  if (key && isTabVisible()) {
    markChatSeen(key, state.activity[key]?.repliedAt);
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (isTabVisible() && activeChatKey) {
      markChatSeen(activeChatKey, state.activity[activeChatKey]?.repliedAt);
    }
  });
}

const ownBuild = document.querySelector('script[type="module"][src*="/index-"]')?.getAttribute('src') || '';

/** Reload into a new deploy — right away if the tab is in the background, else on leaving it. */
function checkBuild(build: unknown) {
  if (!ownBuild || typeof build !== 'string' || !build || build === ownBuild) return;
  if (document.hidden) {
    location.reload();
    return;
  }
  if (state.updateAvailable) return;
  set({ updateAvailable: true });
  document.addEventListener('visibilitychange', () => document.hidden && location.reload());
}
const listeners = new Set<() => void>();

function set(patch: Partial<GlobalState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useStore<T>(select: (s: GlobalState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => select(state),
  );
}

export function getState() {
  return state;
}

export async function loadSessions() {
  const r = await api.get<{ sessions: SessionItem[]; activity: Activity; sidebarOrder: SidebarOrder }>('/api/sessions');
  set({ sessions: new Map(r.sessions.map((s) => [s.id, s])), sessionsLoaded: true, activity: r.activity, sidebarOrder: r.sidebarOrder ?? state.sidebarOrder });
  if (activeChatKey && isTabVisible() && r.activity[activeChatKey]?.repliedAt) {
    markChatSeen(activeChatKey, r.activity[activeChatKey].repliedAt);
  }
}

/** Server clock minus browser clock, for timestamps the server hands out. */
let clockOffset = 0;
export const toLocalTime = (serverMs: number) => serverMs - clockOffset;
export const toServerTime = (localMs: number) => localMs + clockOffset;

export function rememberCodexSettings(settings: SessionSettings) {
  if (state.bootstrap) set({ bootstrap: { ...state.bootstrap, codexLastUsed: { ...settings } } });
}

export function rememberGeminiSettings(settings: SessionSettings) {
  if (state.bootstrap) set({ bootstrap: { ...state.bootstrap, geminiLastUsed: { ...settings } } });
}

/** Remember a successful creation immediately: navigating to /new need not wait for another bootstrap. */
export function rememberNewChat(engine: Engine, cwd: string, settings: SessionSettings) {
  const boot = state.bootstrap;
  if (!boot) return;
  set({ bootstrap: { ...boot,
    lastUsed: { ...boot.lastUsed, ...(engine === 'claude' ? settings : {}), engine, cwd },
    ...(engine === 'codex' ? { codexLastUsed: { ...settings, engine } } : {}),
    ...(engine === 'gemini' ? { geminiLastUsed: { ...settings, engine } } : {}),
  } });
}

export async function loadBootstrap() {
  // the zone tells the server what "12:00" means for scheduled tasks set up from the command line
  const b = await api.get<Bootstrap>(`/api/bootstrap?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`);
  if (b.serverTime) clockOffset = b.serverTime - Date.now();
  set({
    computers: b.computers ?? [],
    bootstrap: b,
    activity: b.activity,
    rateLimits: b.rateLimits,
    projectNames: b.projectNames || {},
    access: b.access || [],
    ...(b.updates ? { updates: b.updates } : {}),
    ...(b.busySendMode === 'steer' || b.busySendMode === 'queue' ? { busySendMode: b.busySendMode } : {}),
  });
  if (activeChatKey && isTabVisible() && b.activity[activeChatKey]?.repliedAt) {
    markChatSeen(activeChatKey, b.activity[activeChatKey].repliedAt);
  }
  // The server could not list models (probe failed): the picker would be empty, so ask again.
  if (!b.models.length) setTimeout(() => void loadBootstrap().catch(() => {}), 30_000);
  return b;
}

/** Обновляет `bootstrap.codex` по сообщению сервера; без bootstrap (ещё не загружен) ничего не делает — он придёт уже свежим. */
function patchCodex(patch: Partial<NonNullable<Bootstrap['codex']>>) {
  const b = state.bootstrap;
  if (!b?.codex) return;
  const codex = { ...b.codex, ...patch };
  if (codex.pending === undefined) delete codex.pending;
  set({ bootstrap: { ...b, codex } });
}

export function recordCodexLimits(limits: CodexLimits | null) {
  patchCodex({ limits });
}

export async function loadSchedules() {
  const r = await api.get<{ tasks: ScheduledTask[] }>('/api/schedules');
  set({ schedules: r.tasks });
}

export function setSchedules(schedules: ScheduledTask[]) {
  set({ schedules });
}

export function setAccessToggles(access: AccessToggle[]) {
  set({ access });
}

export function setTerminals(terminals: TerminalItem[]) {
  set({ terminals });
}

export function setUpdates(updates: UpdateStatus) {
  set({ updates });
}

export async function markWhatsNewSeen() {
  const cur = state.updates;
  if (cur?.pendingWhatsNew) {
    set({ updates: { ...cur, pendingWhatsNew: null } });
  }
  try {
    const next = await api.post<UpdateStatus>('/api/updates/seen', {});
    set({ updates: next });
  } catch {
    // non-fatal
  }
}

export function patchSession(id: string, patch: Partial<SessionItem>) {
  patchSessions([id], patch);
}

export function patchSessions(ids: string[], patch: Partial<SessionItem>) {
  if (!ids.some((id) => state.sessions.has(id))) return;
  const sessions = new Map(state.sessions);
  for (const id of ids) {
    const cur = sessions.get(id);
    if (cur) sessions.set(id, { ...cur, ...patch });
  }
  set({ sessions });
}

export async function saveBusySendMode(mode: BusySendMode): Promise<boolean> {
  const prev = state.busySendMode;
  set({ busySendMode: mode });
  try {
    const r = await api.post<{ busySendMode: BusySendMode }>('/api/preferences', { busySendMode: mode });
    set({ busySendMode: r.busySendMode });
    return true;
  } catch (err) {
    if (state.busySendMode === mode) set({ busySendMode: prev });
    toast((err as Error).message, 'error');
    return false;
  }
}

/** Saves a dragged order: all groups, or the chats of one group. Shown right away, undone if the server refuses. */
export async function saveSidebarOrder(change: { groups: string[] } | { cwd: string; chats: string[] }) {
  const prev = state.sidebarOrder;
  const next = 'groups' in change ? { ...prev, groups: change.groups } : { ...prev, chats: { ...prev.chats, [change.cwd]: change.chats } };
  set({ sidebarOrder: next });
  try {
    await api.post('/api/sidebar-order', change);
  } catch (err) {
    // Unless something newer has arrived meanwhile.
    if (state.sidebarOrder === next) set({ sidebarOrder: prev });
    toast((err as Error).message, 'error');
  }
}

let started = false;
export function startGlobalFeed() {
  if (started) return socket.start();
  started = true;
  socket.onStatus((connected) => {
    set({ connected });
    if (connected) void loadSessions().catch(() => {});
    // pushes missed while offline: a run may have happened
    if (connected && state.schedules) void loadSchedules().catch(() => {});
  });
  socket.on((msg) => {
    switch (msg.type) {
      case 'hello':
        set({
          activity: msg.activity,
          rateLimits: msg.rateLimits ?? state.rateLimits,
          system: msg.system ?? state.system,
          ...(msg.updates ? { updates: msg.updates } : {}),
          ...(msg.busySendMode === 'steer' || msg.busySendMode === 'queue' ? { busySendMode: msg.busySendMode } : {}),
        });
        if (activeChatKey && isTabVisible() && msg.activity?.[activeChatKey]?.repliedAt) {
          markChatSeen(activeChatKey, msg.activity[activeChatKey].repliedAt);
        }
        checkBuild(msg.build);
        break;
      case 'preferences':
        if (msg.busySendMode === 'steer' || msg.busySendMode === 'queue') {
          set({ busySendMode: msg.busySendMode });
        }
        break;
      case 'update_status':
        if (msg.status) set({ updates: msg.status });
        break;
      case 'build':
        checkBuild(msg.build);
        break;
      case 'project_names':
        set({ projectNames: msg.names || {} });
        break;
      case 'sidebar_order':
        if (msg.order) set({ sidebarOrder: msg.order });
        break;
      case 'terminals':
        set({ terminals: msg.terminals || [] });
        break;
      case 'schedules':
        set({ schedules: msg.tasks || [] });
        break;
      case 'access':
        set({ access: msg.toggles || [] });
        break;
      case 'computers':
        setComputers(msg.computers);
        break;
      case 'computer_pending':
        setComputerPending(msg.sessionId, msg.pending);
        break;
      case 'activity':
        set({ activity: msg.activity });
        if (activeChatKey && isTabVisible() && msg.activity?.[activeChatKey]?.repliedAt) {
          markChatSeen(activeChatKey, msg.activity[activeChatKey].repliedAt);
        }
        break;
      case 'rate_limit':
        if ((msg.engine ?? 'claude') === 'codex') patchCodex({ limits: msg.limits ?? null });
        else if (msg.rateLimits) set({ rateLimits: msg.rateLimits });
        break;
      case 'codex':
        // `pending` снимаем: сервер теперь знает, вошли ли
        patchCodex({ loggedIn: Boolean(msg.loggedIn), models: msg.models || [], limits: msg.limits ?? null, pending: undefined });
        break;
      case 'system':
        if (msg.system) set({ system: msg.system });
        break;
      case 'sessions': {
        const sessions = new Map(state.sessions);
        for (const s of msg.upserts as SessionItem[]) sessions.set(s.id, s);
        for (const id of msg.removed as string[]) sessions.delete(id);
        set({ sessions });
        break;
      }
    }
  });
  socket.start();
}

export function setComputers(computers: ComputerInfo[]) { set({ computers }); }
export function setComputerPending(id: string, pending: PendingRequest[]) { set({ computerPending: { ...state.computerPending, [id]: pending } }); }
