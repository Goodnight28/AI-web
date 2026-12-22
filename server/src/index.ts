import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { MAX_FRAME_BYTES } from './computer/protocol.ts';
import { registerDesktopDownloads, DESKTOP_DOWNLOAD_ROUTE } from './desktop-downloads.ts';
import { desktopAuthRoutes, DESKTOP_PUBLIC_ROUTES } from './desktop-auth-routes.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCompress from '@fastify/compress';
import { renameSession } from '@anthropic-ai/claude-agent-sdk';
import type { IPty } from '@lydell/node-pty';
import type { WebSocket } from 'ws';
import { LoginBrowser } from './login-browser.ts';
import { createBrowserRuntime, browserAvailability, LOGIN_BROWSER_DIR } from './login-browser-runtime.ts';
import { ClaudeLogin, codexLoginAdapter } from './login-providers.ts';
import { claudeExecutable } from './claude-cli.ts';
import { registerLoginBrowserRoutes } from './login-browser-routes.ts';
import { WorkBrowser, registerWorkBrowserRoutes } from './work-browser.ts';
import { geminiAccount } from './gemini/account.ts';
import { geminiLoginAdapter } from './gemini/browser-login.ts';
import { geminiHistory } from './gemini/history.ts';
import { registerGeminiAccount } from './gemini/login.ts';
import { geminiLimits } from './gemini/quota.ts';
import { GEMINI_MODES, GeminiRunner } from './gemini/runner.ts';
import { geminiError } from './gemini/transport.ts';
import { registerConnectors } from './connectors.ts';
import { connectorLogin } from './connector-oauth.ts';
import { googleLogin } from './google-auth.ts';
import { googleSetup, sheetsSetup } from './google-setup.ts';
import { withConnectorConfig } from './computer/config.ts';
import { registerGoogleControl } from './google-tools.ts';
import { registerGitHubAccount } from './github-account.ts';
import { AgentBrowser, agentBrowserConfig, registerAgentBrowserControl, registerAgentBrowserRoutes } from './agent-browser.ts';
import { GitChangesError, gitWorkspaceChanges, gitWorkspaceFileDiff, repository } from './git-changes.ts';
import { chatWorktreeOptions, createChatWorktree, listGitBranches, type ChatWorktree } from './git-worktree.ts';
import { MOBILE_COOKIE, MOBILE_PUBLIC, mobileRoutes } from './mobile-auth.ts';
import { AuthService, COOKIE_NAME } from './auth.ts';
import { searchLocal } from './history-worker.ts';
import { HistorySearchCursors, legacyEntry, untilSearchAbort, type HistorySource } from './history-search.ts';
import { CODEX_MODES, ChatError, CodexHistories, adoptHistory, codexModels, codexRunnerFactory, codexThreadCwd, openCodexChat, parseCodexSettings, prepareCodex, resolveEngine as resolveEngineOf, updateCodexSettings, withinMs } from './codex/chats.ts';
import { CodexRunner, skillCommands } from './codex/runner.ts';
import { ArchiveCleanup, detachIdleCodexThread } from './codex/archive-cleanup.ts';
import { CAPACITY_CONTINUE, savedCapacityTurnId } from './codex/capacity.ts';
import { CodexCatalog } from './codex/catalog.ts';
import { CodexHost } from './codex/host.ts';
import { registerProviderInstallRoutes } from './provider-install.ts';
import { ComputerError, ComputerManager } from './computer/manager.ts';
import { registerComputerControl, registerComputerRoutes } from './computer/routes.ts';
import { CodexAutoUpdater, readCodexCliVersion } from './codex/auto-update.ts';
import { codexConfigArgs, codexThreadConfig, projectSkillRoot, syncCodexEnv } from './codex/env-sync.ts';
import { CodexAccount } from './codex/account.ts';
import { CodexTitles } from './codex/titles.ts';
import { ClaudeTitles, GeminiTitles } from './chat-titles.ts';
import { buildListItems, diffItems, engineFor, type ListItem } from './sessionlist.ts';
import type { ChatRunner, Engine, UserContent } from './engine.ts';
import type { AppServer } from './codex/appserver.ts';
import { ChatBot, type SendResult } from './chatbot.ts';
import { DATA_DIR, CLAUDE_DIR, CLAUDE_JSON, CODEX_HOME_DIR, CODEX_MAC_SOCKET, CONTROL_SOCKET, DEFAULT_CONFIG, WEB_DIST, cachedFile, ensureDirs, loadConfig, saveConfig, saveTelegramBinding, type Config } from './config.ts';
import { ServerUpdater } from './updater.ts';
import { RunnerManager, probe, probeUsage, type DraftTurn, type InflightMessage, type PermissionDecision, type RunnerState } from './runner.ts';
import { state, type BusySendMode, type EffortLevel, type PermissionMode, type ScheduledTask, type SessionSettings, type SidebarOrder } from './state.ts';
import { Telegram, escapeHtml } from './telegram.ts';
import { snapshot as chatSnapshot } from './team/sync.ts';
import { Team, teamRoutes } from './team/service.ts';
import type { BotChoice, BotModel } from './team/models.ts';
import { telegramSettingsRoutes } from './telegram-settings.ts';
import { TERMINAL_ID_RE, TerminalManager } from './terminals.ts';
import { IndexCache, SessionCatalog, LIMITS, liveProcesses, type HistoryIndex, type SessionSummary } from './transcripts.ts';
import { claudeDefaults, rateLimits, recordPlanUsage, recordRateLimitStatus } from './usage.ts';
import { registerUsageRoutes } from './usage-routes.ts';
import { disks, historySince, onSample, saveHistory, systemNow, topProcesses } from './system.ts';
import { disposition, registerFileRoutes } from './files.ts';
import { AttachmentError, parseChatUploads, readChatUpload, saveChatUploads, splitChatFiles } from './chat-attachments.ts';
import { enableMobileAccess, listAccess, registerAccessRoutes, type AccessToggle } from './access.ts';
import { Scheduler, registerScheduleRoutes, validZone } from './schedules.ts';
import type { CodexLimits, CodexModelInfo } from './codex/account.ts';
import { registerCodexContextRoutes } from './codex/context.ts';
import { GoalError, parseGoalUpdate, registerGoalRoutes } from './codex/goals.ts';
import type { ThreadGoal } from './codex/gen/v2/ThreadGoal.ts';
import { registerSubagentRoutes } from './subagents.ts';
import { ClaudeSubagents } from './claude-subagents.ts';
import { CodexSubagents } from './codex/subagents.ts';
import { CodexSubagentRollouts } from './codex/subagent-rollouts.ts';
import { registerVoiceRoutes, transcriber } from './voice.ts';
import { registerVisualizationRoutes, visualizationConfig } from './visualization.ts';

ensureDirs();
let config: Config = loadConfig();
const getConfig = () => config;

const telegram = new Telegram(getConfig, (a) => auth.telegramAction(a));
const auth = new AuthService(getConfig, telegram);
const catalog = new SessionCatalog();
// Владелец процесса app-server: запускается лениво (вход, чат Codex), пока CLI не установлен — не трогается.
// Окружение Codex-чата берётся из Claude (см. codex/env-sync.ts). Инструкции и скиллы синхронизируются при каждом
// запуске app-server и при открытии чата. Серверы MCP (глобальные и проекта) идут через `config` треда, а не через `-c`:
// секреты не попадают в аргументы процесса, правки `~/.claude.json` видны со следующего чата без перезапуска. В `-c`
// только имя файла проектных инструкций (читается при запуске процесса).
const syncCodexEnvSafe = () => {
  try {
    syncCodexEnv({ claudeDir: CLAUDE_DIR, claudeJson: CLAUDE_JSON, codexHome: CODEX_HOME_DIR, includeMcp: false });
  } catch (e) {
    console.error('[codex] окружение из Claude:', e instanceof Error ? e.message : e);
  }
};
const codexHost: CodexHost = new CodexHost({
  getConfig,
  codexHome: CODEX_HOME_DIR,
  extraArgs: () => {
    syncCodexEnvSafe();
    return codexConfigArgs();
  },
  projectEnv: async (cwd) => {
    syncCodexEnvSafe();
    let effective: { config: Record<string, unknown> } | undefined;
    try { effective = await codexHost.server()?.request<{ config: Record<string, unknown> }>('config/read', { cwd, includeLayers: false }, 5000); }
    catch {
      console.error('[codex] настройки для общего окружения не прочитаны: память и замена скиллов отложены');
      return { config: withConnectorConfig(agentBrowserConfig(codexThreadConfig({ claudeJson: CLAUDE_JSON, cwd }))), skillRoot: projectSkillRoot(cwd) };
    }
    const inherited = codexThreadConfig({ claudeJson: CLAUDE_JSON, claudeDir: CLAUDE_DIR, codexHome: CODEX_HOME_DIR, cwd, baseConfig: effective?.config });
    return { config: withConnectorConfig(agentBrowserConfig(visualizationConfig(inherited))), skillRoot: projectSkillRoot(cwd) };
  },
});
const codexRollouts = new CodexSubagentRollouts(CODEX_HOME_DIR);
const codexCatalog = new CodexCatalog(() => codexHost.server(), undefined, undefined, codexRollouts);
const codexAccount = new CodexAccount(() => codexHost.server(), () => codexHost.installed());
function onAiTitle(id: string, title: string) {
  team.renameIfUnnamed(id, title);
  void pushSessionDiffs();
}
const codexTitles = new CodexTitles(() => codexHost.server(), codexCatalog, () => codexAccount.models(), undefined, undefined, onAiTitle);
const claudeTitles = new ClaudeTitles({ catalog, claudePath: () => config.claudePath, onNamed: onAiTitle });
const geminiTitles = new GeminiTitles({
  find: (id) => geminiHistory.find(id),
  renameIfUnnamed: (id, title, source) => geminiHistory.renameIfUnnamed(id, title, source),
  geminiPath: () => config.geminiPath,
  onNamed: onAiTitle,
});
const macHost = new CodexHost({ getConfig, codexHome: CODEX_HOME_DIR, socketPath: CODEX_MAC_SOCKET });
const macAccount = new CodexAccount(() => macHost.server(), () => macHost.installed());
const isMacChat = (id: string) => Object.hasOwn(state.data.macChats, id);
const hostForChat = (id: string) => isMacChat(id) ? macHost : codexHost;
const macTarget = (id: string): 'mac' | undefined => isMacChat(id) ? 'mac' : undefined;

async function ensureMac() {
  if (!macHost.installed()) throw new ChatError(409, 'Подключение Mac не настроено в AI-web');
  try {
    return await withinMs(macHost.ensure(), 6000, 'Mac не ответил');
  } catch {
    throw new ChatError(503, 'Mac недоступен. Проверьте SSH-туннель и Codex на Mac.');
  }
}

async function macFolder(server: AppServer, value: unknown): Promise<string> {
  if (typeof value !== 'string' || !path.posix.isAbsolute(value) || value.includes('\0')) {
    throw new ChatError(400, 'Укажите абсолютный путь к папке на Mac');
  }
  const cwd = path.posix.normalize(value);
  try {
    const { isDirectory } = await server.request<{ isDirectory: boolean }>('fs/getMetadata', { path: cwd }, 5000);
    if (isDirectory) return cwd;
  } catch {
    if (!server.running) throw new ChatError(503, 'Соединение с Mac прервано');
  }
  throw new ChatError(400, 'Папка на Mac не найдена или недоступна');
}

function macSummary(id: string): SessionSummary | undefined {
  const chat = state.data.macChats[id];
  if (!chat) return;
  return {
    ...chat, id, engine: 'codex', projectDir: chat.cwd, titleSource: 'prompt',
    prompts: 0, size: 0, cost: 0, tokens: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    lastModel: state.data.sessionSettings[id]?.model,
  };
}

// Что из уведомлений app-server дописывается в историю Codex-чата
const CODEX_HISTORY_EVENTS = new Set(['item/started', 'item/completed', 'turn/completed']);
function watchCodexHistory(srv: AppServer) {
  srv.onNotification((method, p) => {
    if (!CODEX_HISTORY_EVENTS.has(method) || typeof p?.threadId !== 'string' || hostForChat(p.threadId).server() !== srv || engineOf(p.threadId) !== 'codex') return;
    void codexNotify(p.threadId, { method, params: p }).catch((err) => console.error('[codex] история чата:', err));
  });
}
codexHost.onRestart((srv) => {
  codexCatalog.sync();
  codexAccount.sync();
  void codexAccount.publishOverview(() => codexHost.ensure());
  codexTitles.sync();
  // подписка живёт, пока жив этот процесс
  watchCodexHistory(srv);
});
macHost.onRestart((srv) => {
  macAccount.sync();
  watchCodexHistory(srv);
});
const indexes = new IndexCache();
const terminals = new TerminalManager();
const chatbot = new ChatBot({
  getConfig,
  auth,
  alert: (html, buttons) => void telegram.notify(html, buttons),
  runners: () => runners,
  chat: (id) => {
    const engine = engineOf(id);
    if (engine === 'gemini') {
      const chat = geminiHistory.find(id);
      return chat && { title: chat.title || chat.firstPrompt || 'Чат Gemini', cwd: chatFolder(id, chat.cwd) };
    }
    const session = macSummary(id) ?? (engine === 'codex' ? codexCatalog.get(id) : catalog.get(id));
    return session && { ...session, cwd: chatFolder(id, session.cwd) ?? null };
  },
  folders: recentFolders,
  send: sendFromBot,
  create: createFromBot,
  codexConfigured: () => codexHost.installed(),
  rename: renameChat,
  webUrl: (id) => (config.publicOrigins[0] ? `${config.publicOrigins[0]}/s/${id}` : undefined),
});

const botFolder = path.join(DATA_DIR, 'telegram-linear');
const team = new Team({
  root: path.join(DATA_DIR, 'team'), projectsRoot: path.join(DATA_DIR, 'teams'), draft: draftIssue,
  models: engine => withinMs(botModels(engine), 12_000, 'Список моделей недоступен'),
  history: async id => {
    const idx = await sessionIndex(id);
    const win = idx ? await idx.window({ tail: 2000 }) : undefined;
    return win ? { items: win.items, start: win.start, engine: engineOf(id) } : undefined;
  },
  engine: engineOf,
  allowed: since => !auth.getLock() && auth.revokedBefore() < since,
  reserved: id => [config.telegram, config.chatBot].some(b => b.botToken.split(':')[0] === id),
});

function applyConfig(next: Config) {
  config = next;
  telegram.syncConfig();
  chatbot.syncConfig();
}
setInterval(() => applyConfig(loadConfig()), 10_000).unref();

const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODES: PermissionMode[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto', 'dontAsk'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const movingChats = new Set<string>();
const CHAT_MOVING = 'Чат переносится. Попробуйте ещё раз.';

function chatFolder(id: string, original: string): string;
function chatFolder(id: string, original: string | null | undefined): string | null | undefined;
function chatFolder(id: string, original: string | null | undefined) {
  return state.data.sessionFolders[id] ?? original;
}

// =====================================================================
// WebSocket hub
// =====================================================================

interface Client {
  ws: WebSocket;
  subs: Set<string>;
  sessionHash: string;
}
const clients = new Set<Client>();
const termSockets = new Map<WebSocket, string>();
function closeEndedSockets() {
  for (const c of clients) if (!auth.isAlive(c.sessionHash)) c.ws.close(4001, 'revoked');
  for (const [ws, hash] of termSockets) if (!auth.isAlive(hash)) ws.close(4001, 'revoked');
}

function send(c: Client, msg: unknown) {
  if (c.ws.readyState === 1) c.ws.send(JSON.stringify(msg));
}

const repliedAt = new Map<string, number>();
function recordReply(id: string) {
  repliedAt.delete(id);
  repliedAt.set(id, Date.now());
  if (repliedAt.size > 500) {
    const oldest = repliedAt.keys().next().value;
    if (oldest) repliedAt.delete(oldest);
  }
}

function emit(sessionId: string, event: Record<string, unknown>, drafting = false) {
  if (event.type === 'runner' && ['closed', 'error'].includes((event.state as any)?.status)) computers.cancel(sessionId);
  if (sessionId === '*') {
    if (event.type === 'rate_limit') {
      // An API call just happened: the plan usage moved. Refresh through a running process.
      recordRateLimitStatus(event.info);
      void refreshUsage(60_000, false);
    }
    return;
  }
  if (event.type === 'title_updated' && typeof event.title === 'string') {
    onAiTitle(sessionId, event.title);
    return;
  }
  if (event.type === 'runner' || event.type === 'turn_end') team.changed(sessionId);
  if (!drafting) chatbot.onEvent(sessionId, event);
  const msg: Record<string, unknown> = { ...event, sessionId };
  // the turn's final text is for the Telegram bot; tabs read it from the transcript
  delete msg.text;
  for (const c of clients) if (c.subs.has(sessionId)) send(c, msg);
  if (event.type === 'runner') {
    const status = (event.state as any)?.status;
    if (status === 'running' || status === 'starting') repliedAt.delete(sessionId);
    if (status === 'closed' || status === 'error') computers.cancel(sessionId);
    if (status !== 'closed') persistRunnerQueue(sessionId);
    if (status === 'idle' && codexHost.hasPendingReload()) {
      setImmediate(() => { if (codexHost.hasPendingReload()) codexHost.reloadWhenUnused(); }).unref();
    }
    scheduleActivity();
  }
  if (event.type === 'turn_end') {
    if (!drafting && !(event.result as any)?.interrupted) {
      recordReply(sessionId);
      scheduleActivity();
    }
    if (isMacChat(sessionId)) {
      state.data.macChats[sessionId].updatedAt = Date.now();
      state.save();
      void pushSessionDiffs();
    } else void refreshUsage(60_000, false);
  }
}

/** The deployed frontend build (its entry script name), so open tabs notice a redeploy. */
const currentBuild = cachedFile<string>(path.join(WEB_DIST, 'index.html'), (t) => /src="([^"]*\/index-[^"]+\.js)"/.exec(t)?.[1] || '', '');

// ---------- plan usage (5h / weekly limits) ----------

let usageFetching = false;
let lastProbeAt = 0;
let lastSentUsage = '';

function broadcastUsage() {
  const rl = rateLimits();
  const key = JSON.stringify(rl);
  if (key === lastSentUsage) return;
  lastSentUsage = key;
  for (const c of clients) send(c, { type: 'rate_limit', rateLimits: rl });
}

/**
 * Refetch when the data is older than `maxAgeMs`. Uses a running session process when
 * there is one; spawning a short-lived process is reserved for the slow periodic refresh.
 */
async function refreshUsage(maxAgeMs: number, allowProbe: boolean) {
  const age = Date.now() - (rateLimits()?.at || 0);
  if (usageFetching || age < maxAgeMs) return broadcastUsage();
  const runner = runners.all().find((r) => r.engine === 'claude' && r.state.status !== 'starting' && r.state.status !== 'closed' && r.state.status !== 'error');
  if (!runner && (!allowProbe || Date.now() - lastProbeAt < 9 * 60_000)) return broadcastUsage();
  usageFetching = true;
  try {
    if (!runner) lastProbeAt = Date.now();
    recordPlanUsage(await (runner ? runner.planUsage() : probeUsage(config)));
  } catch (err) {
    console.error('plan usage refresh failed:', (err as Error).message);
  } finally {
    usageFetching = false;
  }
  broadcastUsage();
}

// While someone has the UI open: pick up copies other Claude Code processes cached, and
// refetch every 10 minutes.
let announcedBuild = '';
setInterval(() => {
  if (clients.size) void refreshUsage(10 * 60_000, true);
  // A frontend rebuild without a server restart: tell open tabs.
  const build = currentBuild();
  if (announcedBuild && build !== announcedBuild) for (const c of clients) send(c, { type: 'build', build });
  announcedBuild = build;
}, 60_000).unref();

// Host load for the sidebar meters, every sample.
onSample((system) => {
  for (const c of clients) send(c, { type: 'system', system });
  // the expiry timer and manual switches change these files behind our back
  broadcastAccess();
});

// ---------- site and Tailscale access toggles ----------

let lastAccess = '';
function broadcastAccess(toggles: AccessToggle[] = listAccess(config.access)) {
  const key = JSON.stringify(toggles);
  if (key === lastAccess) return;
  lastAccess = key;
  for (const c of clients) send(c, { type: 'access', toggles });
}

let activityTimer: NodeJS.Timeout | null = null;
function scheduleActivity() {
  if (activityTimer) return;
  activityTimer = setTimeout(() => {
    activityTimer = null;
    const msg = { type: 'activity', activity: activity() };
    for (const c of clients) send(c, msg);
  }, 150);
}

const computers = new ComputerManager(state.data, () => state.saveNow(),
  (id) => runners.get(id)?.state.settings.permissionMode ?? state.data.sessionSettings[id]?.permissionMode ?? 'default',
  () => { for (const client of clients) send(client, { type: 'computers', computers: computers.list() }); void pushSessionDiffs(); },
  (id, pending) => emit(id, { type: 'computer_pending', pending }),
  (id) => movingChats.has(id) || isMacChat(id) ? undefined : vpsChatFolder(id),
);

function vpsChatFolder(id: string) {
  const active = runners.get(id);
  if (active) return active.cwd;
  const session = catalog.get(id) ?? codexCatalog.get(id) ?? geminiHistory.find(id);
  return session && chatFolder(id, session.cwd);
}

function usesComputerFolder(id: string) {
  const binding = computers.forSession(id);
  return Boolean(binding && binding.workspace !== 'vps');
}

const runners = new RunnerManager(getConfig, emit, scheduleActivity,
  { codex: codexRunnerFactory(codexHost, codexAccount), gemini: (opts) => new GeminiRunner(opts) }, codexRunnerFactory(macHost, macAccount));
const archiveCleanup = new ArchiveCleanup({
  archived: (id) => Boolean(state.data.archived[id]) && !movingChats.has(id),
  runner: (id) => runners.get(id),
  isCodex: (id) => engineOf(id) === 'codex',
  server: (id) => hostForChat(id).server(),
});
const archiveSweeps = new Set<CodexHost>();
async function sweepArchivedCodex(host = codexHost) {
  const server = host.server();
  if (!server || archiveSweeps.has(host)) return;
  archiveSweeps.add(host);
  try {
    let cursor: string | null = null;
    do {
      const page: { data: string[]; nextCursor: string | null } = await server.request('thread/loaded/list', { cursor, limit: 100 }, 10000);
      for (const id of page.data) {
        if (!state.data.archived[id] || hostForChat(id) !== host) continue;
        try { await archiveCleanup.clean(id); }
        catch (err) { console.error('[codex] не удалось выгрузить архивный чат:', (err as Error).message); }
      }
      cursor = page.nextCursor;
    } while (cursor && host.server() === server);
  } catch (err) {
    console.error('[codex] не удалось проверить архивные чаты:', (err as Error).message);
  } finally { archiveSweeps.delete(host); }
}
setInterval(() => {
  void sweepArchivedCodex();
  void sweepArchivedCodex(macHost);
}, 30_000).unref();
const codexHistories = new CodexHistories(
  (id) => hostForChat(id).server(),
  (id) => feeds.has(id) || Boolean(runners.get(id)),
  undefined,
  {
    claim: (id, item) => {
      const r = runners.get(id);
      if (r instanceof CodexRunner) r.claimUser(item);
    },
    uuidOf: (id, itemId) => {
      const r = runners.get(id);
      return r instanceof CodexRunner ? r.userUuidOf(itemId) : undefined;
    },
  },
);

function activity() {
  const out: Record<string, { status: string; pending: number; repliedAt?: number }> = {};
  for (const r of runners.all()) {
    const reply = repliedAt.get(r.sessionId);
    out[r.sessionId] = { status: r.state.status, pending: r.state.pending.length, ...(reply ? { repliedAt: reply } : {}) };
  }
  for (const [id, reply] of repliedAt) {
    if (!out[id]) out[id] = { status: 'idle', pending: 0, repliedAt: reply };
  }
  return out;
}

// =====================================================================
// Live transcript feeds: tail the JSONL of every session someone watches
// =====================================================================

interface Feed {
  sessionId: string;
  clients: Set<Client>;
  file?: string;
  idx?: HistoryIndex;
  watcher?: fs.FSWatcher;
  timer: NodeJS.Timeout;
  running: boolean;
  dirty: boolean;
  closed: boolean;
  debounce?: NodeJS.Timeout;
  /** clients that subscribed before the transcript file existed */
  waiting: Set<Client>;
  /**
   * What this feed has already broadcast. Kept separately from the index because
   * HTTP reads also call idx.update() and would otherwise "consume" new entries.
   */
  sentTotal: number;
  sentEpoch: number;
  sentResults: number;
}
const feeds = new Map<string, Feed>();

function feedSend(feed: Feed, msg: Record<string, unknown>) {
  const out = { ...msg, sessionId: feed.sessionId };
  for (const c of feed.clients) send(c, out);
}

function markSent(feed: Feed, idx: HistoryIndex) {
  if (feed.sentTotal !== idx.total || feed.sentEpoch !== idx.epoch) team.changed(feed.sessionId);
  feed.sentTotal = idx.total;
  feed.sentEpoch = idx.epoch;
  feed.sentResults = idx.resultCount;
}

async function feedCheck(feed: Feed) {
  if (feed.running) {
    feed.dirty = true;
    return;
  }
  feed.running = true;
  try {
    do {
      feed.dirty = false;
      if (feed.closed) return;
      if (engineOf(feed.sessionId) === 'codex') {
        // История Codex-чата не лежит в файле: обновления приходят через codexNotify, файла и fs.watch нет.
        const idx = codexHistoryFor(feed.sessionId) ?? (await codexEnsureHistory(feed.sessionId));
        if (feed.closed || !idx) return;
        const r = await adoptHistory(feed, idx, {
          markSent,
          broadcast: feedSend,
          sendTo: send,
        });
        if (r === 'closed') return;
        if (r === 'adopted') continue;
      }
      if (!feed.idx) {
        const file = geminiHistory.file(feed.sessionId) ?? await catalog.locate(feed.sessionId);
        if (!file || feed.closed) return;
        const idx = await indexes.acquire(file);
        if (feed.closed) {
          indexes.release(file);
          return;
        }
        feed.file = file;
        feed.idx = idx;
        try {
          feed.watcher = fs.watch(file, () => {
            clearTimeout(feed.debounce);
            feed.debounce = setTimeout(() => void feedCheck(feed), 30);
          });
        } catch {
          /* polling fallback still runs */
        }
        markSent(feed, idx);
        for (const c of feed.waiting) send(c, { type: 'reset', sessionId: feed.sessionId, epoch: idx.epoch });
        feed.waiting.clear();
        continue;
      }
      const idx = feed.idx;
      await idx.update();
      if (feed.closed) return;
      if (idx.epoch !== feed.sentEpoch) {
        markSent(feed, idx);
        feedSend(feed, { type: 'reset', epoch: idx.epoch });
        continue;
      }
      if (idx.total > feed.sentTotal) {
        const w = await idx.itemsFrom(feed.sentTotal);
        if (w.epoch === feed.sentEpoch && w.items.length) {
          feed.sentTotal = w.start + w.items.length;
          feedSend(feed, { type: 'items', ...w });
        }
      }
      if (idx.resultCount > feed.sentResults) {
        const ids = idx.resultIdsFrom(feed.sentResults);
        feed.sentResults += ids.length;
        feedSend(feed, { type: 'tool_results', results: await idx.readToolResults(ids) });
      }
    } while (feed.dirty);
  } catch (err) {
    console.error('feed check failed', feed.sessionId, err);
  } finally {
    feed.running = false;
  }
}

async function subscribe(c: Client, sessionId: string, total: number, epoch: number) {
  c.subs.add(sessionId);
  let feed = feeds.get(sessionId);
  if (!feed) {
    const f: Feed = {
      sessionId,
      clients: new Set(),
      timer: undefined as unknown as NodeJS.Timeout,
      running: false,
      dirty: false,
      closed: false,
      waiting: new Set(),
      sentTotal: 0,
      sentEpoch: 0,
      sentResults: 0,
    };
    f.timer = setInterval(() => void feedCheck(f), 1500);
    feeds.set(sessionId, f);
    feed = f;
  }
  feed.clients.add(c);
  send(c, { type: 'runner', sessionId, state: runnerSnapshotOrSaved(sessionId) });
  send(c, { type: 'computer_pending', sessionId, pending: computers.pending(sessionId) });
  await feedCheck(feed);
  const idx = feed.idx;
  if (!idx) {
    feed.waiting.add(c);
    return;
  }
  if (idx.epoch !== epoch) send(c, { type: 'reset', sessionId, epoch: idx.epoch });
  else if (idx.total > total) send(c, { type: 'items', sessionId, ...(await idx.itemsFrom(total)) });
}

function unsubscribe(c: Client, sessionId: string) {
  c.subs.delete(sessionId);
  const feed = feeds.get(sessionId);
  if (!feed) return;
  feed.clients.delete(c);
  feed.waiting.delete(c);
  if (!feed.clients.size) {
    feed.closed = true;
    clearInterval(feed.timer);
    clearTimeout(feed.debounce);
    feed.watcher?.close();
    if (feed.file && feed.idx) indexes.release(feed.file);
    feeds.delete(sessionId);
  }
}

// =====================================================================
// Session list with archive/live/running flags, pushed as diffs
// =====================================================================

function listItems(): ListItem[] {
  const live = liveProcesses();
  const macChats = Object.keys(state.data.macChats).map((id) => macSummary(id)!);
  const existing = buildListItems(catalog.list(), [...codexCatalog.list().filter((s) => !isMacChat(s.id)), ...macChats], state.data.archived, (id) => {
    const p = live.get(id);
    return p && !runners.get(id) ? { pid: p.pid, entrypoint: p.entrypoint } : null;
  });
  const gemini = geminiHistory.list().map((chat): ListItem => ({ ...chat, engine: 'gemini', archived: Boolean(state.data.archived[chat.id]), live: null }));
  return [...existing, ...gemini].sort((a, b) => b.updatedAt - a.updatedAt).map((item) => {
    const binding = computers.forSession(item.id);
    const teamInfo = team.chatInfo(item.id);
    return {
      ...item,
      ...(teamInfo ? { teamChat: true, ...teamInfo } : {}),
      cwd: binding && binding.workspace !== 'vps' ? binding.cwd : chatFolder(item.id, item.cwd) ?? null,
      ...(binding ? { computer: computers.describe(binding) } : {}),
      ...(isMacChat(item.id) ? { target: 'mac' as const } : {}),
    };
  });
}

// Зависший Codex не должен задерживать список Claude: ждём его недолго, дальше отдаём прежний список
const CODEX_WAIT_MS = 1500;
// Чат Codex после перезапуска сервера: полный `thread/list` бывает медленным, ждём дольше
const CODEX_RESOLVE_MS = 5000;
const refreshCatalogs = () => Promise.all([catalog.refresh(), codexCatalog.refreshWithin(CODEX_WAIT_MS)]);

let lastSent = new Map<string, string>();
async function pushSessionDiffs() {
  if (!clients.size) return;
  await refreshCatalogs();
  const { next, upserts, removed } = diffItems(lastSent, listItems());
  lastSent = next;
  if (upserts.length || removed.length) {
    for (const c of clients) send(c, { type: 'sessions', upserts, removed });
  }
}
setInterval(() => void pushSessionDiffs(), 3000).unref();

// ---------- terminals: the list changes from the browser, SSH or a shell exiting ----------

let lastTerminals = '';
let terminalsBusy = false;
let terminalsDirty = false;
async function pushTerminals() {
  if (!clients.size) return;
  if (terminalsBusy) {
    terminalsDirty = true;
    return;
  }
  terminalsBusy = true;
  try {
    do {
      terminalsDirty = false;
      const list = await terminals.list();
      const json = JSON.stringify(list);
      if (json === lastTerminals) continue;
      lastTerminals = json;
      for (const c of clients) send(c, { type: 'terminals', terminals: list });
    } while (terminalsDirty);
  } finally {
    terminalsBusy = false;
  }
}
setInterval(() => void pushTerminals(), 3000).unref();

// =====================================================================
// Model / command lists (from a short-lived probe, cached)
// =====================================================================

let modelsCache: { at: number; models: any[] } | null = null;

/** Haiku 5.5 is missing from the CLI's list while the `haiku` alias still points at 4.5, so it is added by its full id. */
const HAIKU_5_5 = {
  value: 'claude-haiku-5-5',
  resolvedModel: 'claude-haiku-5-5',
  displayName: 'Haiku 5.5',
  description: 'Haiku 5.5 · Fastest for quick answers',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  supportsAdaptiveThinking: true,
  supportsAutoMode: true,
  supportsThinkingOff: false,
};
const withHaiku55 = (models: any[]) => (models.some((m) => m.resolvedModel === HAIKU_5_5.value || m.value === HAIKU_5_5.value) ? models : [...models, HAIKU_5_5]);
const commandsCache = new Map<string, { at: number; commands: any[] }>();

/** Навыки Codex: через раннер в этой папке, иначе напрямую через app-server (запускается при необходимости). */
async function getCodexCommands(cwd: string, mac = false) {
  const host = mac ? macHost : codexHost;
  const runner = runners.all().find((r) => r.engine === 'codex' && isMacChat(r.sessionId) === mac && r.cwd === cwd && r.state.status !== 'starting');
  if (runner) return runner.supportedCommands();
  if (!host.installed()) return [];
  try {
    const server = await host.ensure();
    return await skillCommands(server, cwd, await host.threadEnv(cwd));
  } catch {
    return [];
  }
}

async function getCommands(cwd: string) {
  const runner = runners.all().find((r) => r.engine === 'claude' && r.cwd === cwd && r.state.status !== 'starting');
  if (runner) {
    try {
      const commands = await runner.supportedCommands();
      commandsCache.set(cwd, { at: Date.now(), commands });
      return commands;
    } catch {
      /* fall through to probe */
    }
  }
  const hit = commandsCache.get(cwd);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.commands;
  const { commands, models } = await probe(config, cwd);
  commandsCache.set(cwd, { at: Date.now(), commands });
  if (models.length) modelsCache = { at: Date.now(), models: withHaiku55(models) };
  return commands;
}

/** Any live session process can list models; a probe is the fallback. An empty list is never cached. */
async function getModels() {
  if (modelsCache && Date.now() - modelsCache.at < 30 * 60_000) return modelsCache.models;
  let models: any[] = [];
  for (const r of runners.all()) {
    if (r.engine !== 'claude' || r.state.status === 'starting' || r.state.status === 'closed' || r.state.status === 'error') continue;
    models = await r.supportedModels().catch(() => []);
    if (models.length) break;
  }
  if (!models.length) {
    const p = await probe(config, os.homedir());
    commandsCache.set(os.homedir(), { at: Date.now(), commands: p.commands });
    models = p.models;
  }
  if (!models.length) return models;
  modelsCache = { at: Date.now(), models: withHaiku55(models) };
  return modelsCache.models;
}

// =====================================================================
// HTTP server
// =====================================================================

const app = Fastify({
  trustProxy: '127.0.0.1',
  bodyLimit: 30 * 1024 * 1024,
  logger: { level: 'warn' },
});

const mobileOrigin = cachedFile(config.mobileOriginFile, text => {
  const value = text.trim();
  const url = new URL(value);
  return url.protocol === 'https:' && url.port === '9443' && url.origin === value ? value : '';
}, '');

function allowedOrigins(): Set<string> {
  const port = config.port;
  return new Set([...config.publicOrigins, ...(mobileOrigin() ? [mobileOrigin()] : []), `http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

declare module 'fastify' {
  interface FastifyRequest {
    webSession?: { hash: string; id: string };
    mobile: boolean;
    cookiesByName: Record<string, string>;
  }
}

// Deny by default: decide on the *matched route pattern*, never on the raw URL —
// the router decodes %-escapes, so "/%61pi/sessions" matches "/api/sessions".
// `undefined` = no route matched (404 / SPA fallback), which serves no data.
const PUBLIC_ROUTES = new Set<string | undefined>([undefined, '/', '/*', '/api/auth/login', '/api/auth/status', DESKTOP_DOWNLOAD_ROUTE, ...DESKTOP_PUBLIC_ROUTES]);

app.addHook('onRequest', async (req, reply) => {
  const route = req.routeOptions.url;
  const mobile = mobileOrigin();
  const host = req.headers.host;
  // Caddy pins both Host and the marker on :9443. Never infer a mobile login from
  // a forwarded IP, URL path, or client-supplied header on the ordinary listener.
  req.mobile = Boolean(mobile && host === new URL(mobile).host);
  if (req.mobile) {
    if (req.raw.socket.remoteAddress !== '127.0.0.1' || req.headers['x-cw-mobile'] !== '1') return reply.code(403).send('Forbidden');
    if (route?.startsWith('/api/devices') || route?.startsWith('/api/auth/desktop/') || route === '/api/auth/login' ||
        route === DESKTOP_DOWNLOAD_ROUTE) return reply.code(404).send('Not found');
  } else {
    if (req.headers['x-cw-mobile'] || !auth.ipPermitted(req.ip)) return reply.code(403).header('connection', 'close').send('Forbidden');
    if (![...allowedOrigins()].some(o => o !== mobile && new URL(o).host === host)) return reply.code(421).send('Misdirected request');
    if (MOBILE_PUBLIC.has(route ?? '')) return reply.code(404).send('Not found');
  }
  const origin = req.headers.origin;
  const mutation = req.method !== 'GET' && req.method !== 'HEAD';
  if (mutation || req.headers.upgrade) {
    const badOrigin = req.mobile ? origin !== mobile : origin && (origin === mobile || !allowedOrigins().has(origin));
    if (badOrigin || (mutation && req.headers['x-cw'] !== '1')) return reply.code(403).send({ error: 'CSRF check failed' });
  }
  req.cookiesByName = parseCookies(req.headers.cookie);
  if (PUBLIC_ROUTES.has(route) || MOBILE_PUBLIC.has(route ?? '')) return;
  const token = req.cookiesByName[req.mobile ? MOBILE_COOKIE : COOKIE_NAME];
  const s = auth.validate(token, req.ip, String(req.headers['user-agent'] || ''), req.mobile);
  if (!s) {
    reply.code(401).send({ error: 'unauthorized' });
    return reply;
  }
  req.webSession = { hash: s.hash, id: s.id };
});

app.addHook('onSend', async (req, reply, payload) => {
  // Node has already detached upgrade sockets from its HTTP parser.
  // If the upgrade returns an HTTP response, the proxy must not reuse that socket.
  if (req.headers.upgrade?.toLowerCase() === 'websocket' && reply.statusCode !== 101) {
    reply.header('connection', 'close');
  }
  // a route may set a stricter one (served user files)
  if (!reply.hasHeader('content-security-policy')) {
    reply.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
        "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
  }
  reply.header('x-content-type-options', 'nosniff');
  if (!reply.hasHeader('x-frame-options')) reply.header('x-frame-options', 'DENY');
  reply.header('referrer-policy', 'no-referrer');
  reply.header('permissions-policy', 'camera=(), microphone=(self), geolocation=(), payment=()');
  reply.header('cross-origin-opener-policy', 'same-origin');
  reply.header('cross-origin-resource-policy', 'same-origin');
  if (req.routeOptions.url?.startsWith('/api/') && !reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
  return payload;
});

await app.register(fastifyCompress, { threshold: 2048 });
await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

// ---------- auth ----------

const standardMobileSetup = !config.disableIpAllowlist && config.mobileOriginFile === DEFAULT_CONFIG.mobileOriginFile &&
  isDeepStrictEqual(config.access.helper, DEFAULT_CONFIG.access.helper);
mobileRoutes(app, auth, mobileOrigin, closeEndedSockets, standardMobileSetup ? () => enableMobileAccess() : undefined);
desktopAuthRoutes(app, auth);
teamRoutes(app, team);
telegramSettingsRoutes(app, auth, loadConfig, (role, binding) => {
  applyConfig(saveTelegramBinding(role === 'chat' ? 'chatBot' : 'telegram', binding));
}, () => team.botId);

app.get('/api/auth/status', async (req) => {
  const token = req.cookiesByName[req.mobile ? MOBILE_COOKIE : COOKIE_NAME];
  const s = auth.validate(token, req.ip, String(req.headers['user-agent'] || ''), req.mobile);
  return { mobile: req.mobile, configured: auth.configured, authenticated: Boolean(s), locked: Boolean(auth.getLock()) };
});

app.post('/api/auth/login', async (req, reply) => {
  const b = (req.body || {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 500) : '');
  const res = await auth.login(req.ip, String(req.headers['user-agent'] || ''), str(b.username), str(b.password), str(b.code));
  if (!res.ok) {
    if (res.retryAfterSec) reply.header('retry-after', String(res.retryAfterSec));
    return fail(reply, res.status, res.error);
  }
  reply.header(
    'set-cookie',
    `${COOKIE_NAME}=${res.token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${res.maxAgeSec}`,
  );
  return { ok: true };
});

app.post('/api/auth/logout', async (req, reply) => {
  auth.logout(req.webSession!.hash);
  closeEndedSockets();
  reply.header('set-cookie', `${req.mobile ? MOBILE_COOKIE : COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
  return { ok: true };
});

app.get('/api/auth/sessions', async (req) => ({ sessions: auth.list(req.webSession!.hash), telegram: telegram.enabled }));

app.post('/api/auth/revoke', async (req, reply) => {
  const b = (req.body || {}) as { id?: string; all?: boolean };
  if (b.all) {
    auth.revokeAll();
    reply.header('set-cookie', `${req.mobile ? MOBILE_COOKIE : COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
  } else if (typeof b.id === 'string') {
    auth.revoke(b.id);
  }
  closeEndedSockets();
  return { ok: true };
});

// ---------- bootstrap / meta ----------

function projectSuggestions(): string[] {
  const set = new Set<string>();
  for (const s of [...catalog.list(), ...codexCatalog.list(), ...geminiHistory.list()]) {
    const cwd = chatFolder(s.id, s.cwd);
    if (cwd) set.add(cwd);
  }
  for (const root of config.projectRoots) {
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue;
        const p = path.join(root, d.name);
        set.add(p);
        try {
          for (const d2 of fs.readdirSync(p, { withFileTypes: true })) {
            if (d2.isDirectory() && !d2.name.startsWith('.')) set.add(path.join(p, d2.name));
          }
        } catch {
          /* unreadable */
        }
      }
    } catch {
      /* missing root */
    }
  }
  set.add(os.homedir());
  return [...set].filter((p) => fs.existsSync(p)).sort();
}

function busySendMode(): BusySendMode {
  return state.data.busySendMode === 'queue' ? 'queue' : 'steer';
}

app.get('/api/bootstrap', async (req) => {
  await catalog.ready;
  const gemini = geminiAccount(config.geminiPath);
  const tz = (req.query as Record<string, string>).tz;
  if (validZone(tz) && tz !== state.data.browserZone) {
    state.data.browserZone = tz;
    state.save();
  }
  const models = await getModels().catch((err) => {
    console.error('model probe failed', err);
    return [];
  });
  return {
    home: os.homedir(),
    computers: computers.list(),
    defaults: claudeDefaults(),
    lastUsed: { ...state.data.defaults, engine: state.data.defaults.engine ?? 'claude' },
    codexLastUsed: state.data.codexDefaults,
    geminiLastUsed: state.data.geminiDefaults,
    models,
    efforts: EFFORTS,
    modes: MODES,
    projects: projectSuggestions(),
    rateLimits: rateLimits(),
    activity: activity(),
    telegram: telegram.enabled,
    telegramLinearFolder: botFolder,
    projectNames: projectNames(),
    limits: LIMITS,
    serverTime: Date.now(),
    access: listAccess(config.access),
    voice: transcriber.available(),
    codex: await codexBootstrap(),
    codexMac: config.codexMac && typeof config.codexMac.cwd === 'string' ? { cwd: config.codexMac.cwd } : undefined,
    gemini: await gemini,
    updates: serverUpdater.status(),
    busySendMode: busySendMode(),
  };
});

app.post('/api/preferences', async (req, reply) => {
  const b = (req.body || {}) as { busySendMode?: unknown };
  if (b.busySendMode !== 'steer' && b.busySendMode !== 'queue') {
    return fail(reply, 400, 'busySendMode must be "steer" or "queue"');
  }
  state.data.busySendMode = b.busySendMode;
  state.save();
  for (const c of clients) send(c, { type: 'preferences', busySendMode: b.busySendMode });
  return { busySendMode: b.busySendMode };
});

// ---------- automatic server updates & release notes ----------

const serverUpdater = new ServerUpdater({
  getConfig,
  saveAutoUpdate: (enabled) => {
    const next = loadConfig();
    next.updates = { ...next.updates, autoUpdate: enabled };
    saveConfig(next);
    applyConfig(next);
  },
  getState: () => state.data.updates,
  setState: (next, immediate) => {
    state.data.updates = next;
    if (immediate) state.saveNow();
    else state.save();
  },
  isBusy: () => team.busy || scheduler.hasPendingLaunch || runners.all().some((r) => r.busy || r.state.pending.length > 0),
  onStatusChange: (status) => {
    for (const c of clients) send(c, { type: 'update_status', status });
  },
  onNotifyTelegram: (html) => telegram.notify(html),
  onRequestRestart: () => shutdown(),
});

app.get('/api/updates', async () => serverUpdater.status());

app.post('/api/updates/check', async (req) => {
  const b = (req.body || {}) as { autoApply?: unknown };
  const autoApply = typeof b.autoApply === 'boolean' ? b.autoApply : undefined;
  return serverUpdater.check({ autoApply });
});

app.post('/api/updates/install', async (req) => {
  const b = (req.body || {}) as { immediate?: unknown };
  return serverUpdater.install({ immediate: Boolean(b.immediate) });
});

app.post('/api/updates/settings', async (req, reply) => {
  const b = (req.body || {}) as { autoUpdate?: unknown };
  if (typeof b.autoUpdate !== 'boolean') return fail(reply, 400, 'autoUpdate must be boolean');
  return serverUpdater.setAutoUpdate(b.autoUpdate);
});

app.post('/api/updates/seen', async () => serverUpdater.markWhatsNewSeen());

/** Codex для экрана: без CLI — `configured: false`; без входа лимиты и модели пустые. Ошибки Codex bootstrap не роняют. */
async function codexBootstrap() {
  const configured = codexHost.installed();
  const out = { configured, loggedIn: false, pending: undefined as true | undefined, limits: null as CodexLimits | null, models: [] as CodexModelInfo[], modes: CODEX_MODES };
  if (!configured) return out;
  // зависший app-server не должен держать весь bootstrap: ждём недолго, остальное дочитается в фоне (придёт `codex` по ws)
  const o = await codexAccount.overview(() => codexHost.ensure());
  if (o.loggedIn === null) out.pending = true;
  return { ...out, loggedIn: o.loggedIn === true, limits: o.limits, models: o.models };
}

// Prior process is gone (systemd KillMode=control-group); discard crash leftovers.
fs.rmSync(path.join(LOGIN_BROWSER_DIR, 'sessions'), { recursive: true, force: true });
const claudeLogin = new ClaudeLogin(() => claudeExecutable(config.claudePath) ?? config.claudePath);
const stopCodexInstall = registerProviderInstallRoutes(app, {
  name: 'Codex', binary: () => config.codexPath, defaultPath: DEFAULT_CONFIG.codexPath,
});
const codexAutoUpdater = new CodexAutoUpdater({
  binary: () => config.codexPath, defaultPath: DEFAULT_CONFIG.codexPath, dataDir: DATA_DIR,
  onUpdated: () => codexHost.reloadWhenUnused(),
});
const stopGeminiInstall = registerProviderInstallRoutes(app, {
  name: 'Gemini', binary: () => config.geminiPath, defaultPath: DEFAULT_CONFIG.geminiPath,
});
app.get('/api/gemini/limits', async () => ({ limits: await geminiLimits(config.geminiPath) }));
const closeGeminiRunners = () => {
  for (const runner of runners.all()) if (runner.engine === 'gemini') runner.close();
};
const browserAccess = {
  available: () => browserAvailability(),
  owner: (req: FastifyRequest) => req.webSession!.hash,
  origins: allowedOrigins,
  isAlive: (owner: string) => auth.isAlive(owner),
};
const loginBrowser = new LoginBrowser({
  createRuntime: (size) => createBrowserRuntime(size),
  isAlive: browserAccess.isAlive,
  connectorLogin,
  providers: {
    'google-setup': googleSetup(),
    'google-sheets-setup': sheetsSetup(),
    'google-read': googleLogin(false),
    'google-write': googleLogin(true),
    'google-sheets-read': googleLogin(false, true),
    'google-sheets-write': googleLogin(true, true),
    claude: claudeLogin,
    codex: codexLoginAdapter(async () => { await codexHost.ensure(); codexAccount.sync(); return codexAccount; }),
    gemini: geminiLoginAdapter(() => config.geminiPath, () => {
      closeGeminiRunners();
      void geminiAccount(config.geminiPath, true);
    }, () => stopGeminiLogin.isLoggingIn()),
  },
});
registerLoginBrowserRoutes(app, {
  ...browserAccess,
  manager: loginBrowser,
  claude: claudeLogin,
});
const workBrowser = new WorkBrowser((size) => createBrowserRuntime(size, { workspace: true }), browserAccess.isAlive);
registerWorkBrowserRoutes(app, { ...browserAccess, manager: workBrowser });
const stopGeminiLogin = registerGeminiAccount(app, {
  ...browserAccess,
  binary: () => config.geminiPath,
  loginInProgress: () => loginBrowser.isLoggingIn('gemini'),
  closeRunners: closeGeminiRunners,
});
const stopGitHubLogin = registerGitHubAccount(app, browserAccess);
const agentBrowser = new AgentBrowser(() => createBrowserRuntime({ width: 1200, height: 800 }, { agent: true }));
registerAgentBrowserRoutes(app, { ...browserAccess, manager: agentBrowser });

registerComputerRoutes(app, computers, async (id, body) => {
  // An existing chat acquires its first computer MCP server on its next resume.
  // Keep the native project, transcript, and engine unchanged.
  if (!UUID_RE.test(id) || isMacChat(id) || team.inProject(id)) throw new ComputerError(400, 'Выберите личный чат с рабочей папкой на VPS');
  const selection = body as { workspace?: string; revision?: number } | null;
  if (selection?.workspace !== 'vps' || selection.revision !== 0) throw new ComputerError(409, 'Обновите настройки компьютеров этого чата');
  if (!vpsChatFolder(id)) await refreshCatalogs();
  if (!vpsChatFolder(id)) throw new ComputerError(404, 'Рабочая папка чата не найдена');
  if (computers.forSession(id) || movingChats.has(id)) throw new ComputerError(409, 'Настройки чата уже меняются');
  movingChats.add(id);
  try {
    await archiveCleanup.wait(id).catch(() => {});
    const runner = runners.get(id);
    const idle = () => runners.get(id) === runner && !runner?.busy && !runner?.hasQueue && !runner?.hasBackgroundWork &&
      !runner?.state.pending.length && !runner?.state.compacting && !runner?.state.capacityRetry && !state.data.savedQueues?.[id]?.length &&
      (Boolean(runner) || engineOf(id) !== 'claude' || !liveProcesses().has(id));
    const busy = new ComputerError(409, 'Подключите Mac, когда чат освободится. Проверьте текущий ответ, цель и очередь сообщений.');
    if (!idle()) throw busy;
    const { binding } = await computers.create(body);
    try {
      const server = engineOf(id) === 'codex' && codexHost.server();
      if (server) {
        const detached = await detachIdleCodexThread(server, id, () => {
          if (!idle() || codexHost.server() !== server) return false;
          runner?.close();
          return true;
        });
        if (!detached) throw busy;
      } else {
        if (!idle()) throw busy;
        await runner?.close();
      }
      const saved = state.data.sessionSettings[id];
      // Revision zero was the unbound form. Reject another tab submitting that same form.
      binding.revision = 1;
      state.data.sessionSettings[id] = { ...saved, computerBinding: binding.id, computerWorkspace: 'vps' };
      try { computers.attach(binding.id, id); }
      catch (error) {
        if (saved) state.data.sessionSettings[id] = saved;
        else delete state.data.sessionSettings[id];
        throw error;
      }
    } catch (error) {
      computers.release(binding.id);
      throw error;
    }
    void pushSessionDiffs();
    return computers.describe(binding);
  } finally { movingChats.delete(id); }
});
registerCodexContextRoutes(app, () => codexHost.ensure());
const macSubagents = new CodexSubagents(ensureMac);
registerSubagentRoutes(app, {
  engineOf,
  claude: new ClaudeSubagents((id) => catalog.locate(id), (id) => runners.get(id)?.state.subagents),
  codex: new CodexSubagents(() => codexHost.ensure(), codexRollouts),
  mac: (id) => isMacChat(id) ? macSubagents : undefined,
});

async function codexReady(reply: FastifyReply): Promise<boolean> {
  try {
    await codexHost.ensure();
    codexAccount.sync();
    return true;
  } catch (err) {
    fail(reply, 503, (err as Error).message);
    return false;
  }
}

// Зависший app-server не должен держать запрос минуту: через 5 с — 504
app.get('/api/codex/account', async (_req, reply) => {
  const status = async () => {
    const installed = codexHost.installed();
    if (installed) {
      try {
        await codexHost.ensure();
      } catch (err) {
        throw new ChatError(503, (err as Error).message);
      }
      codexAccount.sync();
    }
    const [acc, version] = await Promise.all([
      codexAccount.status(),
      installed ? readCodexCliVersion(config.codexPath) : Promise.resolve(undefined),
    ]);
    const activeVersion = codexHost.activeVersion();
    const reloadPending = codexHost.hasPendingReload() || Boolean(version && activeVersion && version !== activeVersion);
    return {
      ...acc,
      ...(version ? { version } : {}),
      ...(activeVersion ? { activeVersion } : {}),
      ...(reloadPending ? { reloadPending: true } : {}),
      ...(codexAutoUpdater.canManage() ? { canUpdate: true } : {}),
    };
  };
  try {
    return await withinMs(status(), 5000, 'Codex не отвечает');
  } catch (err) {
    return fail(reply, err instanceof ChatError ? err.status : 500, (err as Error).message);
  }
});

app.post('/api/codex/update', async (_req, reply) => {
  try {
    const result = await codexAutoUpdater.updateNow();
    if (result.updated || codexHost.hasPendingReload()) codexHost.reloadWhenUnused();
    if (!codexHost.hasPendingReload() && codexHost.installed()) {
      await codexAccount.publishOverview(() => codexHost.ensure());
    }
    return {
      ...result,
      activeVersion: codexHost.activeVersion(),
      reloadPending: codexHost.hasPendingReload(),
    };
  } catch (err) {
    return fail(reply, codexAutoUpdater.canManage() ? 502 : 409, (err as Error).message);
  }
});

app.post('/api/codex/login', async (_req, reply) => {
  if (!(await codexReady(reply))) return;
  try {
    return await codexAccount.startLogin();
  } catch (err) {
    return fail(reply, 502, (err as Error).message);
  }
});

app.post('/api/codex/login/cancel', async (req, reply) => {
  const loginId = (req.body as any)?.loginId;
  if (typeof loginId !== 'string' || !loginId) return fail(reply, 400, 'loginId обязателен');
  if (!(await codexReady(reply))) return;
  try {
    await codexAccount.cancelLogin(loginId);
    return { ok: true };
  } catch (err) {
    return fail(reply, 502, (err as Error).message);
  }
});

app.post('/api/codex/logout', async (_req, reply) => {
  if (!(await codexReady(reply))) return;
  try {
    await codexAccount.logout();
    return { ok: true };
  } catch (err) {
    return fail(reply, 502, (err as Error).message);
  }
});

codexAccount.onEvent((e) => {
  if (e.kind === 'limits') for (const c of clients) send(c, { type: 'rate_limit', engine: 'codex', limits: e.limits });
  // фоновое дочитывание после таймаута bootstrap (обработка в вебе — задача 11)
  if (e.kind === 'codex') for (const c of clients) send(c, { type: 'codex', loggedIn: e.loggedIn, models: e.models, limits: e.limits });
});

app.get('/api/commands', async (req, reply) => {
  const { cwd: directory, target, engine } = req.query as Record<string, string | undefined>;
  if (target === 'mac') {
    return { commands: directory && path.posix.isAbsolute(directory) ? await getCodexCommands(directory, true) : [] };
  }
  let cwd = String(directory || os.homedir());
  try {
    fs.accessSync(cwd, fs.constants.R_OK | fs.constants.X_OK);
  } catch {
    cwd = os.homedir();
  }
  try {
    if ((req.query as any).engine === 'gemini') {
      const runner = runners.get(String((req.query as any).session || ''));
      return { commands: runner instanceof GeminiRunner ? await runner.supportedCommands() : [] };
    }
    return { commands: engine === 'codex' ? await getCodexCommands(cwd) : await getCommands(cwd) };
  } catch (err) {
    return fail(reply, 500, (err as Error).message);
  }
});

registerUsageRoutes(app, { catalog, codexCatalog, codexHost, codexAccount });

app.get('/api/system', async (req) => {
  const since = Number((req.query as Record<string, string>).since) || 0;
  const pids = new Map<number, string>();
  for (const p of liveProcesses().values()) pids.set(p.pid, p.sessionId);
  const processes = await topProcesses(pids);
  const chats: Record<string, string> = {};
  for (const p of processes) if (p.session) chats[p.session] = catalog.get(p.session)?.title || p.session;
  return {
    now: systemNow(),
    history: historySince(since),
    disks: disks(),
    hostname: os.hostname(),
    uptime: os.uptime(),
    processes,
    chats,
  };
});

// ---------- sessions ----------

app.get('/api/sessions', async () => {
  await catalog.ready;
  await refreshCatalogs();
  // The order comes with the list: shown without it, the list would jump once it arrives, and a reconnect refreshes both.
  return { sessions: listItems(), activity: activity(), sidebarOrder: sidebarOrder() };
});

const searchCursors = new HistorySearchCursors();

async function historySearchSources(signal: AbortSignal) {
  const [claudeReady, primary] = await Promise.all([
    untilSearchAbort(catalog.ready.then(() => true), signal),
    untilSearchAbort(codexRollouts.primary(), signal).catch(() => undefined),
  ]);
  const sources: Array<HistorySource & { updatedAt: number }> = [];
  const seen = new Set<string>();
  for (const session of catalog.list()) {
    const file = catalog.fileFor(session.id);
    if (!file || seen.has(session.id)) continue;
    seen.add(session.id);
    sources.push({ sessionId: session.id, engine: 'claude', title: session.title, file, updatedAt: session.updatedAt });
  }
  for (const session of codexCatalog.list()) {
    const file = codexCatalog.fileFor(session.id);
    if (!file || seen.has(session.id)) continue;
    seen.add(session.id);
    sources.push({ sessionId: session.id, engine: 'codex', title: session.title, file, updatedAt: session.updatedAt });
  }
  for (const session of geminiHistory.list()) {
    const file = geminiHistory.file(session.id);
    if (!file || seen.has(session.id)) continue;
    seen.add(session.id);
    sources.push({ sessionId: session.id, engine: 'gemini', title: session.title, file, updatedAt: session.updatedAt });
  }
  for (const rollout of primary ?? []) {
    if (seen.has(rollout.id)) continue;
    seen.add(rollout.id);
    sources.push({ sessionId: rollout.id, engine: 'codex', file: rollout.path, updatedAt: rollout.createdAt });
  }
  return { sources: sources.sort((a, b) => b.updatedAt - a.updatedAt), incomplete: !claudeReady || !primary, position: { index: 0 } };
}

// Warm the worker after startup. An interactive search always takes precedence.
const warmup = new AbortController();
setTimeout(async () => {
  if (warmup.signal.aborted) return;
  try {
    const page = await historySearchSources(warmup.signal);
    await searchLocal(page.sources, null, warmup.signal, page.position, false);
  } catch (e) { console.warn('History search warmup:', (e as Error).message); }
}, 1500).unref();

app.get('/api/sessions/search', async (req, reply) => {
  const { q, cursor } = req.query as { q?: unknown; cursor?: unknown };
  if (typeof q !== 'string' || q.trim().length < 2) return { matches: [], truncated: false };
  if (q.length > 256) return fail(reply, 400, 'Запрос длиннее 256 символов');
  const whole = (req.query as Record<string, string>).whole === '1';
  const owner = req.webSession!.hash + ':' + whole;
  const query = q.trim();
  const previous = typeof cursor === 'string' ? searchCursors.get(cursor, owner, query) : undefined;
  if (cursor !== undefined && !previous) return fail(reply, 400, 'Поиск устарел. Запустите его заново');

  const controller = new AbortController();
  const cancel = () => controller.abort();
  reply.raw.once('close', cancel);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);
  try {
    const page = previous?.page ?? await historySearchSources(signal);
    if (signal.aborted && !previous?.page && page.incomplete) {
      const nextCursor = controller.signal.aborted ? undefined : searchCursors.add(owner, query);
      return { matches: [], truncated: true, nextCursor };
    }
    warmup.abort();
    const result = await searchLocal(page.sources, query, controller.signal, page.position, whole);
    if (!result) return { matches: [], truncated: true };
    const nextCursor = result.next && !controller.signal.aborted
      ? searchCursors.add(owner, query, { ...page, position: result.next, incomplete: page.incomplete || result.skipped === true })
      : undefined;
    return { matches: result.matches, truncated: result.truncated || page.incomplete, nextCursor };
  } finally {
    reply.raw.removeListener('close', cancel);
  }
});

function sessionId(req: FastifyRequest, reply: FastifyReply): string | null {
  const id = (req.params as any).id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    fail(reply, 400, 'bad session id');
    return null;
  }
  return id;
}

function engineOf(id: string): Engine {
  return isMacChat(id) ? 'codex' : engineFor(state.data.engines, id, codexCatalog.has(id));
}

function codexHistoryFor(id: string): HistoryIndex | null {
  return codexHistories.forId(id);
}

// app-server не поднимается сам: после перезапуска сервера он стартует при первом обращении к чату Codex.
// Неудачу не повторяем чаще раза в 10 с (таймер ленты опрашивает раз в 1,5 с).
const codexEnsureBlockedUntil = new Map<CodexHost, number>();
async function codexEnsureHistory(id: string): Promise<HistoryIndex | null> {
  const host = hostForChat(id);
  if (!host.installed() || Date.now() < (codexEnsureBlockedUntil.get(host) ?? 0)) return null;
  try {
    await host.ensure();
  } catch {
    codexEnsureBlockedUntil.set(host, Date.now() + 10_000);
    return null;
  }
  return codexHistoryFor(id);
}

/** Уведомление app-server по Codex-чату (`item/started|completed`, `turn/completed`): дописать в историю и разослать подписчикам. */
async function codexNotify(id: string, n: { method: string; params?: any }) {
  await codexHistories.notify(id, n, async (id) => {
    const feed = feeds.get(id);
    if (feed) await feedCheck(feed);
  });
}

async function sessionIndex(id: string): Promise<HistoryIndex | null> {
  if (engineOf(id) === 'codex') {
    const idx = codexHistoryFor(id) ?? (await codexEnsureHistory(id));
    if (idx) await idx.update();
    return idx;
  }
  const file = geminiHistory.file(id) ?? await catalog.locate(id);
  return file ? indexes.get(file) : null;
}

app.get('/api/sessions/:id', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  await refreshCatalogs();
  const s = listItems().find((x) => x.id === id) || null;
  const runner = runnerSnapshotOrSaved(id);
  if (!s && !runner) return fail(reply, 404, 'not found');
  return { session: s, runner, settings: state.data.sessionSettings[id] || {} };
});

app.get('/api/sessions/:id/fork', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  await refreshCatalogs();
  const session = listItems().find(item => item.id === id);
  if (!session) return fail(reply, 404, 'Чат не найден');
  const idx = await sessionIndex(id);
  if (!idx) return fail(reply, 409, 'История пока недоступна');
  const win = await idx.window({ tail: 2000 });
  const messages = chatSnapshot(win.items, win.start);
  return { session, messages, model: state.data.sessionSettings[id]?.model };
});

app.get('/api/sessions/:id/changes', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  if (usesComputerFolder(id)) return fail(reply, 409, 'Попросите git diff через инструменты компьютера в чате');
  if (isMacChat(id)) return fail(reply, 409, 'Изменения проекта можно проверить командой git diff в чате на Mac');
  let cwd = runners.get(id)?.cwd || geminiHistory.find(id)?.cwd || catalog.get(id)?.cwd || codexCatalog.get(id)?.cwd;
  if (!cwd) {
    await refreshCatalogs();
    cwd = runners.get(id)?.cwd || catalog.get(id)?.cwd || codexCatalog.get(id)?.cwd;
  }
  cwd = chatFolder(id, cwd);
  if (!cwd) return fail(reply, 404, 'Рабочая папка чата не найдена');
  const { file, repo } = req.query as { file?: unknown; repo?: unknown };
  try {
    return file === undefined ? await gitWorkspaceChanges(cwd) : { patches: await gitWorkspaceFileDiff(cwd, file, repo) };
  } catch (err) {
    if (err instanceof GitChangesError) return fail(reply, err.status, err.message);
    return fail(reply, 503, 'Не удалось прочитать изменения Git. Попробуйте ещё раз.');
  }
});

app.get('/api/sessions/:id/messages', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const q = req.query as Record<string, string | undefined>;
  const around = typeof q.around === 'string' && q.around.length <= 256 ? q.around : undefined;
  let idx = await sessionIndex(id);
  if (!idx && isMacChat(id)) return fail(reply, 503, 'Mac недоступен. Проверьте SSH-туннель и повторите загрузку.');
  // A search can find a local Codex rollout before app-server has opened the catalog.
  if (!idx && around && engineOf(id) !== 'codex' && (await codexRollouts.primary().catch(() => [])).some((r) => r.id === id)) {
    idx = codexHistoryFor(id) ?? (await codexEnsureHistory(id));
    await idx?.update();
  }
  if (!idx) return { total: 0, epoch: 0, start: 0, items: [], toolResults: {}, missing: true, ...(around ? { matchMissing: true } : {}) };
  if (around) {
    const match = await idx.fullEntry(around) ?? await legacyEntry(idx, around);
    if (match && match.seq >= 0) {
      const start = Math.max(0, match.seq - 12);
      return { ...(await idx.window({ after: start, limit: match.seq - start + 22 })), matchId: match.uuid };
    }
    return { ...(await idx.window({ tail: 34 })), matchMissing: true };
  }
  const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));
  return idx.window({ tail: num(q.tail), before: num(q.before), after: num(q.after), limit: num(q.limit) });
});

app.get('/api/sessions/:id/tool-result/:toolUseId', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const idx = await sessionIndex(id);
  const toolUseId = String((req.params as any).toolUseId);
  const r = idx ? (await idx.readToolResults([toolUseId], LIMITS.fullResult))[toolUseId] : null;
  return r || fail(reply, 404, 'not found');
});

app.get('/api/sessions/:id/entry/:uuid', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const idx = await sessionIndex(id);
  const item = idx ? await idx.fullEntry(String((req.params as any).uuid)) : null;
  return item || fail(reply, 404, 'not found');
});

app.get('/api/sessions/:id/image/:uuid/:block', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const idx = await sessionIndex(id);
  const p = req.params as any;
  const img = idx ? await idx.image(String(p.uuid), Number(p.block)) : null;
  if (!img) return fail(reply, 404, 'not found');
  reply.header('content-type', img.mediaType).header('cache-control', 'private, max-age=86400');
  return reply.send(img.data);
});

// ---------- driving Claude ----------

interface ImageIn {
  mediaType: string;
  data: string;
}

function buildContent(text: unknown, images: unknown): string | any[] | null {
  const t = typeof text === 'string' ? text : '';
  const imgs = Array.isArray(images) ? (images as ImageIn[]).slice(0, 8) : [];
  const blocks: any[] = [];
  for (const img of imgs) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(img?.mediaType) || typeof img.data !== 'string') continue;
    if (img.data.length > 7_000_000) continue; // ~5 MB decoded
    blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
  }
  if (!blocks.length) return t.trim() ? t : null;
  if (t.trim()) blocks.push({ type: 'text', text: t });
  return blocks;
}

function cleanSettings(b: any): SessionSettings {
  const out: SessionSettings = {};
  if (typeof b?.model === 'string' && /^[\w.\-[\]]{1,80}$/.test(b.model)) out.model = b.model;
  if (EFFORTS.includes(b?.effort)) out.effort = b.effort;
  if (MODES.includes(b?.permissionMode)) out.permissionMode = b.permissionMode;
  if (typeof b?.fast === 'boolean') out.fast = b.fast;
  return out;
}

/** Что нужно маршрутам, чтобы создать или продолжить Codex-чат. */
const codexDeps = { host: codexHost, account: codexAccount, catalog: codexCatalog, state, runners, bindComputer: (bindingId: string, sessionId: string) => computers.attach(bindingId, sessionId), unbindComputer: (bindingId: string) => computers.detach(bindingId) };
const macDeps = { host: macHost, account: macAccount, state, runners, macChats: state.data.macChats };
const depsForChat = (id: string) => isMacChat(id) ? macDeps : codexDeps;
const ensureCodexForChat = (id: string) => isMacChat(id) ? ensureMac() : codexHost.ensure();
const sendError = (reply: FastifyReply, err: unknown) => fail(reply, err instanceof ChatError || err instanceof GoalError || err instanceof AttachmentError ? err.status : 409, (err as Error).message);

const GEMINI_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra', 'max', 'ultra'];
const MAX_SAVED_QUEUE_BYTES = 512_000;

function describeSavedQueueItem(entry: { uuid: string; content: UserContent; at: number }): InflightMessage {
  const blocks = typeof entry.content === 'string' ? [{ type: 'text' as const, text: entry.content }] : entry.content;
  const textJoined = blocks.filter((b): b is { type: 'text'; text: string } => b?.type === 'text').map((b) => b.text).join('\n');
  return {
    uuid: entry.uuid,
    ...splitChatFiles(textJoined),
    images: blocks.filter((b) => b?.type === 'image').length,
    at: entry.at,
  };
}

function persistRunnerQueue(sessionId: string) {
  const runner = runners.get(sessionId);
  if (!runner) return;
  const entries = runner.queuedEntries?.() ?? [];
  if (entries.length) {
    try {
      if (JSON.stringify(entries).length <= MAX_SAVED_QUEUE_BYTES) {
        (state.data.savedQueues ??= {})[sessionId] = entries;
        state.save();
      }
    } catch {
      /* ignore unserializable queue */
    }
  } else if (state.data.savedQueues?.[sessionId]) {
    delete state.data.savedQueues[sessionId];
    state.save();
  }
}

function saveAllRunnerQueues() {
  for (const runner of runners.all()) {
    const entries = runner.queuedEntries?.() ?? [];
    if (entries.length) {
      try {
        if (JSON.stringify(entries).length <= MAX_SAVED_QUEUE_BYTES) {
          (state.data.savedQueues ??= {})[runner.sessionId] = entries;
        }
      } catch {
        /* ignore */
      }
    } else if (state.data.savedQueues?.[runner.sessionId]) {
      delete state.data.savedQueues[runner.sessionId];
    }
  }
}

function hydrateRunnerQueue(sessionId: string, runner: ChatRunner) {
  const saved = state.data.savedQueues?.[sessionId];
  if (saved?.length && !runner.hasQueue) {
    runner.restoreQueue?.(saved);
  }
}

function runnerSnapshotOrSaved(id: string): RunnerState | null {
  const active = runners.get(id);
  if (active) return active.snapshot();
  const saved = state.data.savedQueues?.[id];
  if (!saved?.length) return null;
  const cwd = chatFolder(id, geminiHistory.find(id)?.cwd || catalog.get(id)?.cwd || codexCatalog.get(id)?.cwd) || '';
  return {
    sessionId: id,
    cwd,
    status: 'idle',
    stream: null,
    settings: { ...(state.data.sessionSettings[id] || {}), engine: engineOf(id) },
    pending: [],
    inflight: [],
    queued: saved.map(describeSavedQueueItem),
    compacting: false,
  };
}

function geminiSettings(body: unknown): SessionSettings {
  const b = (body || {}) as Record<string, unknown>;
  const model = typeof b.model === 'string' && /^[\w.\-[\] ()/]{1,80}$/.test(b.model.trim()) ? b.model.trim() : undefined;
  const effort = typeof b.effort === 'string' && GEMINI_EFFORTS.includes(b.effort) ? (b.effort as EffortLevel) : undefined;
  const permissionMode = MODES.includes(b.permissionMode as PermissionMode) ? (b.permissionMode as PermissionMode) : undefined;
  if (permissionMode && !GEMINI_MODES.some((mode) => mode === permissionMode)) throw new ChatError(400, 'Режим подтверждения недоступен в Gemini');
  return Object.fromEntries(Object.entries({ model, effort, permissionMode }).filter(([, value]) => value !== undefined));
}

function startGemini(id: string, cwd: string, settings: SessionSettings) {
  const runner = runners.start({ engine: 'gemini', sessionId: id, cwd, settings }) as GeminiRunner;
  hydrateRunnerQueue(id, runner);
  return runner;
}

async function resumeGemini(id: string) {
  const chat = geminiHistory.find(id);
  if (!chat) return;
  if (!fs.existsSync(config.geminiPath)) throw new ChatError(503, 'Antigravity CLI не установлен на сервере');
  if (movingChats.has(id)) throw new ChatError(409, CHAT_MOVING);
  const runner = startGemini(id, chatFolder(id, chat.cwd), state.data.sessionSettings[id] || {});
  try { await runner.open(); } catch (error) { throw new ChatError(409, geminiError(error)); }
  return runner;
}

app.get('/api/sessions/:id/file/:batch/:slot', { compress: false }, async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const { batch, slot } = req.params as { batch: string; slot: string };
  const { name } = req.query as { name?: unknown };
  if (typeof name !== 'string') return fail(reply, 400, 'Не указано имя вложения');
  try {
    const data = await readChatUpload(batch, slot, name, isMacChat(id) ? await ensureMac() : undefined);
    if (!data) return fail(reply, 404, 'Вложение не найдено');
    return reply.type('application/octet-stream').header('content-disposition', disposition('attachment', name)).send(data);
  } catch (err) {
    return sendError(reply, err);
  }
});

async function macModels() {
  await ensureMac();
  const loggedIn = await macAccount.isLoggedIn();
  if (loggedIn === null) throw new ChatError(503, 'Codex на Mac не ответил');
  if (!loggedIn) throw new ChatError(409, 'Войдите в Codex на Mac');
  return codexModels(macDeps);
}

app.get('/api/codex/mac', async (_req, reply) => {
  try {
    return { models: await withinMs(macModels(), 10_000, 'Codex на Mac временно недоступен') };
  } catch (err) {
    return sendError(reply, err);
  }
});

const resolveEngine = (id: string) =>
  resolveEngineOf(
    {
      engineOf,
      claudeHas: (x) => Boolean(catalog.get(x)),
      refreshClaude: () => catalog.refresh(),
      codexInstalled: () => codexHost.installed(),
      ensureCodex: () => codexHost.ensure(),
      refreshCodex: () => codexCatalog.refreshWithin(CODEX_RESOLVE_MS),
    },
    id,
  );

/** A GET reads the saved goal without resuming the thread; mutations need a hosted runner. */
async function goalThread(id: string) {
  if ((await resolveEngine(id)) !== 'codex') throw new GoalError(400, 'Цели доступны только в Codex');
  const server = await ensureCodexForChat(id);
  const cwd = runners.get(id)?.cwd || (isMacChat(id) ? undefined : codexCatalog.get(id)?.cwd) || await codexThreadCwd(server, id);
  if (!cwd) throw new GoalError(404, 'Чат не найден');
  return { server, cwd };
}

async function goalRunner(id: string): Promise<CodexRunner> {
  const { server, cwd } = await goalThread(id);
  if (movingChats.has(id)) throw new GoalError(409, CHAT_MOVING);
  let r = runners.get(id);
  if (!r) {
    const settings = state.data.sessionSettings[id] || {};
    if (settings.fast) await codexModels(depsForChat(id));
    if (isMacChat(id)) await macFolder(server, cwd);
    if (movingChats.has(id)) throw new GoalError(409, CHAT_MOVING);
    if (!runners.hasRoom()) throw new GoalError(409, runners.fullMessage());
    r = runners.start({ engine: 'codex', sessionId: id, cwd: chatFolder(id, cwd), resume: id, settings, target: macTarget(id) });
  }
  if (!(r instanceof CodexRunner)) throw new GoalError(400, 'Цели доступны только в Codex');
  return r;
}

registerGoalRoutes(app, {
  read: async (id) => {
    const { server } = await goalThread(id);
    const r = runners.get(id);
    if (r instanceof CodexRunner) return r.getGoal();
    return (await server.request<{ goal: ThreadGoal | null }>('thread/goal/get', { threadId: id })).goal;
  },
  update: async (id, patch) => (await goalRunner(id)).setGoal(patch),
  clear: async (id) => (await goalRunner(id)).clearGoal(),
});

app.post('/api/sessions', async (req, reply) => {
  const b = (req.body || {}) as any;
  const projectKey = b.teamProject;
  const teamRepo = b.teamRepo;
  if (projectKey !== undefined && (typeof projectKey !== 'string' || !projectKey || projectKey !== team.projectKey())) {
    return fail(reply, 409, 'Проверьте подключение к команде и откройте общий проект заново.');
  }
  const engine: Engine = b.engine === 'claude' || b.engine === 'codex' || b.engine === 'gemini' ? b.engine : (state.data.defaults.engine ?? 'claude');
  const promptText = typeof b.text === 'string' ? b.text : '';
  function createdChat(id: string, worktree?: ChatWorktree) {
    repliedAt.delete(id);
    if (projectKey) {
      const explicitTitle = typeof b.teamTitle === 'string' && Boolean(b.teamTitle.trim());
      const title = explicitTitle ? b.teamTitle : promptText;
      team.track(projectKey, id, title, teamRepo, engine, explicitTitle);
    }
    if (engine === 'claude') void claudeTitles.maybeName(id, promptText);
    else if (engine === 'gemini') void geminiTitles.maybeName(id, promptText);
    void pushSessionDiffs();
    return newChatResponse(id, worktree);
  }
  if (b.target !== undefined && b.target !== 'mac') return fail(reply, 400, 'Неизвестный компьютер');
  const mac = b.target === 'mac';
  const serverWorkspace = !mac && (b.computer === undefined || b.computer?.workspace === 'vps');
  let cwd = typeof b.cwd === 'string' && b.cwd.trim() && !mac ? path.resolve(b.cwd) : '';
  if (teamRepo !== undefined && (!projectKey || !serverWorkspace || typeof teamRepo !== 'string' ||
      !UUID_RE.test(teamRepo) || !cwd || team.folder(teamRepo) !== cwd || (await repository(cwd).catch(() => null)) !== cwd)) {
    return fail(reply, 409, 'Проверьте локальную папку репозитория команды.');
  }
  let computerBinding: string | undefined;
  if (serverWorkspace && (!cwd || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())) return fail(reply, 400, 'Папка не существует');
  const message = buildContent(b.text, b.images);
  if (mac && engine !== 'codex') return fail(reply, 400, 'На Mac доступен движок Codex');
  const uuid = typeof b.uuid === 'string' && UUID_RE.test(b.uuid) ? b.uuid : undefined;
  let worktree: ChatWorktree | undefined;
  let discard: (() => Promise<void>) | undefined;
  try {
    const files = parseChatUploads(b.files, message, mac);
    if (!message && !files.length) return fail(reply, 400, 'Пустое сообщение');
    if (b.computer !== undefined) {
      if (mac || (!serverWorkspace && b.worktree !== undefined)) return fail(reply, 400, 'Выберите папку готового проекта на компьютере');
      const created = await computers.create(b.computer);
      computerBinding = created.binding.id;
      cwd = created.cwd ?? cwd;
    }
    if (mac) {
      if (b.worktree !== undefined) return fail(reply, 400, 'Для чата на Mac укажите папку готовой рабочей копии');
      const server = await ensureMac();
      const cwd = await macFolder(server, b.cwd);
      const settings = parseCodexSettings(b, await withinMs(macModels(), 10_000, 'Codex на Mac временно недоступен'));
      const goal = b.goal === undefined ? undefined : parseGoalUpdate(b.goal);
      if (goal && !goal.objective) return fail(reply, 400, 'Введите цель');
      const saved = await saveChatUploads(message, files, server);
      discard = saved.discard;
      const id = await openCodexChat(macDeps, { cwd, settings, content: saved.content!, uuid, goal });
      discard = undefined;
      return createdChat(id);
    }
    const worktreeSpec = b.worktree === undefined ? undefined : chatWorktreeOptions(b.worktree);
    const computerSettings: SessionSettings = computerBinding
      ? { computerBinding, ...(serverWorkspace ? { computerWorkspace: 'vps' } : {}) }
      : {};
    const lastFolder = serverWorkspace ? { cwd } : {};
    if (worktreeSpec && !runners.hasRoom()) return fail(reply, 409, runners.fullMessage());
    if (engine === 'codex') {
      // зависший app-server не держит создание чата дольше 10 с
      const models = await withinMs(prepareCodex(codexDeps), 10_000, 'Codex временно недоступен');
      const settings = { ...parseCodexSettings(b, models), ...computerSettings };
      const goal = b.goal === undefined ? undefined : parseGoalUpdate(b.goal);
      if (goal && !goal.objective) return fail(reply, 400, 'Введите цель');
      const saved = await saveChatUploads(message, files);
      discard = saved.discard;
      if (worktreeSpec) worktree = await createChatWorktree(cwd, worktreeSpec);
      const id = await openCodexChat(codexDeps, { cwd: worktree?.cwd ?? cwd, settings, content: saved.content!, uuid, goal });
      discard = undefined;
      // модель и усилие Codex не кладём в общие «последние»: они не подходят Claude
      state.data.defaults = { ...state.data.defaults, ...lastFolder, engine };
      state.save();
      return createdChat(id, worktree);
    }
    if (engine === 'gemini') {
      if (!fs.existsSync(config.geminiPath)) return fail(reply, 503, 'Antigravity CLI не установлен на сервере');
      if (!runners.hasRoom()) return fail(reply, 409, runners.fullMessage());
      const defaults = geminiSettings(b);
      const settings = { ...defaults, ...computerSettings };
      const saved = await saveChatUploads(message, files);
      discard = saved.discard;
      if (worktreeSpec) worktree = await createChatWorktree(cwd, worktreeSpec);
      const id = randomUUID();
      const dir = worktree?.cwd ?? cwd;
      geminiHistory.create(id, dir);
      state.data.sessionSettings[id] = settings;
      try {
        if (computerBinding) computers.attach(computerBinding, id);
        const runner = startGemini(id, dir, settings);
        await runner.open();
        runner.send(saved.content!, uuid);
        discard = undefined;
      } catch (error) {
        runners.get(id)?.close();
        if (computerBinding) computers.detach(computerBinding);
        geminiHistory.discard(id);
        throw new ChatError(409, geminiError(error));
      }
      state.data.geminiDefaults = defaults;
      state.data.defaults = { ...state.data.defaults, ...lastFolder, engine };
      state.save();
      return createdChat(id, worktree);
    }
    const defaults = cleanSettings(b);
    const settings = { ...defaults, ...computerSettings };
    const saved = await saveChatUploads(message, files);
    discard = saved.discard;
    if (worktreeSpec) worktree = await createChatWorktree(cwd, worktreeSpec);
    const id = randomUUID();
    if (computerBinding) computers.attach(computerBinding, id);
    state.data.sessionSettings[id] = settings;
    state.data.defaults = { ...state.data.defaults, ...defaults, ...lastFolder, engine };
    state.save();
    try {
      const runner = runners.start({ sessionId: id, cwd: worktree?.cwd ?? cwd, settings });
      runner.send(saved.content!, uuid);
      discard = undefined;
    } catch (err) {
      if (computerBinding) computers.detach(computerBinding);
      if (worktree || computerBinding) {
        runners.get(id)?.close();
        delete state.data.sessionSettings[id];
        state.save();
      }
      throw err;
    }
    return createdChat(id, worktree);
  } catch (err) {
    if (worktree) await worktree.rollback().catch(error => console.error('[git worktree] cleanup:', error));
    if (err instanceof GitChangesError) return reply.code(err.status).send({ error: err.message, scope: 'worktree' });
    return sendError(reply, err);
  } finally {
    // Persist the rollback before yielding to the failed HTTP response.
    if (computerBinding && !computers.binding(computerBinding).sessionId) computers.release(computerBinding);
    await discard?.().catch(() => {});
  }
});

function newChatResponse(id: string, worktree?: ChatWorktree) {
  return worktree ? { id, worktree: { branch: worktree.branch, cwd: worktree.cwd } } : { id };
}

app.post('/api/sessions/:id/send', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  await archiveCleanup.wait(id).catch(() => {});
  archiveCleanup.forget(id);
  if (movingChats.has(id)) return fail(reply, 409, CHAT_MOVING);
  const b = (req.body || {}) as any;
  computers.begin(id);
  const capacityRetry = b.capacityRetry === true;
  if (capacityRetry && (typeof b.turnId !== 'string' || !b.turnId || b.turnId.length > 256)) return fail(reply, 400, 'Не указан прерванный ход');
  if (capacityRetry && (b.fork || b.queue)) return fail(reply, 400, 'Продолжение выполняется в текущем чате');
  const message = capacityRetry ? CAPACITY_CONTINUE : buildContent(b.text, b.images);
  const uuid = typeof b.uuid === 'string' && UUID_RE.test(b.uuid) ? b.uuid : undefined;
  let runner = runners.get(id);
  if (capacityRetry && (runner?.engine ?? await resolveEngine(id)) !== 'codex') return fail(reply, 400, 'Продолжение доступно только в Codex');
  let discard: (() => Promise<void>) | undefined;
  let forkBinding: string | undefined;
  try {
    const files = capacityRetry ? [] : parseChatUploads(b.files, message, isMacChat(id));
    if (!message && !files.length) return fail(reply, 400, 'Пустое сообщение');
    let content = message!;
    if (files.length) {
      const remote = isMacChat(id) ? await ensureMac() : undefined;
      const saved = await saveChatUploads(message, files, remote);
      discard = saved.discard;
      content = saved.content!;
      if (movingChats.has(id)) return fail(reply, 409, CHAT_MOVING);
      runner = runners.get(id);
    }
    // A process we start now has nothing to wait for unless it holds a persisted paused queue.
    const requestedQueue = typeof b.queue === 'boolean' ? b.queue : busySendMode() === 'queue';
    const hasSavedQueue = Boolean(state.data.savedQueues?.[id]?.length);
    const queue = requestedQueue && (Boolean(runner) || hasSavedQueue);
    if (typeof content === 'string' && content.trim() === '/compact' && !queue && (runner?.busy || runner?.state.compacting)) return fail(reply, 409, 'Дождитесь завершения ответа');
    let savedTurnId: string | undefined;
    if (capacityRetry && !runner?.state.lastResult) {
      savedTurnId = await savedCapacityTurnId(await ensureCodexForChat(id), id);
      if (savedTurnId !== b.turnId) return fail(reply, 409, 'Этот ход уже завершён или продолжен');
      if (movingChats.has(id)) return fail(reply, 409, CHAT_MOVING);
      runner = runners.get(id);
    }
    const engine = runner?.engine ?? await resolveEngine(id);
    // A fork must never fall through to send() on an already running source.
    if (b.fork) {
      if (b.forkSettings && team.inProject(id)) return fail(reply, 409, 'Откройте форк из списка команды');
      runner = undefined;
    }
    if (!runner && engine === 'gemini') {
      if (b.fork) {
        const sourceChat = geminiHistory.find(id);
        if (!sourceChat) return fail(reply, 404, 'Чат Gemini не найден');
        if (!fs.existsSync(config.geminiPath)) return fail(reply, 503, 'Antigravity CLI не установлен на сервере');
        if (!runners.hasRoom()) return fail(reply, 409, runners.fullMessage());
        const settings = state.data.sessionSettings[id] || {};
        const cloned = settings.computerBinding ? await computers.clone(settings.computerBinding) : undefined;
        forkBinding = cloned?.binding.id;
        const forkSettings: SessionSettings = {
          ...settings,
          ...(b.forkSettings ? geminiSettings(b.forkSettings) : {}),
          ...(forkBinding ? { computerBinding: forkBinding } : {}),
        };
        const newId = randomUUID();
        const forkDir = cloned?.cwd ?? chatFolder(id, sourceChat.cwd);
        geminiHistory.fork(id, newId, forkDir);
        state.data.sessionSettings[newId] = forkSettings;
        try {
          if (forkBinding) computers.attach(forkBinding, newId);
          const forked = startGemini(newId, forkDir, forkSettings);
          forked.setForkSource(sourceChat.nativeId);
          await forked.open();
          forked.send(content, uuid);
        } catch (error) {
          runners.get(newId)?.close();
          if (forkBinding) computers.detach(forkBinding);
          geminiHistory.discard(newId);
          throw new ChatError(409, geminiError(error));
        }
        forkBinding = undefined;
        discard = undefined;
        state.save();
        if (team.inProject(id)) team.track(team.projectKey()!, newId, 'Продолжение чата', team.repo(id), 'gemini');
        void pushSessionDiffs();
        return { id: newId, forked: true };
      }
      runner = await resumeGemini(id);
      if (!runner) return fail(reply, 404, 'Чат Gemini не найден');
    } else if (!runner && engine === 'codex') {
      const settings = state.data.sessionSettings[id] || {};
      // после падения app-server каталог пуст, пока он не поднялся: поднимаем и перечитываем
      const server = await ensureCodexForChat(id);
      // каталог мог ещё не дочитать полный `thread/list`: существование и папку тогда спрашиваем у самого треда
      const original = (isMacChat(id) ? undefined : codexCatalog.get(id)?.cwd) ?? (await codexThreadCwd(server, id));
      if (!original) return fail(reply, 404, 'Сессия не найдена');
      const deps = depsForChat(id);
      if (settings.fast) await codexModels(deps); // быстрый режим без списка моделей не знает своего уровня
      const cwd = chatFolder(id, original);
      if (isMacChat(id)) await macFolder(server, cwd);
      if (movingChats.has(id)) return fail(reply, 409, CHAT_MOVING);
      if (b.fork) {
        const cloned = settings.computerBinding ? await computers.clone(settings.computerBinding) : undefined;
        forkBinding = cloned?.binding.id;
        const forkSettings = b.forkSettings
          ? { ...settings, ...parseCodexSettings(b.forkSettings, await codexModels(deps), settings) }
          : { ...settings };
        if (forkBinding) forkSettings.computerBinding = forkBinding;
        const newId = await openCodexChat(deps, { cwd: cloned?.cwd ?? cwd, settings: forkSettings, content, uuid, fromId: id });
        forkBinding = undefined;
        discard = undefined;
        if (team.inProject(id)) team.track(team.projectKey()!, newId, 'Продолжение чата', team.repo(id), 'codex');
        return { id: newId, forked: true };
      }
      await archiveCleanup.wait(id).catch(() => {});
      archiveCleanup.forget(id);
      if (movingChats.has(id)) return fail(reply, 409, CHAT_MOVING);
      runner = runners.get(id) ?? runners.start({ engine: 'codex', sessionId: id, cwd, resume: id, settings: state.data.sessionSettings[id] ?? settings, target: macTarget(id) });
      hydrateRunnerQueue(id, runner);
    } else if (!runner) {
      await catalog.refresh();
      if (movingChats.has(id)) return fail(reply, 409, CHAT_MOVING);
      const session = catalog.get(id);
      if (!session) return fail(reply, 404, 'Сессия не найдена');
      const cwd = chatFolder(id, session.cwd);
      if (!cwd) return fail(reply, 404, 'Сессия не найдена');
      const live = !runners.get(id) && liveProcesses().get(id);
      const settings = state.data.sessionSettings[id] || {};
      if (live || b.fork) {
        if (!b.fork) return fail(reply, 409, 'live');
        const newId = randomUUID();
        const cloned = settings.computerBinding ? await computers.clone(settings.computerBinding) : undefined;
        forkBinding = cloned?.binding.id;
        const forkSettings = { ...settings, ...cleanSettings(b.forkSettings), ...(forkBinding ? { computerBinding: forkBinding } : {}) };
        if (forkBinding) computers.attach(forkBinding, newId);
        state.data.sessionSettings[newId] = forkSettings;
        state.save();
        const forked = runners.start({ sessionId: newId, cwd: cloned?.cwd ?? cwd, resume: id, fork: true, settings: forkSettings });
        forked.send(content, uuid);
        forkBinding = undefined;
        discard = undefined;
        if (team.inProject(id)) team.track(team.projectKey()!, newId, 'Продолжение чата', team.repo(id), 'claude');
        return { id: newId, forked: true };
      }
      runner = runners.start({ sessionId: id, cwd, resume: id, settings });
      hydrateRunnerQueue(id, runner);
    }
    if (capacityRetry) {
      if (!(runner instanceof CodexRunner) || !runner.continueAfterCapacity(b.turnId, savedTurnId)) return fail(reply, 409, 'Этот ход уже завершён или продолжен');
    } else if (queue) runner.enqueue(content, uuid);
    else runner.send(content, uuid);
    repliedAt.delete(id);
    team.changed(id);
    discard = undefined;
  } catch (err) {
    return sendError(reply, err);
  } finally {
    if (forkBinding) {
      const forkId = computers.binding(forkBinding).sessionId;
      if (forkId) { runners.get(forkId)?.close(); delete state.data.sessionSettings[forkId]; }
      computers.release(forkBinding);
    }
    await discard?.().catch(() => {});
  }
  return { id };
});

// Messages waiting for the turn to end: send one right away, drop one, or clear all.
app.post('/api/sessions/:id/queue/clear', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const runner = runners.get(id);
  const hadSaved = Boolean(state.data.savedQueues?.[id]?.length);
  if (hadSaved) {
    delete state.data.savedQueues![id];
    state.save();
  }
  const cleared = runner?.clearQueue?.() ?? false;
  if (!cleared && hadSaved) {
    for (const c of clients) if (c.subs.has(id)) send(c, { type: 'runner', sessionId: id, state: runnerSnapshotOrSaved(id) });
  }
  if (!cleared && !hadSaved) return fail(reply, 404, 'Очередь уже пуста');
  return { ok: true };
});

app.post('/api/sessions/:id/queue/:uuid/:action', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const { uuid, action } = req.params as any;
  if (!UUID_RE.test(uuid) || (action !== 'now' && action !== 'cancel')) return fail(reply, 400, 'bad request');
  let runner = runners.get(id);
  if (!runner && state.data.savedQueues?.[id]?.some((item) => item.uuid === uuid)) {
    if (action === 'cancel') {
      const rest = state.data.savedQueues[id].filter((item) => item.uuid !== uuid);
      if (rest.length) state.data.savedQueues[id] = rest;
      else delete state.data.savedQueues[id];
      state.save();
      for (const c of clients) if (c.subs.has(id)) send(c, { type: 'runner', sessionId: id, state: runnerSnapshotOrSaved(id) });
      return { ok: true };
    }
    try {
      const engine = await resolveEngine(id);
      if (engine === 'gemini') {
        runner = await resumeGemini(id);
      } else if (engine === 'codex') {
        const settings = state.data.sessionSettings[id] || {};
        const server = await ensureCodexForChat(id);
        const original = (isMacChat(id) ? undefined : codexCatalog.get(id)?.cwd) ?? (await codexThreadCwd(server, id));
        if (original) {
          const cwd = chatFolder(id, original);
          if (isMacChat(id)) await macFolder(server, cwd);
          runner = runners.get(id) ?? runners.start({ engine: 'codex', sessionId: id, cwd, resume: id, settings, target: macTarget(id) });
          hydrateRunnerQueue(id, runner);
        }
      } else {
        await catalog.refresh();
        const session = catalog.get(id);
        const cwd = session ? chatFolder(id, session.cwd) : undefined;
        if (cwd) {
          runner = runners.start({ sessionId: id, cwd, resume: id, settings: state.data.sessionSettings[id] || {} });
          hydrateRunnerQueue(id, runner);
        }
      }
    } catch (err) {
      return sendError(reply, err);
    }
  }
  const done = action === 'now' ? runner?.sendQueued(uuid) : runner?.cancelQueued(uuid);
  if (!done) return fail(reply, 404, 'Сообщения уже нет в очереди');
  return { ok: true };
});

app.post('/api/sessions/:id/interrupt', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  computers.cancel(id);
  await runners.get(id)?.interrupt();
  return { ok: true };
});

app.post('/api/sessions/:id/settings', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  if (engineOf(id) === 'codex') {
    try {
      if (isMacChat(id)) await ensureMac();
      return { settings: await updateCodexSettings(depsForChat(id), id, req.body) };
    } catch (err) {
      return fail(reply, err instanceof ChatError ? err.status : 500, (err as Error).message);
    }
  }
  if (engineOf(id) === 'gemini') {
    try {
      const next = geminiSettings(req.body);
      const runner = runners.get(id);
      if (runner) {
        if (next.model) await runner.setModel(next.model);
        if (next.effort) await runner.setEffort(next.effort);
        if (next.permissionMode) await runner.setPermissionMode(next.permissionMode);
      }
      const settings: SessionSettings = { ...state.data.sessionSettings[id], ...next };
      if (runner && next.model && !next.effort) {
        if (runner.state.settings.effort) settings.effort = runner.state.settings.effort;
        else delete settings.effort;
      }
      state.data.sessionSettings[id] = settings;
      // Computer grants belong to this particular chat, never to the next one.
      state.data.geminiDefaults = geminiSettings({ ...state.data.geminiDefaults, ...settings });
      state.save();
      return { settings };
    } catch (error) { return sendError(reply, error); }
  }
  const next = cleanSettings(req.body);
  const runner = runners.get(id);
  try {
    if (runner) {
      if (next.model) await runner.setModel(next.model);
      if (next.effort) await runner.setEffort(next.effort);
      if (next.permissionMode) await runner.setPermissionMode(next.permissionMode);
      if (next.fast !== undefined) await runner.setFast(next.fast);
    }
  } catch (err) {
    return fail(reply, 500, (err as Error).message);
  }
  state.data.sessionSettings[id] = { ...state.data.sessionSettings[id], ...next };
  state.data.defaults = { ...state.data.defaults, ...next };
  state.save();
  return { settings: state.data.sessionSettings[id] };
});

app.post('/api/sessions/:id/permission', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const b = (req.body || {}) as any;
  const runner = runners.get(id);
  if (typeof b.requestId !== 'string') return fail(reply, 404, 'Запрос не найден');
  const d: PermissionDecision = {
    decision: ['allow', 'allow_always', 'deny'].includes(b.decision) ? b.decision : 'deny',
    message: typeof b.message === 'string' ? b.message.slice(0, 5000) : undefined,
    answers:
      b.answers && typeof b.answers === 'object'
        ? Object.fromEntries(Object.entries(b.answers).map(([k, v]) => [String(k), String(v).slice(0, 5000)]))
        : undefined,
    nextMode: MODES.includes(b.nextMode) ? b.nextMode : undefined,
  };
  const ok = computers.respond(id, b.requestId, d) || await runner?.respond(b.requestId, d);
  return ok ? { ok } : fail(reply, 404, 'Запрос уже обработан');
});

app.post('/api/sessions/:id/archive', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const archived = Boolean((req.body as any)?.archived);
  if (archived) state.data.archived[id] = Date.now();
  else delete state.data.archived[id];
  if (!archived) {
    await archiveCleanup.wait(id).catch(() => {});
    archiveCleanup.forget(id);
  }
  state.save();
  void pushSessionDiffs();
  if (archived) chatbot.onArchive(id);
  if (archived) void sweepArchivedCodex(hostForChat(id));
  return { archived };
});

app.post('/api/sessions/:id/rename', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const title = String((req.body as any)?.title || '').trim().slice(0, 200);
  if (!title) return fail(reply, 400, 'Пустое название');
  try {
    await renameChat(id, title);
    team.changed(id, title, true);
  } catch (err) {
    return fail(reply, 500, (err as Error).message);
  }
  return { ok: true };
});

app.post('/api/sessions/:id/move', async (req, reply) => {
  const id = sessionId(req, reply);
  if (!id) return;
  const cwd = chatMoveDestination(reply, (req.body as { cwd?: unknown } | undefined)?.cwd);
  if (!cwd) return;
  const [result] = await moveChats([id], cwd);
  return result.error ? fail(reply, result.status, result.error) : { cwd };
});

app.post('/api/sessions/move', async (req, reply) => {
  const { ids, cwd: destination } = (req.body || {}) as { ids?: unknown; cwd?: unknown };
  if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && UUID_RE.test(id))) {
    return fail(reply, 400, 'Неверный список чатов');
  }
  const cwd = chatMoveDestination(reply, destination);
  if (!cwd) return;
  return { cwd, results: await moveChats([...new Set<string>(ids)], cwd) };
});

function chatMoveDestination(reply: FastifyReply, destination: unknown): string | undefined {
  const cwd = absPath(destination);
  if (!cwd) {
    fail(reply, 400, 'Нужен абсолютный путь');
    return;
  }
  try {
    if (!fs.statSync(cwd).isDirectory()) {
      fail(reply, 400, 'Это не папка');
      return;
    }
    fs.accessSync(cwd, fs.constants.R_OK | fs.constants.X_OK);
  } catch (err) {
    fsError(reply, err);
    return;
  }
  return cwd;
}

async function moveChats(ids: string[], cwd: string) {
  if (ids.some((id) => !catalog.get(id) && !codexCatalog.get(id) && !geminiHistory.find(id))) await refreshCatalogs();
  const failures = new Map<string, { status: number; error: string }>();
  const candidates = new Map<string, ChatRunner | undefined>();
  const live = liveProcesses();
  for (const id of ids) {
    if (isMacChat(id) || usesComputerFolder(id)) {
      failures.set(id, { status: 409, error: 'Для другой папки на Mac создайте новый чат' });
      continue;
    }
    const session = catalog.get(id) ?? codexCatalog.get(id) ?? geminiHistory.find(id);
    if (!session) {
      failures.set(id, { status: 404, error: 'Чат не найден' });
      continue;
    }
    if (movingChats.has(id)) {
      failures.set(id, { status: 409, error: CHAT_MOVING });
      continue;
    }
    if (cwd === chatFolder(id, session.cwd)) continue;

    const runner = runners.get(id);
    if (runner && (runner.busy || runner.hasQueue || runner.hasBackgroundWork ||
      runner.state.compacting || runner.state.pending.length || runner.state.capacityRetry)) {
      failures.set(id, { status: 409, error: 'Дождитесь завершения работы в чате и освободите очередь сообщений' });
    } else if (!runner && engineOf(id) === 'claude' && live.has(id)) {
      failures.set(id, { status: 409, error: 'Закройте чат в терминале перед переносом' });
    } else {
      candidates.set(id, runner);
    }
  }
  // Reserve all candidates before waiting for idle Claude processes to exit.
  for (const id of candidates.keys()) movingChats.add(id);
  try {
    await Promise.all([...candidates].map(async ([id, runner]) => {
      try {
        await runner?.close();
      } catch (err) {
        console.error('chat move close failed', err);
        failures.set(id, { status: 500, error: 'Не удалось завершить процесс чата' });
      }
    }));
    const previous = new Map<string, string | undefined>();
    for (const id of candidates.keys()) {
      if (failures.has(id)) continue;
      previous.set(id, state.data.sessionFolders[id]);
      state.data.sessionFolders[id] = cwd;
    }
    if (previous.size) {
      try {
        state.saveNow();
        void pushSessionDiffs();
      } catch (err) {
        console.error('chat move save failed', err);
        for (const [id, folder] of previous) {
          if (folder === undefined) delete state.data.sessionFolders[id];
          else state.data.sessionFolders[id] = folder;
          failures.set(id, { status: 500, error: 'Не удалось сохранить рабочую папку чата' });
        }
      }
    }
  } finally {
    for (const id of candidates.keys()) movingChats.delete(id);
  }
  return ids.map((id) => ({ id, status: 200, changed: candidates.has(id) && !failures.has(id), ...failures.get(id) }));
}

async function renameChat(id: string, title: string) {
  if (isMacChat(id)) {
    const server = await ensureMac();
    await server.request('thread/name/set', { threadId: id, name: title }, 5000);
    state.data.macChats[id].title = title;
    state.save();
  } else if (engineOf(id) === 'codex') await codexCatalog.rename(id, title);
  else if (engineOf(id) === 'gemini') geminiHistory.rename(id, title);
  else {
    const s = catalog.get(id);
    await renameSession(id, title, s?.cwd ? { dir: s.cwd } : undefined);
  }
  void pushSessionDiffs();
  chatbot.onRename(id, title);
}

// ---------- Telegram chat bot: writing into a topic, starting a chat from a new topic ----------

async function sendFromBot(id: string, text: string, images: ImageIn[]): Promise<SendResult> {
  const content = buildContent(text, images);
  if (!content) return 'ok';
  if (movingChats.has(id)) throw new Error(CHAT_MOVING);
  let runner = runners.get(id);
  const engine = runner?.engine ?? await resolveEngine(id);
  if (!runner && engine === 'gemini') {
    runner = await resumeGemini(id);
    if (!runner) return 'missing';
  } else if (!runner && engine === 'codex') {
    await withinMs(isMacChat(id) ? macModels() : prepareCodex(codexDeps), 10_000, 'Codex временно недоступен');
    const server = hostForChat(id).server()!;
    const original = (isMacChat(id) ? undefined : codexCatalog.get(id)?.cwd) ?? (await codexThreadCwd(server, id));
    if (movingChats.has(id)) throw new Error(CHAT_MOVING);
    if (!original) return 'missing';
    const cwd = chatFolder(id, original);
    if (isMacChat(id)) await macFolder(server, cwd);
    runner = runners.start({ engine: 'codex', sessionId: id, cwd, resume: id, settings: state.data.sessionSettings[id] || {}, target: macTarget(id) });
  } else if (!runner) {
    await catalog.refresh();
    if (movingChats.has(id)) throw new Error(CHAT_MOVING);
    const session = catalog.get(id);
    if (!session) return 'missing';
    const cwd = chatFolder(id, session.cwd);
    if (!cwd) return 'missing';
    if (!runners.get(id) && liveProcesses().has(id)) return 'live';
    runner = runners.start({ sessionId: id, cwd, resume: id, settings: state.data.sessionSettings[id] || {} });
  }
  runner.send(content);
  return 'ok';
}

async function botModels(engine: Engine): Promise<BotModel[]> {
  if (engine === 'codex') return prepareCodex(codexDeps);
  if (engine === 'gemini') return (await geminiAccount(config.geminiPath)).models;
  return (await getModels()).map(m => ({
    value: m.value, displayName: m.displayName,
    supportedEffortLevels: m.supportedEffortLevels?.length ? m.supportedEffortLevels : m.supportsEffort ? EFFORTS : [],
  }));
}

// A Linear project name is a display label. Never resolve it as a local path.
function projectNames() {
  const names = state.data.projectNames;
  return team.projectName && !names[botFolder] ? { ...names, [botFolder]: team.projectName } : names;
}

/** Separate working directory and one restricted turn, with no inherited project or computer. */
async function draftIssue(engine: Engine, prompt: string, cancel: AbortSignal, choice: BotChoice = {}): Promise<string> {
  const cwd = botFolder;
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  if (team.projectName) for (const client of clients) send(client, { type: 'project_names', names: projectNames() });
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(180_000)]);
  let finish!: DraftTurn['finish'];
  const output = new Promise<string | undefined>(resolve => { finish = resolve; });
  const draft = { signal, finish };
  const abort = () => finish();
  signal.addEventListener('abort', abort, { once: true });
  let id: string | undefined;
  try {
    signal.throwIfAborted();
    if (engine === 'codex') {
      const models = await withinMs(prepareCodex(codexDeps), 10_000, 'Codex временно недоступен');
      signal.throwIfAborted();
      const settings = parseCodexSettings({ model: choice.model, effort: choice.effort, permissionMode: 'plan' }, models);
      id = await openCodexChat(codexDeps, { cwd, content: prompt, settings, draft });
    } else {
      id = randomUUID();
      const settings: SessionSettings = { engine, model: choice.model, effort: choice.effort,
        permissionMode: engine === 'gemini' ? 'plan' : 'dontAsk' };
      if (engine === 'gemini') geminiHistory.create(id, cwd);
      state.data.sessionSettings[id] = settings;
      try {
        runners.start({ engine, sessionId: id, cwd, settings, draft }).send(prompt);
        state.save();
      } catch (error) {
        delete state.data.sessionSettings[id];
        if (engine === 'gemini') geminiHistory.discard(id);
        throw error;
      }
    }
    const result = await output;
    if (!result || signal.aborted) throw new Error('Не удалось подготовить задачу');
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
    if (id) void runners.get(id)?.close();
  }
}

async function createFromBot(cwd: string, text: string, images: ImageIn[], engine: Engine = 'claude'): Promise<string> {
  const content = buildContent(text, images);
  if (!content) throw new Error('Пустое сообщение');
  if (engine === 'codex') {
    const models = await withinMs(prepareCodex(codexDeps), 10_000, 'Codex временно недоступен');
    // Общие последние настройки содержат модель Claude: Codex начинает со своих настроек по умолчанию.
    const permissionMode = state.data.defaults.permissionMode;
    const settings = parseCodexSettings({ permissionMode: CODEX_MODES.includes(permissionMode!) ? permissionMode : 'default' }, models);
    return openCodexChat(codexDeps, { cwd, settings, content });
  }
  if (engine === 'gemini') {
    if (!fs.existsSync(config.geminiPath)) throw new Error('Antigravity CLI не установлен на сервере');
    if (!runners.hasRoom()) throw new Error(runners.fullMessage());
    const defaults = state.data.geminiDefaults || {};
    const permissionMode = defaults.permissionMode && GEMINI_MODES.some((m) => m === defaults.permissionMode) ? defaults.permissionMode : 'bypassPermissions';
    const settings: SessionSettings = { ...defaults, permissionMode, engine: 'gemini' };
    const id = randomUUID();
    geminiHistory.create(id, cwd);
    state.data.sessionSettings[id] = settings;
    try {
      const runner = startGemini(id, cwd, settings);
      await runner.open();
      runner.send(content);
    } catch (error) {
      runners.get(id)?.close();
      geminiHistory.discard(id);
      throw new Error(geminiError(error));
    }
    state.save();
    return id;
  }
  const { cwd: _lastCwd, engine: _lastEngine, ...settings } = state.data.defaults;
  const id = randomUUID();
  state.data.sessionSettings[id] = settings;
  state.save();
  runners.start({ sessionId: id, cwd, settings }).send(content);
  return id;
}

/** Folders by their latest-created chat, newest first, with the custom group names from the sidebar. */
function recentFolders(): { cwd: string; label: string }[] {
  const home = os.homedir();
  const names = projectNames();
  const seen = new Set<string>();
  const out: { cwd: string; label: string }[] = [];
  for (const s of [...catalog.list(), ...codexCatalog.list(), ...geminiHistory.list()].sort((a, b) => b.createdAt - a.createdAt)) {
    const cwd = chatFolder(s.id, s.cwd);
    if (!cwd || seen.has(cwd) || !fs.existsSync(cwd)) continue;
    seen.add(cwd);
    out.push({ cwd, label: names[cwd] || cwd.replace(home, '~') });
  }
  if (!seen.has(home)) out.push({ cwd: home, label: '~' });
  return out;
}

app.post('/api/projects/name', async (req, reply) => {
  const b = (req.body || {}) as any;
  const cwd = typeof b.cwd === 'string' ? b.cwd : '';
  if (!cwd || cwd.length > 1000) return fail(reply, 400, 'Нет папки');
  const name = String(b.name ?? '').trim().slice(0, 80);
  if (name) state.data.projectNames[cwd] = name;
  else delete state.data.projectNames[cwd];
  state.save();
  for (const c of clients) send(c, { type: 'project_names', names: projectNames() });
  return { ok: true };
});

/** The user's sidebar order. Until they first move something, groups go by their latest-created chat. */
function sidebarOrder(): SidebarOrder {
  if (!state.data.sidebarOrder) {
    const newest = new Map<string, number>();
    for (const s of [...catalog.list(), ...codexCatalog.list(), ...geminiHistory.list()]) {
      const cwd = chatFolder(s.id, s.cwd) || '';
      newest.set(cwd, Math.max(newest.get(cwd) || 0, s.createdAt));
    }
    state.data.sidebarOrder = { groups: [...newest.entries()].sort((a, b) => b[1] - a[1]).map(([cwd]) => cwd), chats: {} };
    state.save();
  }
  return state.data.sidebarOrder;
}

const keyList = (v: unknown, max: number): string[] | null =>
  Array.isArray(v) && v.length <= 10_000 && v.every((k) => typeof k === 'string' && k.length <= max) ? [...new Set(v as string[])] : null;

/** Saves a dragged group order (`groups`), or the chat order of one group (`cwd` + `chats`). */
app.post('/api/sidebar-order', async (req, reply) => {
  await catalog.ready;
  const b = (req.body || {}) as any;
  const order = sidebarOrder();
  if (b.groups !== undefined) {
    const groups = keyList(b.groups, 4096);
    if (!groups) return fail(reply, 400, 'Неверный порядок групп');
    order.groups = groups;
  } else {
    const cwd = typeof b.cwd === 'string' && b.cwd.length <= 4096 ? b.cwd : null;
    const chats = keyList(b.chats, 100);
    if (cwd === null || !chats) return fail(reply, 400, 'Неверный порядок чатов');
    if (chats.length) order.chats[cwd] = chats;
    else delete order.chats[cwd];
  }
  state.save();
  for (const c of clients) send(c, { type: 'sidebar_order', order });
  return { ok: true };
});

// ---------- folder picker (new chat) ----------

const MAX_DIRS = 2000;

function absPath(v: unknown): string | null {
  return typeof v === 'string' && path.isAbsolute(v) && v.length < 4096 && !v.includes('\0') ? path.resolve(v) : null;
}

function fsError(reply: FastifyReply, err: unknown) {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return fail(reply, 404, 'Папка не существует');
  if (code === 'ENOTDIR') return fail(reply, 400, 'Это не папка');
  if (code === 'EEXIST') return fail(reply, 409, 'Такая папка уже есть');
  if (code === 'EACCES' || code === 'EPERM') return fail(reply, 403, 'Нет доступа');
  return fail(reply, 500, (err as Error).message);
}

/** Subfolders of a folder. Dot-folders are only counted unless asked for. */
app.get('/api/dirs', async (req, reply) => {
  const q = req.query as any;
  const dir = q.path ? absPath(q.path) : os.homedir();
  if (!dir) return fail(reply, 400, 'Нужен абсолютный путь');
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    return fsError(reply, err);
  }
  const dirs: string[] = [];
  let hidden = 0;
  for (const d of entries) {
    const isDir = d.isDirectory() || (d.isSymbolicLink() && (await fs.promises.stat(path.join(dir, d.name)).then((s) => s.isDirectory(), () => false)));
    if (!isDir) continue;
    if (d.name.startsWith('.') && q.hidden !== '1') hidden++;
    else dirs.push(d.name);
  }
  dirs.sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
  return { path: dir, parent: dir === '/' ? null : path.dirname(dir), dirs: dirs.slice(0, MAX_DIRS), truncated: dirs.length > MAX_DIRS, hidden };
});

app.post('/api/dirs', async (req, reply) => {
  const b = (req.body || {}) as any;
  const parent = absPath(b.parent);
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!parent) return fail(reply, 400, 'Нужен абсолютный путь');
  if (!name || name === '.' || name === '..' || /[/\0]/.test(name) || Buffer.byteLength(name) > 255) return fail(reply, 400, 'Недопустимое имя папки');
  const dir = path.join(parent, name);
  try {
    await fs.promises.mkdir(dir);
  } catch (err) {
    return fsError(reply, err);
  }
  return { path: dir };
});

app.get('/api/git/branches', async (req, reply) => {
  const { cwd: raw } = req.query as { cwd?: unknown };
  const dir = absPath(raw);
  if (!dir) return fail(reply, 400, 'Нужен абсолютный путь');
  try {
    return await listGitBranches(dir);
  } catch (err) {
    if (err instanceof GitChangesError) return fail(reply, err.status, err.message);
    return fail(reply, 503, 'Не удалось получить список веток Git');
  }
});

// ---------- file manager ----------

registerFileRoutes(app);
registerVoiceRoutes(app);
registerVisualizationRoutes(app);
registerAccessRoutes(app, () => config.access, broadcastAccess);

// ---------- scheduled tasks: each run is a new chat in the task's folder ----------

async function launchScheduled(t: ScheduledTask, title: string): Promise<string> {
  if (t.settings.engine === 'codex') {
    const models = await withinMs(prepareCodex(codexDeps), 10_000, 'Codex временно недоступен');
    const settings = parseCodexSettings(t.settings, models);
    const id = await openCodexChat(codexDeps, { cwd: t.cwd, settings, content: t.prompt });
    await codexCatalog.rename(id, title).catch((err) => console.error('scheduled chat title failed', err));
    return id;
  }
  const id = randomUUID();
  const settings = { ...t.settings };
  runners.start({ sessionId: id, cwd: t.cwd, settings }).send(t.prompt);
  state.data.sessionSettings[id] = settings;
  state.save();
  void titleWhenWritten(id, title);
  return id;
}

/** The title goes into the transcript, which appears once the CLI has written the first message. */
async function titleWhenWritten(id: string, title: string) {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    await catalog.refresh();
    if (!catalog.get(id)) continue;
    try {
      await renameChat(id, title);
    } catch (err) {
      console.error('scheduled chat title failed', err);
    }
    return;
  }
}

const scheduler = new Scheduler({
  launch: launchScheduled,
  hasRoom: () => runners.hasRoom(),
  paused: () => restartRequested,
  cleanSettings,
  changed: (tasks) => {
    for (const c of clients) send(c, { type: 'schedules', tasks });
  },
  alert: (t, error) => void telegram.notify(`⏰ Задача «${escapeHtml(t.name)}» не запустилась: ${escapeHtml(error)}`),
});
registerScheduleRoutes(app, scheduler);

// `claude-web schedule`: the same routes on a unix socket in the data dir. Only this user can reach it
// (the dir is 0700), and never through Caddy, so it needs no login.
const control = Fastify({ bodyLimit: 1024 * 1024 });
await control.register(fastifyWebsocket, { options: { maxPayload: MAX_FRAME_BYTES } });
registerComputerControl(control, computers);
registerGoogleControl(control);
registerConnectors(app, control);
registerScheduleRoutes(control, scheduler);
registerAgentBrowserControl(control, {
  manager: agentBrowser,
  available: browserAccess.available,
  chatExists: async (id) => {
    if (runners.get(id) || geminiHistory.find(id) || catalog.get(id) || codexCatalog.get(id)) return true;
    await refreshCatalogs();
    return Boolean(catalog.get(id) || codexCatalog.get(id));
  },
  chats: () => runners.all().map((r) => ({ id: r.sessionId, cwd: r.cwd, engine: r.engine })),
});

control.get('/updates', async () => serverUpdater.status());
control.post('/updates/check', async (req) => {
  const b = (req.body || {}) as { autoApply?: unknown };
  return serverUpdater.check({ autoApply: typeof b.autoApply === 'boolean' ? b.autoApply : false });
});
control.post('/updates/install', async (req) => {
  const b = (req.body || {}) as { immediate?: unknown };
  return serverUpdater.install({ immediate: Boolean(b.immediate) });
});

// ---------- terminals ----------

const termSize = (v: unknown, fallback: number, max: number) => Math.min(Math.max(Math.floor(Number(v)) || fallback, 2), max);

function terminalId(req: FastifyRequest, reply: FastifyReply): string | null {
  const id = (req.params as any).id;
  if (typeof id !== 'string' || !TERMINAL_ID_RE.test(id)) {
    fail(reply, 400, 'bad terminal id');
    return null;
  }
  return id;
}

app.get('/api/terminals', async () => ({ terminals: await terminals.list() }));

app.post('/api/terminals', async (req, reply) => {
  const b = (req.body || {}) as any;
  const command = typeof b.command === 'string' && b.command.trim() ? b.command : undefined;
  if (command && command.length > 64 * 1024) return fail(reply, 400, 'Команда слишком длинная');
  const title = typeof b.title === 'string' ? b.title : undefined;
  const requestedCwd = typeof b.cwd === 'string' && b.cwd ? path.resolve(b.cwd) : '';
  let cwd = requestedCwd || os.homedir();
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    if (command) cwd = os.homedir();
    else return fail(reply, 400, 'Папка не существует');
  }
  try {
    const id = await terminals.create(cwd, termSize(b.cols, 120, 1000), termSize(b.rows, 32, 500), { command, title });
    void pushTerminals();
    return { id };
  } catch (err) {
    return fail(reply, 500, (err as Error).message);
  }
});

app.post('/api/terminals/:id/rename', async (req, reply) => {
  const id = terminalId(req, reply);
  if (!id) return;
  try {
    await terminals.rename(id, String((req.body as any)?.title ?? ''));
  } catch (err) {
    return fail(reply, 404, (err as Error).message);
  }
  void pushTerminals();
  return { ok: true };
});

app.get('/api/terminals/:id/text', async (req, reply) => {
  const id = terminalId(req, reply);
  if (!id) return;
  try {
    return { text: await terminals.capture(id, termSize((req.query as any).lines, 5000, 50_000)) };
  } catch (err) {
    return fail(reply, 404, (err as Error).message);
  }
});

app.post('/api/terminals/:id/close', async (req, reply) => {
  const id = terminalId(req, reply);
  if (!id) return;
  try {
    await terminals.close(id);
  } catch {
    /* already gone */
  }
  void pushTerminals();
  return { ok: true };
});

// ---------- websocket ----------

app.register(async (f) => {
  f.get('/api/ws', { websocket: true }, (socket, req) => {
    const origin = req.headers.origin;
    if (!origin || !allowedOrigins().has(origin)) {
      socket.close(4003, 'bad origin');
      return;
    }
    const client: Client = { ws: socket, subs: new Set(), sessionHash: req.webSession!.hash };
    clients.add(client);
    send(client, { type: 'hello', activity: activity(), rateLimits: rateLimits(), system: systemNow(), build: currentBuild(), updates: serverUpdater.status(), busySendMode: busySendMode() });
    void terminals.list().then((list) => send(client, { type: 'terminals', terminals: list }));
    void refreshUsage(5 * 60_000, true);
    const ping = setInterval(() => {
      if (!auth.isAlive(client.sessionHash)) socket.close(4001, 'session ended');
      else socket.ping();
    }, 15_000);
    socket.on('message', (raw) => {
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!auth.isAlive(client.sessionHash)) {
        socket.close(4001, 'session ended');
        return;
      }
      if (m.type === 'subscribe' && UUID_RE.test(m.sessionId)) {
        void subscribe(client, m.sessionId, Number(m.total) || 0, Number(m.epoch) || 0).catch((err) =>
          console.error('subscribe failed', err),
        );
      } else if (m.type === 'unsubscribe' && typeof m.sessionId === 'string') {
        unsubscribe(client, m.sessionId);
      }
    });
    socket.on('close', () => {
      clearInterval(ping);
      for (const id of [...client.subs]) unsubscribe(client, id);
      clients.delete(client);
    });
  });

  // One socket per open terminal view. Binary frames carry terminal bytes both ways,
  // text frames carry JSON control messages. Close codes: 4000 shell exited, 4004 no such terminal.
  f.get('/api/terminals/:id/ws', { websocket: true }, (socket, req) => {
    const origin = req.headers.origin;
    if (!origin || !allowedOrigins().has(origin)) {
      socket.close(4003, 'bad origin');
      return;
    }
    const id = String((req.params as any).id);
    if (!TERMINAL_ID_RE.test(id)) {
      socket.close(4004, 'not found');
      return;
    }
    const q = req.query as Record<string, string>;
    const sessionHash = req.webSession!.hash;
    termSockets.set(socket, sessionHash);
    let cols = termSize(q.cols, 80, 1000);
    let rows = termSize(q.rows, 24, 500);
    /** input that arrives before the pty is up */
    const early: Buffer[] = [];
    let pty: IPty | null = null;
    let closed = false;
    let drain: NodeJS.Timeout | undefined;

    void terminals.exists(id).then((ok) => {
      if (closed) return;
      if (!ok) {
        socket.close(4004, 'not found');
        return;
      }
      const p = terminals.attach(id, cols, rows);
      pty = p;
      for (const b of early.splice(0)) p.write(b);
      p.onData((data) => {
        if (socket.readyState !== 1) return;
        socket.send(Buffer.from(data, 'utf8'));
        // Slow connection: stop reading so tmux skips frames instead of us queueing them.
        if (socket.bufferedAmount > 1 << 20 && !drain) {
          p.pause();
          drain = setInterval(() => {
            if (socket.bufferedAmount > 1 << 18) return;
            clearInterval(drain);
            drain = undefined;
            p.resume();
          }, 50);
        }
      });
      p.onExit(() => {
        pty = null;
        if (closed) return;
        // The client also exits when detached from elsewhere; only a gone session means the shell ended.
        void terminals.exists(id).then((alive) => {
          socket.close(alive ? 4002 : 4000, alive ? 'detached' : 'exited');
          void pushTerminals();
        });
      });
    });

    const ping = setInterval(() => {
      if (!auth.isAlive(sessionHash)) socket.close(4001, 'session ended');
      else socket.ping();
    }, 15_000);
    socket.on('message', (raw, isBinary) => {
      if (!auth.isAlive(sessionHash)) {
        socket.close(4001, 'session ended');
        return;
      }
      if (isBinary) {
        // raw bytes: mouse reports may not be valid UTF-8
        if (pty) pty.write(raw as Buffer);
        else if (early.length < 256) early.push(raw as Buffer);
        return;
      }
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (m.type === 'resize') {
        cols = termSize(m.cols, 80, 1000);
        rows = termSize(m.rows, 24, 500);
        pty?.resize(cols, rows);
      }
    });
    socket.on('close', () => {
      closed = true;
      clearInterval(ping);
      clearInterval(drain);
      termSockets.delete(socket);
      pty?.kill(); // detaches; the tmux session keeps running
    });
  });
});

// ---------- static web app ----------

if (fs.existsSync(WEB_DIST)) {
  await app.register(fastifyStatic, {
    root: WEB_DIST,
    index: false,
    setHeaders(reply, filePath) {
      reply.header('cache-control', filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });
  registerDesktopDownloads(app, path.join(WEB_DIST, 'downloads'));
  app.get('/', (req, reply) => reply.header('cache-control', 'no-cache').sendFile('index.html'));
}

app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api/') || req.method !== 'GET' || !fs.existsSync(WEB_DIST)) {
    return reply.code(404).send({ error: 'not found' });
  }
  reply.header('cache-control', 'no-cache');
  return reply.sendFile('index.html');
});

// =====================================================================

if (!auth.configured) console.warn('⚠ auth is not configured — run `claude-web setup`');
if (!config.publicOrigins.length) console.warn('⚠ publicOrigins is empty — only http://127.0.0.1 will work');

telegram.start();
// картинки из сообщений Codex, оставшиеся после падения сервера посреди хода
fs.rmSync(path.join(CODEX_HOME_DIR, 'tmp'), { recursive: true, force: true });
codexCatalog.start();
chatbot.start();
void team.start();
scheduler.start();
serverUpdater.start();
codexAutoUpdater.start();
fs.rmSync(CONTROL_SOCKET, { force: true }); // left by the previous run
await control.listen({ path: CONTROL_SOCKET });
fs.chmodSync(CONTROL_SOCKET, 0o600);
await app.listen({ host: config.host, port: config.port });
console.log(`claude-web listening on http://${config.host}:${config.port}`);

function shutdown() {
  codexAutoUpdater.stop();
  serverUpdater.stop();
  computers.stop();
  stopCodexInstall();
  stopGeminiInstall();
  stopGeminiLogin();
  stopGitHubLogin();
  const browsersClosed = [team.close(), loginBrowser.stop(), workBrowser.stop(), agentBrowser.stop()];
  codexTitles.stop();
  claudeTitles.stop();
  geminiTitles.stop();
  saveAllRunnerQueues();
  runners.closeAll();
  codexCatalog.stop();
  codexAccount.stop();
  codexHost.stop();
  macAccount.stop();
  macHost.stop();
  transcriber.stop();
  state.saveNow();
  saveHistory();
  void control.close();
  void Promise.allSettled([...browsersClosed, app.close()]).then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, shutdown);

// `claude-web restart`: exit (systemd starts us again) only once no session is mid-answer.
// Killing a turn leaves the user's message unanswered, and Claude Code later fills the gap
// with a synthetic "No response requested." reply.
let restartRequested = false;
process.on('SIGUSR2', () => {
  if (restartRequested) return;
  restartRequested = true;
  console.log('restart requested: waiting for running sessions to finish');
  let idleFor = 0;
  setInterval(() => {
    const busy = team.busy || scheduler.hasPendingLaunch || runners.all().some((r) => r.busy || r.state.pending.length > 0);
    // A few quiet seconds in a row: a queued message starts its turn right after the last one ends.
    idleFor = busy ? 0 : idleFor + 1;
    if (idleFor >= 3) shutdown();
  }, 1000);
});
