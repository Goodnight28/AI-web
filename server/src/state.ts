import { STATE_FILE, readJson, writeJsonSync } from './config.ts';
import type { Engine, UserContent } from './engine.ts';
import type { ComputerInfo, ComputerBinding } from './computer/protocol.ts';

/** Valid values depend on the model and engine; routes check them against the model's list. */
export type EffortLevel = string;
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto';
export type BusySendMode = 'steer' | 'queue';

export interface SessionSettings {
  computerBinding?: string;
  /** Native tools run on the VPS. Each Mac has a separate, optional folder grant. */
  computerWorkspace?: 'vps';
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  /** fast mode (faster output, billed as extra usage) */
  fast?: boolean;
  engine?: Engine;
}

export interface MobileDevice {
  id: string;
  publicKey: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface WebSession {
  deviceId?: string;
  id: string;
  createdAt: number;
  lastSeenAt: number;
  ip: string;
  userAgent: string;
}

export type Repeat = 'once' | 'daily' | 'weekly';

/** A prompt that starts a new chat on a schedule. Times are wall clock in `tz`, the browser's zone when it was saved. */
export interface ScheduledTask {
  id: string;
  name: string;
  cwd: string;
  prompt: string;
  settings: SessionSettings;
  repeat: Repeat;
  /** 'HH:MM' */
  time: string;
  /** 'YYYY-MM-DD', for a one-off */
  date?: string;
  /** weekdays for 'weekly', 0 = Sunday */
  days?: number[];
  tz: string;
  enabled: boolean;
  createdAt: number;
  /** absent while disabled; in the past after downtime, then it runs at once */
  nextRunAt?: number;
  lastRun?: { at: number; chatId?: string; error?: string };
}

export interface SidebarOrder {
  groups: string[];
  chats: Record<string, string[]>;
}

export interface MacChat {
  cwd: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface GeminiContext {
  used: number;
  size: number;
}

export interface GeminiChat {
  cwd: string;
  createdAt: number;
  updatedAt: number;
  prompts: number;
  title?: string;
  titleSource?: 'custom' | 'ai';
  firstPrompt?: string;
  lastPrompt?: string;
  nativeId?: string;
  lastEntry?: string;
  context?: GeminiContext;
}

export interface ReleaseNoteEntry {
  version: string;
  commit?: string;
  publishedAt?: string;
  summary: string;
  notes: string;
}

export interface PendingWhatsNew {
  fromVersion?: string;
  toVersion: string;
  installedAt: number;
  seen: boolean;
  releases: ReleaseNoteEntry[];
}

export interface UpdatesState {
  previousVersion?: string;
  installedVersion?: string;
  installedAt?: number;
  backupDir?: string;
  verified?: boolean;
  telegramNotifiedVersion?: string;
  pendingWhatsNew?: PendingWhatsNew;
  history: ReleaseNoteEntry[];
}

export interface AppState {
  computers: Record<string, ComputerInfo>;
  computerBindings: Record<string, ComputerBinding>;
  archived: Record<string, number>;
  sessionSettings: Record<string, SessionSettings>;
  /** Рабочие папки перенесённых чатов. История остаётся в хранилище движка. */
  sessionFolders: Record<string, string>;
  /** keyed by sha256(cookie token) */
  webSessions: Record<string, WebSession>;
  mobileDevices?: MobileDevice[];
  knownIps: string[];
  totpLastStep: number;
  defaults: SessionSettings & { cwd?: string };
  /** Last Codex choices, kept separate from Claude's defaults. */
  codexDefaults?: SessionSettings;
  geminiDefaults?: SessionSettings;
  geminiChats?: Record<string, GeminiChat>;
  /** custom names for project groups in the sidebar, by working directory */
  projectNames: Record<string, string>;
  /** the user's sidebar order: groups by working directory ('' = no folder), chat ids per group. Anything missing goes on top. */
  sidebarOrder?: SidebarOrder;
  /** Telegram chat bot (`bot` = its id): topic per chat, when writing was unlocked with a 2FA code, polling offset */
  chatBot: { bot: string; pairing?: string; topics: Record<string, number>; unlockedAt: number; offset: number };
  schedules: ScheduledTask[];
  /** chats run by a non-Claude engine, by chat id; absent = Claude */
  engines: Record<string, Engine>;
  macChats: Record<string, MacChat>;
  /** the time zone of the browser that last opened the app: `claude-web schedule` times go by it */
  browserZone?: string;
  /** automatic server update state, release history and post-update "What's new" state */
  updates?: UpdatesState;
  /** default behavior for messages sent while an agent is working: steer immediately or enqueue */
  busySendMode?: BusySendMode;
  /** paused/waiting message queues persisted across graceful server restarts */
  savedQueues?: Record<string, Array<{ uuid: string; content: UserContent; at: number }>>;
}

const EMPTY: AppState = {
  computers: {},
  computerBindings: {},
  archived: {},
  sessionSettings: {},
  sessionFolders: {},
  webSessions: {},
  knownIps: [],
  totpLastStep: 0,
  defaults: {},
  projectNames: {},
  chatBot: { bot: '', topics: {}, unlockedAt: 0, offset: 0 },
  schedules: [],
  engines: {},
  macChats: {},
};

class StateStore {
  data: AppState;
  private timer: NodeJS.Timeout | null = null;

  constructor() {
    this.data = { ...EMPTY, ...readJson<Partial<AppState>>(STATE_FILE, {}) };
  }

  /** Debounced. Writes are synchronous so an older snapshot can never land after a newer one. */
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        writeJsonSync(STATE_FILE, this.data);
      } catch (err) {
        console.error('state save failed', err);
      }
    }, 250);
  }

  /** For security-relevant changes (TOTP step, revocations) that must not be lost on crash. */
  saveNow() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    writeJsonSync(STATE_FILE, this.data);
  }
}

export const state = new StateStore();
