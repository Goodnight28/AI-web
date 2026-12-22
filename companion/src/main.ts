import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  spawn,
  execFile,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { promisify } from 'node:util';
import {
  ComputerPeer,
  PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  type ComputerManifest,
  type Operation,
} from '../../server/src/computer/protocol.ts';
import { LocalComputer } from '../../server/src/computer/local.ts';
import { LocalMcps, discoverMcps } from '../../server/src/computer/mcp.ts';
import {
  groupMcps,
  groupAliases,
} from '../../server/src/computer/mcp-config.ts';
import {
  readAppearance,
  type Settings,
  type Section,
  type Snapshot,
} from './types.ts';
import { createDesktop } from './desktop.ts';
import { DESKTOP_MCP_ID, withDesktop } from './desktop-config.ts';
import { ChatView } from './chat-view.ts';
import { host, notify, serve, startPipe } from './host-rpc.ts';
import { runtime } from './runtime.ts';
import { AccountSettings } from './account-settings.ts';
import { AppUpdater } from './updater.ts';
import { prepareIdentityFile, VpsSetup, vpsOperations } from './vps-setup.ts';
import {
  DEFAULT_SITE,
  siteUrl,
  deepLink,
  browserLoginLink,
  settingsLink,
} from './site-policy.ts';
import type { Workspace } from './types.ts';

startPipe(shutdown);
const isolatedProfile = process.env.AI_WEB_ISOLATED === '1';
const exec = promisify(execFile);
let config: Settings;
let manifest: ComputerManifest;
let connection: ChildProcessWithoutNullStreams | undefined;
let peer: ComputerPeer | undefined;
let local: LocalComputer;
let mcps: LocalMcps;
let desktop: ReturnType<typeof createDesktop>;
let chat: ChatView | undefined;
let accounts: AccountSettings | undefined;
let preferencesPage: 'app' | 'accounts' = 'app';
let updater: AppUpdater;
let workspace: Workspace = 'chat';
const updateToken = process.env.AI_WEB_UPDATE_TOKEN;
let updateTimer: ReturnType<typeof setInterval> | undefined;
let environment = process.env;
let state = 'Отключён';
let error = '';
let wanted = false;
let retry: ReturnType<typeof setTimeout> | undefined;
let retryDelay = 1000;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let refresh: Promise<void> = Promise.resolve();
let rendererReady = false;
let saving: Promise<void> = Promise.resolve();
const directory = () => runtime.directory;
const settingsFile = () => path.join(directory(), 'settings.json');
const sshEnvironment = () => ({
  ...environment,
  SSH_ASKPASS: path.join(directory(), 'ssh-askpass'),
  SSH_ASKPASS_REQUIRE: 'force',
  DISPLAY: environment.DISPLAY || ':0',
});
const vps = new VpsSetup(directory(), vpsOperations(sshEnvironment), publish);
let systemDark = false;
const resolvedTheme = () =>
  config.appearance.theme === 'dark' ||
  (config.appearance.theme === 'system' && systemDark)
    ? ('dark' as const)
    : ('light' as const);
const snapshot = (): Snapshot => ({
  settings: config,
  manifest,
  state,
  error,
  resolvedTheme: resolvedTheme(),
  connectionWanted: wanted,
  version: runtime.version,
  desktop: desktop?.permissions() ?? {
    screen: 'not-determined',
    accessibility: false,
    postEvents: false,
  },
  workspace,
  chat: chat
    ? { ...chat.status, browserLogin: chat.login?.state }
    : { state: 'setup', url: config?.webUrl ?? '', error: '' },
  update: updater?.state ?? { state: 'idle' },
  preferencesPage,
  accounts: accounts?.status ?? { state: 'setup', url: '', error: '' },
  vps: vps.state,
});
const desktopEnabled = () =>
  Boolean(
    config?.mcps.some((item) => item.id === DESKTOP_MCP_ID && item.enabled),
  );
function publish() {
  if (config && manifest) notify('state', snapshot());
}
function showError(value: unknown) {
  error = value instanceof Error ? value.message : String(value);
  publish();
}
function applyAppearance() {
  void host('appearance', {
    theme: config.appearance.theme,
    resolvedTheme: resolvedTheme(),
    minimizeToMenu: config.appearance.minimizeToMenu,
  }).catch(showError);
}
function showWindow(section?: Section) {
  if (section === 'preferences') preferencesPage = 'app';
  workspace = section
    ? section === 'preferences'
      ? 'preferences'
      : 'mac'
    : 'chat';
  if (section) notify('navigate', section);
  void host('show', {}).catch(showError);
  chat?.show(workspace === 'chat');
  accounts?.show(workspace === 'preferences' && preferencesPage === 'accounts');
  publish();
}
function showSettings(value: unknown) {
  if (value !== 'app' && value !== 'accounts') throw new Error('Неизвестный раздел настроек');
  preferencesPage = value;
  workspace = 'preferences';
  notify('navigate', 'preferences');
  if (value === 'accounts') accounts?.open(config.webUrl);
  chat?.show(false);
  accounts?.show(value === 'accounts');
  void host('show', {}).catch(showError);
  publish();
}
async function saveSettings() {
  const data = JSON.stringify(config, null, 2);
  saving = saving
    .catch(() => {})
    .then(async () => {
      const temporary = settingsFile() + '.tmp';
      await fs.writeFile(temporary, data, { mode: 0o600 });
      await fs.rename(temporary, settingsFile());
    });
  await saving;
}
async function setDesktopControl(patch: {
  enabled?: boolean;
  input?: boolean;
}) {
  if (
    !patch ||
    typeof patch !== 'object' ||
    Object.keys(patch).some((key) => !['enabled', 'input'].includes(key)) ||
    Object.values(patch).some((value) => typeof value !== 'boolean')
  )
    throw new Error('Некорректные настройки управления Mac');
  const wasEnabled = desktopEnabled();
  const enabled = patch.enabled ?? wasEnabled;
  config.mcps = withDesktop(config.mcps, enabled);
  config.desktopControl = {
    input: enabled && (patch.input ?? config.desktopControl.input),
  };
  desktop.controller.invalidate();
  // Local stop takes effect before any disk, SSH or MCP work.
  if (!enabled)
    manifest.mcps = manifest.mcps.filter((item) => item.id !== DESKTOP_MCP_ID);
  publish();
  await saveSettings();
  if (!enabled) await mcps.closeServer(DESKTOP_MCP_ID);
  if (wasEnabled !== enabled) await refreshManifest();
  publish();
  return snapshot();
}
async function refreshManifest() {
  const task = refresh
    .catch(() => {})
    .then(async () => {
      const settings = config;
      const root = settings.roots[0];
      const diagnostic = {
        id: 'diagnostics',
        computerId: config.id,
        rootId: root?.id ?? '',
        cwd: root?.path ?? os.homedir(),
        mcpIds: [],
      };
      const items = [];
      for (const group of groupMcps(settings.mcps)) {
        const item = group.config;
        const status = item.enabled
          ? await mcps.check(item, diagnostic)
          : {
              id: item.id,
              name: item.name,
              source: item.source,
              enabled: false,
              tools: [],
            };
        items.push({
          ...status,
          source: group.sources.join(' · '),
          aliases: groupAliases(group),
        });
      }
      if (config !== settings) return;
      manifest = {
        id: settings.id,
        name: settings.name,
        platform: 'macos',
        rootlessMcp: true,
        hybridWorkspace: true,
        roots: settings.roots,
        commands: settings.commands,
        mcps: items,
      };
      if (peer)
        await peer.request(
          'register',
          { protocolVersion: PROTOCOL_VERSION, manifest },
          10000,
        );
      publish();
    });
  refresh = task;
  return task;
}
function remoteCommand() {
  if (config.cliPath.startsWith('~/'))
    return (
      'exec "$HOME"/' +
      quote(config.cliPath.slice(2)) +
      ' computer connect --stdio'
    );
  if (!path.posix.isAbsolute(config.cliPath))
    throw new Error('Укажите абсолютный путь к claude-web на VPS');
  return 'exec ' + quote(config.cliPath) + ' computer connect --stdio';
}
const quote = (text: string) => "'" + text.replace(/'/g, "'\\''") + "'";

async function connect() {
  if (connection) return;
  if (!config.host || config.host.startsWith('-') || /\s/.test(config.host))
    throw new Error('Выберите SSH-профиль VPS');
  if (config.sshUser && !/^[a-zA-Z0-9_.-]+$/.test(config.sshUser))
    throw new Error('Укажите пользователя SSH на VPS');
  wanted = true;
  clearTimeout(retry);
  error = '';
  state = 'Подключаемся…';
  publish();
  const command = remoteCommand();
  const child = spawn(
    '/usr/bin/ssh',
    [
      '-T',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=15',
      '-o',
      'StrictHostKeyChecking=ask',
      ...(config.sshUser ? ['-l', config.sshUser] : []),
      config.host,
      command,
    ],
    {
      env: sshEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  connection = child;
  const current = new ComputerPeer(
    (message) => {
      const line = JSON.stringify(message) + '\n';
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES)
        throw new Error('Результат больше допустимого размера');
      child.stdin.write(line);
    },
    async (method, params) => {
      if (method === 'validate') {
        await local.validate(params.binding);
        return {};
      }
      if (method === 'execute') return local.execute(params as Operation);
      if (method === 'transfer') return local.transfer(params);
      if (method === 'disconnect') {
        disconnect();
        return {};
      }
      throw new Error('Неизвестный запрос сервера');
    },
  );
  peer = current;
  let buffer = '',
    stderr = '';
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
        showError('Превышен размер сообщения сервера');
        child.kill();
        return;
      }
      if (!line.trim()) continue;
      try {
        void current.receive(JSON.parse(line));
      } catch {
        showError('Служебная команда VPS вернула неверный ответ');
        child.kill();
      }
    }
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) {
      showError('Превышен размер сообщения сервера');
      child.kill();
    }
  });
  child.on('error', showError);
  child.once('close', () => {
    current.close();
    if (connection !== child) return;
    void local.closeTransfers().catch(showError);
    desktop.controller.invalidate();
    connection = undefined;
    peer = undefined;
    clearInterval(heartbeat);
    state = wanted ? 'Соединение потеряно' : 'Отключён';
    if (wanted) {
      error =
        stderr.trim() || 'SSH-соединение прервано. Повторяем подключение.';
      retry = setTimeout(() => void connect().catch(showError), retryDelay);
      retryDelay = Math.min(30000, retryDelay * 2);
    }
    publish();
  });
  try {
    await current.request(
      'register',
      { protocolVersion: PROTOCOL_VERSION, manifest },
      15000,
    );
    if (peer !== current) return;
    state = 'Подключён';
    retryDelay = 1000;
    publish();
    heartbeat = setInterval(() => {
      void current.request('ping', {}, 10000).catch(() => child.kill());
    }, 15000);
  } catch (problem) {
    showError(problem);
    child.kill();
  }
}
function disconnect() {
  desktop?.controller.invalidate();
  wanted = false;
  clearTimeout(retry);
  clearInterval(heartbeat);
  const child = connection,
    current = peer;
  connection = undefined;
  peer = undefined;
  child?.kill();
  current?.close();
  void local?.closeTransfers().catch(showError);
  state = 'Отключён';
  publish();
}

async function main() {
  await fs.mkdir(directory(), { recursive: true, mode: 0o700 });
  let saved: Partial<Settings> = {};
  try {
    saved = JSON.parse(await fs.readFile(settingsFile(), 'utf8'));
  } catch {}
  config = {
    id: randomUUID(),
    name: os.hostname(),
    host: '',
    sshUser: 'dev',
    cliPath: '~/.local/bin/claude-web',
    roots: [],
    commands: false,
    login: false,
    webUrl: Object.keys(saved).length ? DEFAULT_SITE : '',
    autoCheckUpdates: true,
    ...saved,
    mcps: withDesktop(saved.mcps ?? []),
    appearance: readAppearance(saved.appearance),
    desktopControl: { input: saved.desktopControl?.input === true },
  };
  try {
    config.webUrl = siteUrl(config.webUrl);
  } catch {
    config.webUrl = '';
  }
  updater = new AppUpdater(
    () => DEFAULT_SITE,
    directory(),
    publish,
    () => vps.busy || (local?.busy() ?? false),
    () => {
      void host('quit', {});
    },
  );
  desktop = createDesktop(() => ({
    enabled: desktopEnabled(),
    input: config.desktopControl.input,
  }));
  manifest = {
    id: config.id,
    name: config.name,
    platform: 'macos',
    rootlessMcp: true,
    hybridWorkspace: true,
    roots: config.roots,
    commands: config.commands,
    mcps: [],
  };
  await vps.restore();
  applyAppearance();
  await saveSettings();
  await fs.writeFile(path.join(directory(), 'desktop-shell'), '1', {
    mode: 0o600,
  });
  try {
    const { stdout } = await exec(
      process.env.SHELL || '/bin/zsh',
      ['-lc', 'env -0'],
      { timeout: 10000, maxBuffer: 1024 * 1024 },
    );
    for (const line of stdout.split('\0')) {
      const index = line.indexOf('=');
      if (index > 0) environment[line.slice(0, index)] = line.slice(index + 1);
    }
  } catch {}
  const askpass =
    '#!/bin/sh\ncase "$1" in\n*"Are you sure"*) exec /usr/bin/osascript -e \'on run argv\' -e \'display dialog (item 1 of argv) with title "AI-web · SSH" buttons {"Отмена", "Доверять"} default button "Отмена"\' -e \'if button returned of result is "Доверять" then return "yes"\' -e \'return "no"\' -e \'end run\' "$1" ;;\n*) exec /usr/bin/osascript -e \'on run argv\' -e \'display dialog (item 1 of argv) with title "AI-web · SSH" default answer "" with hidden answer\' -e \'return text returned of result\' -e \'end run\' "$1" ;;\nesac\n';
  await fs.writeFile(path.join(directory(), 'ssh-askpass'), askpass, {
    mode: 0o700,
  });
  mcps = new LocalMcps(
    () => config.mcps,
    () => environment,
    async (bindingId, request) =>
      peer
        ? peer.request('elicit', { bindingId, request })
        : { action: 'decline', content: null },
    { [DESKTOP_MCP_ID]: (binding) => desktop.controller.connect(binding) },
  );
  local = new LocalComputer(
    () => manifest,
    path.join(directory(), 'operations'),
    (id, name, args, binding) => mcps.call(id, name, args, binding),
    () => environment,
  );
  await local.load();
  const handlers = new Map<string, (value?: any) => any>();
  const handle = (name: string, fn: (event: undefined, value: any) => any) =>
    handlers.set(name, (value) => fn(undefined, value));
  handle('computer:state', () => snapshot());
  handle('computer:settings-page', (_event, value) => { showSettings(value); return snapshot(); });
  let selectedIdentityFile: string | null = null;
  handle('computer:vps-pick-key', async () => {
    const selected = await host<string | null>('pick-ssh-key', {});
    if (!selected) return null;
    const identity = await prepareIdentityFile(selected, (file) => host<boolean>('restrict-ssh-key', file));
    if (identity) selectedIdentityFile = identity;
    return identity;
  });
  function selectedVpsKey(identityFile?: string) {
    if (identityFile !== undefined && (typeof identityFile !== 'string' || selectedIdentityFile !== identityFile))
      throw new Error('Выберите SSH-ключ на этом Mac.');
    return identityFile;
  }
  handle('computer:vps-mobile', async (_event, target) => {
    if (target?.site !== config.webUrl) throw new Error('Адрес AI-web изменился. Откройте настройки заново.');
    await vps.mobile(config.webUrl, target?.port, selectedVpsKey(target?.identityFile));
    accounts?.reset();
    return snapshot();
  });
  handle('computer:vps-install', (_event, target) => {
    void vps.install(target, selectedVpsKey(target?.identityFile));
    return snapshot();
  });
  handle('computer:vps-account', (_event, account) => {
    void vps.account(account);
    return snapshot();
  });
  handle('computer:workspace', (_event, value) => {
    if (!['chat', 'mac', 'preferences'].includes(value))
      throw new Error('Неизвестный раздел');
    showWindow(
      value === 'chat'
        ? undefined
        : value === 'preferences'
          ? 'preferences'
          : 'overview',
    );
    return snapshot();
  });
  handle('computer:site', async (_event, value) => {
    const next = siteUrl(value);
    config.webUrl = next;
    await saveSettings();
    accounts?.reset();
    await vps.opened(next);
    chat?.open(config.webUrl);
    publish();
    return snapshot();
  });
  handle('computer:chat-reload', () => {
    chat?.reload();
    return snapshot();
  });
  handle('computer:browser-login', async (_event, action) => {
    if (action === 'start') await chat?.login?.start();
    else if (action === 'open') await chat?.login?.reopen();
    else if (action === 'cancel') chat?.login?.cancel();
    else throw new Error('Неизвестное действие входа');
    return snapshot();
  });
  handle('computer:update', async (_event, action) => {
    if (action === 'check') await updater.check({ autoDownload: config.autoCheckUpdates });
    else if (action === 'download') await updater.download();
    else if (action === 'dismiss-whats-new') await updater.dismissWhatsNew();
    else if (action === 'install') {
      try {
        await updater.install();
      } catch (problem) {
        showWindow('preferences');
        throw problem;
      }
    } else throw new Error('Неизвестное действие обновления');
    return snapshot();
  });
  handle('computer:auto-updates', async (_event, enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('Некорректная настройка');
    config.autoCheckUpdates = enabled;
    await saveSettings();
    publish();
    return snapshot();
  });
  handle('computer:desktop-control', (_event, patch) =>
    setDesktopControl(patch),
  );
  handle('computer:desktop-permission', async (_event, kind) => {
    if (!['screen', 'input', 'refresh'].includes(kind))
      throw new Error('Неизвестное разрешение');
    if (kind === 'screen' && !desktop.requestScreen())
      await host(
        'external',
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      );
    if (kind === 'input' && !desktop.requestInput())
      await host(
        'external',
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      );
    publish();
    return snapshot();
  });
  handle('computer:ready', () => {
    rendererReady = true;
    publish();
  });
  handle('computer:preferences', async (_event, patch) => {
    if (
      !patch ||
      typeof patch !== 'object' ||
      (patch.theme !== undefined &&
        !['light', 'dark', 'system'].includes(patch.theme)) ||
      (patch.minimizeToMenu !== undefined &&
        typeof patch.minimizeToMenu !== 'boolean')
    )
      throw new Error('Некорректные настройки внешнего вида');
    config.appearance = readAppearance({ ...config.appearance, ...patch });
    applyAppearance();
    await saveSettings();
    publish();
    return snapshot();
  });
  handle('computer:profiles', async () => {
    const text = await fs
      .readFile(path.join(os.homedir(), '.ssh/config'), 'utf8')
      .catch(() => '');
    return [
      ...new Set(
        [...text.matchAll(/^\s*Host\s+(.+)$/gim)]
          .flatMap((match) => match[1].split(/\s+/))
          .filter((host) => !/[*!?]/.test(host)),
      ),
    ];
  });
  handle('computer:save', async (_event, value: Settings) => {
    if (
      !value ||
      !Array.isArray(value.roots) ||
      !Array.isArray(value.mcps) ||
      typeof value.host !== 'string' ||
      typeof value.cliPath !== 'string' ||
      typeof value.name !== 'string'
    )
      throw new Error('Некорректные настройки');
    const oldHost = config.host,
      oldPath = config.cliPath,
      oldUser = config.sshUser,
      oldLogin = config.login;
    const nextMcps = withDesktop(value.mcps, desktopEnabled());
    const resourcesChanged =
      JSON.stringify([nextMcps, value.roots]) !==
      JSON.stringify([config.mcps, config.roots]);
    if (!value.commands) local.revokeCommands();
    config = {
      ...value,
      id: config.id,
      appearance: config.appearance,
      desktopControl: config.desktopControl,
      mcps: nextMcps,
      webUrl: config.webUrl,
      autoCheckUpdates: config.autoCheckUpdates,
    };
    if (resourcesChanged) desktop.controller.invalidate();
    manifest = {
      ...manifest,
      name: config.name,
      roots: config.roots,
      commands: config.commands,
      mcps: manifest.mcps.filter((item) =>
        config.mcps.some((next) => next.id === item.id && next.enabled),
      ),
    };
    if (peer)
      await peer
        .request(
          'register',
          { protocolVersion: PROTOCOL_VERSION, manifest },
          10000,
        )
        .catch(showError);
    if (!isolatedProfile && config.login !== oldLogin)
      await host('login-item', config.login);
    await saveSettings();
    if (
      oldHost !== config.host ||
      oldPath !== config.cliPath ||
      oldUser !== config.sshUser
    )
      disconnect();
    if (resourcesChanged) {
      await mcps.close();
      await refreshManifest();
    }
    publish();
    return snapshot();
  });
  handle('computer:add-root', async () => {
    const paths = await host<string[]>('pick-roots', {});
    for (const root of paths) {
      const real = await fs.realpath(root);
      if (!config.roots.some((item) => item.path === real))
        config.roots.push({
          id: randomUUID(),
          path: real,
          name: path.basename(real),
        });
    }
    await saveSettings();
    await refreshManifest();
    return snapshot();
  });
  handle('computer:open-root', async (_event, id) => {
    const root = config.roots.find((item) => item.id === id);
    if (!root) throw new Error('Папка не найдена');
    await host('open-root', root.path);
  });
  handle('computer:discover', async () => {
    const discovered = await discoverMcps(
      config.roots.map((item) => item.path),
    );
    const existing = new Map(config.mcps.map((item) => [item.id, item]));
    for (const item of discovered)
      if (!existing.has(item.id)) config.mcps.push(item);
    await saveSettings();
    await refreshManifest();
    return snapshot();
  });
  handle('computer:mcp-reconnect', async (_event, id) => {
    const group = groupMcps(config.mcps).find(
      (item) => item.config.id === id && item.config.enabled,
    );
    if (!group) throw new Error('MCP выключен или удалён');
    // Restarts this MCP for every chat; the next call connects again.
    await mcps.closeServer(group.config.id);
    await refreshManifest();
    return snapshot();
  });
  handle('computer:connect', async () => {
    disconnect();
    await refreshManifest();
    await connect();
    return snapshot();
  });
  handle('computer:disconnect', () => {
    disconnect();
    return snapshot();
  });
  handlers.set('native:theme', (value) => {
    if (systemDark === (value === true)) return;
    systemDark = value === true;
    applyAppearance();
    publish();
  });
  handlers.set('native:invalidate', () => desktop.controller.invalidate());
  handlers.set('native:chat', (value) => chat?.native(value));
  handlers.set('native:settings-open', showSettings);
  handlers.set('native:settings', (value) => {
    if (value.login) { showWindow(); chat?.native(value); }
    else accounts?.native(value);
  });
  handlers.set('native:new-chat', () => {
    showWindow();
    chat?.open(config.webUrl, '/');
  });
  handlers.set('native:show', (section) => showWindow(section));
  handlers.set('native:link', (value) => {
    const settings = settingsLink(value);
    if (settings) { showSettings(settings); return; }
    const callback = browserLoginLink(value);
    if (callback) {
      if (chat?.login?.callback(callback)) showWindow();
      return;
    }
    const route = deepLink(value);
    if (route) {
      showWindow();
      chat?.open(config.webUrl, route);
    }
  });
  handlers.set('native:quit', shutdown);
  serve(async (method, value) => {
    const fn = handlers.get(method);
    if (!fn) throw new Error('Неизвестная команда приложения');
    return fn(value);
  });
  chat = new ChatView(publish, () => showWindow('preferences'));
  accounts = new AccountSettings(publish);
  chat.open(config.webUrl);
  await refreshManifest();
  applyAppearance();
  publish();
  if (!config.login || !config.host || updateToken) showWindow();
  if (config.host) void connect().catch(showError);
  if (!isolatedProfile) await host('login-item', config.login);
  const check = () => {
    if (config.autoCheckUpdates) void updater.check({ autoDownload: true });
  };
  setTimeout(check, 15000).unref();
  updateTimer = setInterval(check, 60 * 60 * 1000);
  updateTimer.unref();
  if (updateToken && /^[0-9a-f-]{36}$/.test(updateToken)) {
    for (let i = 0; i < 400 && !rendererReady; i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (!rendererReady)
      throw new Error('Не удалось открыть интерфейс обновлённого приложения');
    await fs.mkdir(path.join(directory(), 'updates'), {
      recursive: true,
      mode: 0o700,
    });
    await fs.writeFile(
      path.join(directory(), 'updates', 'installed-' + updateToken),
      JSON.stringify({ version: runtime.version, pid: runtime.pid }),
      { mode: 0o600 },
    );
  }
}
let stopping: Promise<void> | undefined;
function shutdown() {
  return (stopping ??= (async () => {
    vps.close();
    disconnect();
    clearInterval(updateTimer);
    chat?.dispose();
    await Promise.allSettled([
      mcps?.close(),
      local?.close(),
      desktop?.controller.idle(),
      saving,
    ]);
  })());
}
process.once('SIGTERM', () => {
  void shutdown().finally(() => process.exit(0));
});
void main().catch((problem) => {
  notify('fatal', problem instanceof Error ? problem.message : String(problem));
  process.exitCode = 1;
});
