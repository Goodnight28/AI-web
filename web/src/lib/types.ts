import type { ComputerInfo, ComputerBindingView } from '../../../server/src/computer/protocol.ts';

export interface UsageBucket {
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type Engine = 'claude' | 'codex' | 'gemini';
export type BusySendMode = 'steer' | 'queue';

export interface SessionItem {
  teamChat?: boolean;
  teamName?: string;
  teamRepo?: { id: string; name: string };
  id: string;
  /** absent means 'claude' */
  engine?: Engine;
  target?: 'mac';
  computer?: ComputerBindingView;
  cwd: string | null;
  projectDir: string;
  title: string;
  titleSource: string;
  firstPrompt?: string;
  lastPrompt?: string;
  createdAt: number;
  updatedAt: number;
  prompts: number;
  /** partly estimated from token prices until Claude Code writes its own figure */
  cost: number;
  tokens: UsageBucket;
  lastModel?: string;
  contextTokens?: number;
  /** Codex: окно контекста модели */
  contextWindow?: number;
  contextEstimate?: boolean;
  baseTokens?: number;
  size: number;
  archived: boolean;
  live: { pid: number; entrypoint?: string } | null;
}

export interface ClientBlock {
  type: 'text' | 'thinking' | 'tool_use' | string;
  text?: string;
  id?: string;
  name?: string;
  input?: any;
  truncated?: boolean;
  /** Live streaming output for an in-flight tool before its persisted tool_result arrives. */
  liveOutput?: string;
  /** Live execution status for an in-flight tool block. */
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
}

export interface ChatFile {
  batch: string;
  slot: string;
  name: string;
}

export interface ClientItem {
  seq: number;
  uuid: string;
  kind: 'user' | 'assistant' | 'system' | 'compact' | 'queued';
  ts?: string;
  text?: string;
  images?: { ref: string; mediaType: string }[];
  files?: ChatFile[];
  command?: { name: string; args: string };
  output?: string;
  msgId?: string;
  itemId?: string;
  model?: string;
  effort?: string;
  blockIndex?: number;
  /** Codex thread/read captured this block before item/completed. */
  provisional?: boolean;
  /** Local display row backed by a growing stream block. */
  streaming?: boolean;
  blocks?: ClientBlock[];
  usage?: UsageBucket;
  /** prompt-cache lifetime in seconds, if this call wrote to the cache */
  cacheTtl?: number;
  synthetic?: boolean;
  apiError?: boolean;
  subtype?: string;
  level?: string;
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
}

export interface ToolResult {
  text: string;
  isError: boolean;
  truncated: boolean;
  length: number;
  images: number;
  imageRefs?: { ref: string; mediaType: string }[];
}

export interface WindowResult {
  total: number;
  epoch: number;
  start: number;
  items: ClientItem[];
  toolResults: Record<string, ToolResult>;
  missing?: boolean;
}

export type EffortLevel = string;
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto' | 'dontAsk';

export interface SessionSettings {
  /** absent means 'claude' */
  engine?: Engine;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  fast?: boolean;
}

export type Repeat = 'once' | 'daily' | 'weekly';

/** A prompt that starts a new chat on a schedule; times are wall clock in `tz`. */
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
  /** server clock */
  nextRunAt?: number;
  lastRun?: { at: number; chatId?: string; error?: string };
}

export interface PendingRequest {
  id: string;
  toolName: string;
  toolUseId?: string;
  input: any;
  title?: string;
  description?: string;
  displayName?: string;
  decisionReason?: string;
  blockedPath?: string;
  canAlwaysAllow: boolean;
  createdAt: number;
  subagent: boolean;
}

export interface StreamBlock {
  i: number;
  itemId?: string;
  type: string;
  name?: string;
  text: string;
  input?: any;
  inputJson?: boolean;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
}

export interface StreamSnapshot {
  msgId: string;
  /** Local: the runner finished; text may still be waiting for history. */
  ended?: boolean;
  model?: string;
  effort?: string;
  blocks: StreamBlock[];
}

export type RunnerStatus = 'starting' | 'idle' | 'running' | 'requires_action' | 'closed' | 'error';

export interface InflightMessage {
  uuid: string;
  text: string;
  images: number;
  files?: ChatFile[];
  at: number;
}

export interface RunnerState {
  goal?: GoalInfo | null;
  goalError?: string;
  sessionId: string;
  cwd: string;
  status: RunnerStatus;
  busySince?: number;
  capacityRetry?: { attempt: number; retryAt: number };
  inflight: InflightMessage[];
  /** waiting for the turn to end; the server sends each one when the previous turn is over */
  queued?: InflightMessage[];
  settings: SessionSettings;
  model?: string;
  context?: { used: number; size: number };
  subagents?: SubagentInfo[];
  pending: PendingRequest[];
  compacting: boolean;
  fast?: { state: 'off' | 'cooldown' | 'on'; reason?: string };
  error?: string;
  stream: StreamSnapshot | null;
  lastResult?: { subtype: string; isError: boolean; costUsd: number; durationMs: number; turns: number; errors?: string[]; interrupted?: boolean; capacityError?: boolean; turnId?: string };
}

export interface GoalInfo {
  threadId: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface SubagentInfo {
  id: string;
  name: string;
  task: string;
  status: 'running' | 'waiting' | 'completed' | 'stopped' | 'failed' | 'unknown';
  updatedAt: number;
  model?: string;
  depth?: number;
}

export interface ModelInfo {
  value: string;
  /** Exact version for new selections when the provider also accepts a moving alias. */
  pickerValue?: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: EffortLevel[];
  supportsFastMode?: boolean;
  /** Codex: стандартное доступное окно модели без расширения до 1М. */
  defaultContextWindow?: number;
  /** Codex: значение `serviceTier` быстрого режима */
  fastTier?: string;
  /** Codex: модель по умолчанию */
  isDefault?: boolean;
}

export interface CodexWindow {
  usedPercent: number;
  /** мс с эпохи */
  resetsAt?: number;
  windowMinutes?: number;
}

export interface CodexLimits {
  primary?: CodexWindow;
  secondary?: CodexWindow;
  plan?: string;
  resetCredits?: {
    availableCount: number;
    credits: { id: string; title: string; expiresAt?: number }[] | null;
  };
}

export interface SlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  aliases?: string[];
  builtin?: boolean;
}

export interface RateLimits {
  fiveHour?: { utilization: number; resetsAt?: number };
  sevenDay?: { utilization: number; resetsAt?: number };
  status?: string;
  at: number;
}

export interface DiskInfo {
  mount: string;
  device: string;
  total: number;
  used: number;
  /** free space an unprivileged user can still write */
  avail: number;
}

export interface SystemNow {
  at: number;
  /** busy share of all cores, 0–100 */
  cpu: number;
  cores: number;
  load: number[];
  mem: { total: number; used: number; cache: number; swapTotal: number; swapUsed: number };
  disk: DiskInfo | null;
}

export interface ProcInfo {
  pid: number;
  name: string;
  cmd: string;
  /** share of the whole machine, 0–100 */
  cpu: number;
  rss: number;
  /** chat this process belongs to */
  session?: string;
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

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'current'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'waiting_idle'
  | 'restarting'
  | 'error';

export interface UpdateStatus {
  currentVersion: string;
  commit?: string;
  publishedAt?: string;
  autoUpdate: boolean;
  managedInstall: boolean;
  phase: UpdatePhase;
  availableVersion?: string;
  availableSummary?: string;
  availableNotes?: string;
  progress?: number;
  error?: string;
  checkedAt?: number;
  installedAt?: number;
  pendingWhatsNew: PendingWhatsNew | null;
  history: ReleaseNoteEntry[];
}

export interface Bootstrap {
  computers?: ComputerInfo[];
  home: string;
  codexMac?: { cwd: string };
  defaults: {
    model?: string;
    effortLevel?: string;
    modelSettings: Record<string, { effortLevel?: string }>;
    permissionMode?: string;
    subscription: boolean;
  };
  lastUsed: SessionSettings & { cwd?: string; engine?: Engine };
  codexLastUsed?: SessionSettings;
  geminiLastUsed?: SessionSettings;
  models: ModelInfo[];
  efforts: EffortLevel[];
  modes: PermissionMode[];
  projects: string[];
  rateLimits: RateLimits | null;
  activity: Activity;
  telegram: boolean;
  telegramLinearFolder?: string;
  serverTime?: number;
  projectNames?: Record<string, string>;
  /** absent while an older server is still running */
  access?: AccessToggle[];
  /** voice input is installed on the server; absent while an older server is still running */
  voice?: boolean;
  /** absent while an older server is still running */
  codex?: { configured: boolean; loggedIn: boolean; pending?: true; limits: CodexLimits | null; models: ModelInfo[]; modes: PermissionMode[] };
  gemini?: { configured: boolean; loggedIn: boolean; plan?: string; models: ModelInfo[]; modes: PermissionMode[] };
  updates?: UpdateStatus;
  busySendMode?: BusySendMode;
}

/** A site on this host or Tailscale, switched with claude-web-access (see server/src/access.ts). */
export interface AccessToggle {
  id: string;
  kind: 'site' | 'tailscale';
  name: string;
  port?: number;
  url?: string;
  tailscaleUrl?: string;
  on: boolean;
  /** server ms */
  since?: number;
  /** server ms: when it switches itself off */
  until?: number;
  /** a failed "off" the server could not finish: access may still be partly open */
  error?: string;
}

export type Activity = Record<string, { status: RunnerStatus; pending: number; repliedAt?: number }>;

export interface TerminalItem {
  id: string;
  /** custom name, '' when unset */
  title: string;
  cwd: string;
  /** foreground process, '' when it's just the shell */
  command: string;
  createdAt: number;
}
