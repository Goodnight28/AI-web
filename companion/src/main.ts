import { app, BrowserWindow, Tray, Menu, nativeImage, nativeTheme, screen, shell, dialog, ipcMain, powerMonitor, systemPreferences } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { ComputerPeer, PROTOCOL_VERSION, MAX_FRAME_BYTES, type ComputerManifest, type Operation } from '../../server/src/computer/protocol.ts';
import { LocalComputer } from '../../server/src/computer/local.ts';
import { LocalMcps, discoverMcps } from '../../server/src/computer/mcp.ts';
import { groupMcps, groupAliases } from '../../server/src/computer/mcp-config.ts';
import { readAppearance, type Settings, type Section, type Snapshot } from './types.ts';
import { createDesktop } from './desktop.ts';
import { DESKTOP_MCP_ID, withDesktop } from './desktop-config.ts';
import { ChatView } from './chat-view.ts';
import { AppUpdater } from './updater.ts';
import { DEFAULT_SITE, siteUrl, deepLink, browserLoginLink } from './site-policy.ts';
import { pathToFileURL } from 'node:url';
import type { Workspace } from './types.ts';

app.setName('AI-web');
// Enables isolated development/smoke-test profiles without touching the user's settings.
app.setPath('userData', process.env.AI_WEB_CONNECT_DATA_DIR || path.join(app.getPath('appData'), 'AI-web Connect'));
const isolatedProfile=app.getPath('userData')!==path.join(app.getPath('appData'),'AI-web Connect');

const exec = promisify(execFile);
let config: Settings;
let manifest: ComputerManifest;
let window: BrowserWindow | null = null;
let tray: Tray;
let dockMenu: Menu;
let trayMenu: Menu;
let connection: ChildProcessWithoutNullStreams | undefined;
let peer: ComputerPeer | undefined;
let local: LocalComputer;
let mcps: LocalMcps;
let desktop: ReturnType<typeof createDesktop>;
let chat: ChatView | undefined;
let updater: AppUpdater;
let workspace: Workspace = 'chat';
let queuedLink: string | undefined;
const updateToken=process.argv.find((value)=>value.startsWith('--ai-web-update-token='))?.split('=')[1];
let updateTimer: ReturnType<typeof setInterval> | undefined;
let environment = process.env;
let state = 'Отключён';
let error = '';
let wanted = false;
let retry: ReturnType<typeof setTimeout> | undefined;
let retryDelay = 1000;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let refresh: Promise<void> = Promise.resolve();
let quitting = false;
let pendingShow = false;
let pendingSection: Section | undefined;
let rendererReady = false;
let regularBounds: Electron.Rectangle | undefined;
let saving: Promise<void> = Promise.resolve();
let hiddenToMenu = false;
let lastDockShowAt = performance.now();
let dockShowing: Promise<void> | undefined;
let dockHideTimer: ReturnType<typeof setTimeout> | undefined;
const directory = () => app.getPath('userData');
const settingsFile = () => path.join(directory(), 'settings.json');
const resolvedTheme = () => nativeTheme.shouldUseDarkColors ? 'dark' as const : 'light' as const;
const snapshot = (): Snapshot => ({ settings: config, manifest, state, error, resolvedTheme: resolvedTheme(), connectionWanted: wanted, version: app.getVersion(), desktop: desktop?.permissions() ?? { screen: 'not-determined', accessibility: false, postEvents: false }, workspace, chat: chat ? {...chat.status,browserLogin:chat.login?.state} : {state:'setup',url:config?.webUrl??'',error:''}, update: updater?.state ?? {state:'idle'} });
const desktopEnabled = () => Boolean(config?.mcps.some((item) => item.id === DESKTOP_MCP_ID && item.enabled));
const asset = (file: string) => path.join(import.meta.dirname, 'assets', file);
const background = () => nativeTheme.shouldUseDarkColors ? '#242522' : '#f7f6f3';

function contextMenu() {
  return Menu.buildFromTemplate([
    { id: 'connection-state', label: 'AI-web · ' + state, enabled: false },
    { label: 'Открыть чаты', click: () => showWindow() },
    { label: 'Этот Mac', click: () => showWindow('overview') },
    { label: 'Настройки…', click: () => showWindow('preferences') },
    { type: 'separator' },
    { id: 'connection-toggle', label: wanted ? 'Приостановить подключение' : 'Подключить', enabled: Boolean(config?.host), click: () => { if (wanted) disconnect(); else void connect().catch(showError); } },
    { id: 'desktop-stop', label: 'Остановить управление Mac', enabled: desktopEnabled(), click: () => { void setDesktopControl({ enabled: false, input: false }).catch(showError); } },
    { type: 'separator' },
    { label: 'Проверить обновления…', click: () => { showWindow('preferences'); void updater.check(); } },
    { label: 'Выйти из AI-web', click: () => app.quit() },
  ]);
}

function publish() {
  window?.webContents.send('computer:state', snapshot());
  tray?.setToolTip('AI-web · ' + state);
  for (const menu of [dockMenu, trayMenu]) {
    if (!menu) continue;
    menu.getMenuItemById('connection-state')!.label = 'AI-web · ' + state;
    const toggle = menu.getMenuItemById('connection-toggle')!;
    toggle.label = wanted ? 'Приостановить подключение' : 'Подключить';
    toggle.enabled = Boolean(config?.host);
    menu.getMenuItemById('desktop-stop')!.enabled = desktopEnabled();
  }
}
function showError(value: unknown) { error = value instanceof Error ? value.message : String(value); publish(); }
function hideDock() {
  if (process.platform !== 'darwin') return;
  clearTimeout(dockHideTimer);
  // Electron intentionally ignores DockHide for one second after DockShow to
  // avoid duplicate macOS Dock tiles. Hide the window now and defer only the icon.
  const delay = Math.max(0, 1100 - (performance.now() - lastDockShowAt));
  if (delay) dockHideTimer = setTimeout(() => { if (hiddenToMenu) app.dock?.hide(); }, delay);
  else if (hiddenToMenu) app.dock?.hide();
}
function hideWindow() { hiddenToMenu = true; window?.hide(); hideDock(); }
function resizeWindow(compact: boolean) {
  if (!window) return;
  if (workspace === 'chat') { window.setMinimumSize(800,600); const bounds=window.getBounds();if(bounds.width<1000)window.setSize(1100,800);return; }
  const previous = window.getBounds();
  if (compact && !regularBounds) regularBounds = previous;
  const restoring = !compact && regularBounds;
  window.setMinimumSize(compact ? 480 : 720, compact ? 540 : 600);
  const desired = !compact && regularBounds ? regularBounds : { x: previous.x, y: previous.y, width: compact ? 560 : 900, height: compact ? 700 : 750 };
  const work = screen.getDisplayMatching(previous).workArea;
  const width = Math.min(desired.width, work.width), height = Math.min(desired.height, work.height);
  window.setBounds({ width, height, x: Math.max(work.x, Math.min(restoring ? desired.x : previous.x + Math.round((previous.width - width) / 2), work.x + work.width - width)), y: Math.max(work.y, Math.min(desired.y, work.y + work.height - height)) });
  if (!compact) regularBounds = undefined;
}
function applyAppearance(previousCompact?: boolean) {
  nativeTheme.themeSource = config.appearance.theme;
  window?.setBackgroundColor(background());
  if (previousCompact !== undefined && previousCompact !== config.appearance.compact) resizeWindow(config.appearance.compact);
}
function showWindow(section?: Section) {
  if (!config) { pendingShow = true; pendingSection = section; return; }
  workspace=section ? section==='preferences'?'preferences':'mac':'chat';
  if (section) pendingSection = section;
  hiddenToMenu = false;
  clearTimeout(dockHideTimer);
  if (process.platform === 'darwin' && app.dock && !app.dock.isVisible() && !dockShowing) {
    lastDockShowAt = performance.now();
    dockShowing = app.dock.show().finally(() => { dockShowing = undefined; if (hiddenToMenu) hideDock(); });
  }
  if (!window) {
    const compact = workspace!=='chat' && config.appearance.compact;
    rendererReady = false;
    window = new BrowserWindow({ width: workspace==='chat'?1200:compact ? 560 : 900, height: workspace==='chat'?820:compact ? 700 : 750, minWidth: compact ? 480 : 720, minHeight: compact ? 540 : 600, title: 'AI-web', show: false,
      backgroundColor: background(), titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 17 }, icon: asset('appIcon.png'),
      webPreferences: { preload: path.join(import.meta.dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true,
        additionalArguments: ['--connect-theme=' + resolvedTheme(), '--connect-compact=' + compact] } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    void window.loadFile(path.join(import.meta.dirname, 'index.html'));
    window.once('ready-to-show', () => { window?.show(); window?.focus(); });
    window.on('minimize', () => { if (!quitting && config.appearance.minimizeToMenu) hideWindow(); });
    window.on('close', (event) => { if (!quitting) { event.preventDefault(); hideWindow(); } });
    window.on('hide', () => { if (hiddenToMenu) hideDock(); });
    window.on('closed', () => { window = null; });
    window.on('focus', () => publish());
    chat = new ChatView(window,publish,()=>showWindow('preferences'));
    chat.open(config.webUrl,queuedLink);queuedLink=undefined;
  } else {
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
  }
  chat?.show(workspace==='chat');
  resizeWindow(config.appearance.compact);
  publish();
  if (rendererReady && pendingSection) { window.webContents.send('computer:navigate', pendingSection); pendingSection = undefined; }
}
async function saveSettings() {
  const data = JSON.stringify(config, null, 2);
  saving = saving.catch(() => {}).then(async () => {
    const temporary = settingsFile() + '.tmp';
    await fs.writeFile(temporary, data, { mode: 0o600 });
    await fs.rename(temporary, settingsFile());
  });
  await saving;
}
async function setDesktopControl(patch: { enabled?: boolean; input?: boolean }) {
  if (!patch || typeof patch !== 'object' || Object.keys(patch).some((key) => !['enabled', 'input'].includes(key)) || Object.values(patch).some((value) => typeof value !== 'boolean')) throw new Error('Некорректные настройки управления Mac');
  const wasEnabled = desktopEnabled();
  const enabled = patch.enabled ?? wasEnabled;
  config.mcps = withDesktop(config.mcps, enabled);
  config.desktopControl = { input: enabled && (patch.input ?? config.desktopControl.input) };
  desktop.controller.invalidate();
  // Local stop takes effect before any disk, SSH or MCP work.
  if (!enabled) manifest.mcps = manifest.mcps.filter((item) => item.id !== DESKTOP_MCP_ID);
  publish();
  await saveSettings();
  if (!enabled) await mcps.closeServer(DESKTOP_MCP_ID);
  if (wasEnabled !== enabled) await refreshManifest();
  publish(); return snapshot();
}
async function refreshManifest() {
  const task = refresh.catch(() => {}).then(async () => {
    const settings = config;
    const root = settings.roots[0];
    const diagnostic = { id: 'diagnostics', computerId: config.id, rootId: root?.id ?? '', cwd: root?.path ?? os.homedir(), mcpIds: [] };
    const items = [];
    for (const group of groupMcps(settings.mcps)) {
      const item = group.config;
      const status = item.enabled ? await mcps.check(item, diagnostic) : { id: item.id, name: item.name, source: item.source, enabled: false, tools: [] };
      items.push({ ...status, source: group.sources.join(' · '), aliases: groupAliases(group) });
    }
    if (config !== settings) return;
    manifest = { id: settings.id, name: settings.name, platform: 'macos', roots: settings.roots, commands: settings.commands, mcps: items };
    if (peer) await peer.request('register', { protocolVersion: PROTOCOL_VERSION, manifest }, 10000);
    publish();
  });
  refresh = task;
  return task;
}
function remoteCommand() {
  if (config.cliPath.startsWith('~/')) return 'exec "$HOME"/' + quote(config.cliPath.slice(2)) + ' computer connect --stdio';
  if (!path.posix.isAbsolute(config.cliPath)) throw new Error('Укажите абсолютный путь к claude-web на VPS');
  return 'exec ' + quote(config.cliPath) + ' computer connect --stdio';
}
const quote = (text: string) => "'" + text.replace(/'/g, "'\\''") + "'";

async function connect() {
  if (connection) return;
  if (!config.host || config.host.startsWith('-') || /\s/.test(config.host)) throw new Error('Выберите SSH-профиль VPS');
  if (config.sshUser && !/^[a-zA-Z0-9_.-]+$/.test(config.sshUser)) throw new Error('Укажите пользователя SSH на VPS');
  wanted = true; clearTimeout(retry); error = ''; state = 'Подключаемся…'; publish();
  const command = remoteCommand();
  const child = spawn('/usr/bin/ssh', ['-T', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=ask', ...(config.sshUser ? ['-l', config.sshUser] : []), config.host, command], {
    env: { ...environment, SSH_ASKPASS: path.join(directory(), 'ssh-askpass'), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: environment.DISPLAY || ':0' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  connection = child;
  const current = new ComputerPeer((message) => {
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error('Результат больше допустимого размера');
    child.stdin.write(line);
  }, async (method, params) => {
    if (method === 'validate') { await local.project(params.binding); return {}; }
    if (method === 'execute') return local.execute(params as Operation);
    if (method === 'disconnect') { disconnect(); return {}; }
    throw new Error('Неизвестный запрос сервера');
  });
  peer = current;
  let buffer = '', stderr = '';
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) { showError('Превышен размер сообщения сервера'); child.kill(); return; }
      if (!line.trim()) continue;
      try { void current.receive(JSON.parse(line)); }
      catch { showError('Служебная команда VPS вернула неверный ответ'); child.kill(); }
    }
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) { showError('Превышен размер сообщения сервера'); child.kill(); }
  });
  child.on('error', showError);
  child.once('close', () => {
    current.close();
    if (connection !== child) return;
    desktop.controller.invalidate();
    connection = undefined; peer = undefined; clearInterval(heartbeat);
    state = wanted ? 'Соединение потеряно' : 'Отключён';
    if (wanted) {
      error = stderr.trim() || 'SSH-соединение прервано. Повторяем подключение.';
      retry = setTimeout(() => void connect().catch(showError), retryDelay);
      retryDelay = Math.min(30000, retryDelay * 2);
    }
    publish();
  });
  try {
    await current.request('register', { protocolVersion: PROTOCOL_VERSION, manifest }, 15000);
    if (peer !== current) return;
    state = 'Подключён'; retryDelay = 1000; publish();
    heartbeat = setInterval(() => { void current.request('ping', {}, 10000).catch(() => child.kill()); }, 15000);
  } catch (problem) { showError(problem); child.kill(); }
}
function disconnect() {
  desktop?.controller.invalidate();
  wanted = false; clearTimeout(retry); clearInterval(heartbeat);
  const child = connection, current = peer;
  connection = undefined; peer = undefined;
  child?.kill(); current?.close(); state = 'Отключён'; publish();
}

async function main() {
  await fs.mkdir(directory(), { recursive: true, mode: 0o700 });
  let saved: Partial<Settings> = {};
  try { saved = JSON.parse(await fs.readFile(settingsFile(), 'utf8')); } catch {}
  config = { id: randomUUID(), name: os.hostname(), host: '', sshUser: 'dev', cliPath: '~/.local/bin/claude-web', roots: [], commands: false, login: false, webUrl:DEFAULT_SITE,autoCheckUpdates:true, ...saved, mcps: withDesktop(saved.mcps ?? []), appearance: readAppearance(saved.appearance), desktopControl: { input: saved.desktopControl?.input === true } };
  try { config.webUrl=siteUrl(config.webUrl); } catch { config.webUrl=''; }
  updater=new AppUpdater(()=>DEFAULT_SITE,directory(),publish,()=>local?.busy()??false,()=>app.quit());
  desktop = createDesktop(() => ({ enabled: desktopEnabled(), input: config.desktopControl.input }));
  manifest = { id: config.id, name: config.name, platform: 'macos', roots: config.roots, commands: config.commands, mcps: [] };
  applyAppearance();
  nativeTheme.on('updated', () => { window?.setBackgroundColor(background()); publish(); });
  if (process.platform === 'darwin') app.dock?.setIcon(nativeImage.createFromPath(asset('appIcon.png')));
  app.setAboutPanelOptions({ applicationName: 'AI-web', applicationVersion: app.getVersion(), iconPath: asset('appIcon.png') });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'AI-web', submenu: [{ role: 'about' }, { label:'Чаты',accelerator:'CmdOrCtrl+1',click:()=>showWindow() },{label:'Этот Mac',accelerator:'CmdOrCtrl+2',click:()=>showWindow('overview')}, { type: 'separator' }, { label: 'Настройки…', accelerator: 'CmdOrCtrl+,', click: () => showWindow('preferences') },{label:'Проверить обновления…',click:()=>{showWindow('preferences');void updater.check();}}, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' }, { role: 'windowMenu' },
  ]));
  await saveSettings();
  await fs.writeFile(path.join(directory(),'desktop-shell'),'1',{mode:0o600});
  try {
    const { stdout } = await exec(process.env.SHELL || '/bin/zsh', ['-lc', 'env -0'], { timeout: 10000, maxBuffer: 1024 * 1024 });
    for (const line of stdout.split('\0')) { const index = line.indexOf('='); if (index > 0) environment[line.slice(0, index)] = line.slice(index + 1); }
  } catch {}
  const askpass = '#!/bin/sh\ncase "$1" in\n*"Are you sure"*) exec /usr/bin/osascript -e \'on run argv\' -e \'display dialog (item 1 of argv) with title "AI-web · SSH" buttons {"Отмена", "Доверять"} default button "Отмена"\' -e \'if button returned of result is "Доверять" then return "yes"\' -e \'return "no"\' -e \'end run\' "$1" ;;\n*) exec /usr/bin/osascript -e \'on run argv\' -e \'display dialog (item 1 of argv) with title "AI-web · SSH" default answer "" with hidden answer\' -e \'return text returned of result\' -e \'end run\' "$1" ;;\nesac\n';
  await fs.writeFile(path.join(directory(), 'ssh-askpass'), askpass, { mode: 0o700 });
  mcps = new LocalMcps(() => config.mcps, () => environment, async (bindingId, request) => peer ? peer.request('elicit', { bindingId, request }) : { action: 'decline', content: null }, { [DESKTOP_MCP_ID]: (binding) => desktop.controller.connect(binding) });
  local = new LocalComputer(() => manifest, path.join(directory(), 'operations'), (id, name, args, binding) => mcps.call(id, name, args, binding), () => environment);
  await local.load();
  // Template icon adapts to the macOS menu bar appearance.
  const icon = nativeImage.createFromPath(asset('trayTemplate.png'));
  if (icon.isEmpty()) throw new Error('Не удалось загрузить значок Connect');
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  // AppKit can query the Dock menu while saving persistent window state. Keep
  // both native menus alive and update their items instead of replacing them.
  dockMenu = contextMenu();
  trayMenu = contextMenu();
  if (process.platform === 'darwin') app.dock?.setMenu(dockMenu);
  tray.on('click', () => showWindow());
  tray.on('right-click', () => tray.popUpContextMenu(trayMenu));
  const trusted=(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent)=>Boolean(window && event.sender===window.webContents && event.senderFrame===window.webContents.mainFrame && event.senderFrame.url===pathToFileURL(path.join(import.meta.dirname,'index.html')).href);
  const handle=(channel:string,listener:(event:Electron.IpcMainInvokeEvent,...args:any[])=>any)=>ipcMain.handle(channel,(event,...args)=>{if(!trusted(event))throw new Error('Доступ к локальным настройкам запрещён');return listener(event,...args);});
  handle('computer:state', () => snapshot());
  handle('computer:workspace',(_event,value)=>{if(!['chat','mac','preferences'].includes(value))throw new Error('Неизвестный раздел');showWindow(value==='chat'?undefined:value==='preferences'?'preferences':'overview');return snapshot();});
  handle('computer:site',async(_event,value)=>{const next=siteUrl(value);config.webUrl=next;await saveSettings();chat?.open(config.webUrl);publish();return snapshot();});
  handle('computer:chat-reload',()=>{chat?.reload();return snapshot();});
  handle('computer:browser-login',async(_event,action)=>{if(action==='start')await chat?.login?.start();else if(action==='open')await chat?.login?.reopen();else if(action==='cancel')chat?.login?.cancel();else throw new Error('Неизвестное действие входа');return snapshot();});
  handle('computer:update',async(_event,action)=>{if(action==='check')await updater.check();else if(action==='download')await updater.download();else if(action==='install'){try{await updater.install();}catch(problem){showWindow('preferences');throw problem;}}else throw new Error('Неизвестное действие обновления');return snapshot();});
  handle('computer:auto-updates',async(_event,enabled)=>{if(typeof enabled!=='boolean')throw new Error('Некорректная настройка');config.autoCheckUpdates=enabled;await saveSettings();publish();return snapshot();});
  handle('computer:desktop-control', (_event, patch) => setDesktopControl(patch));
  handle('computer:desktop-permission', async (_event, kind) => {
    if (!['screen', 'input', 'refresh'].includes(kind)) throw new Error('Неизвестное разрешение');
    if (kind === 'screen' && !desktop.requestScreen()) await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    if (kind === 'input' && !systemPreferences.isTrustedAccessibilityClient(true)) await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    publish(); return snapshot();
  });
  ipcMain.on('computer:ready', (event) => {
    if(!trusted(event))return;
    rendererReady = true;
    if (pendingSection) { window?.webContents.send('computer:navigate', pendingSection); pendingSection = undefined; }
  });
  handle('computer:preferences', async (_event, patch) => {
    if (!patch || typeof patch !== 'object' || (patch.theme !== undefined && !['light', 'dark', 'system'].includes(patch.theme)) || (patch.compact !== undefined && typeof patch.compact !== 'boolean') || (patch.minimizeToMenu !== undefined && typeof patch.minimizeToMenu !== 'boolean')) throw new Error('Некорректные настройки внешнего вида');
    const previousCompact = config.appearance.compact;
    config.appearance = readAppearance({ ...config.appearance, ...patch });
    applyAppearance(previousCompact);
    await saveSettings(); publish(); return snapshot();
  });
  handle('computer:profiles', async () => {
    const text = await fs.readFile(path.join(os.homedir(), '.ssh/config'), 'utf8').catch(() => '');
    return [...new Set([...text.matchAll(/^\s*Host\s+(.+)$/gmi)].flatMap((match) => match[1].split(/\s+/)).filter((host) => !/[*!?]/.test(host)))];
  });
  handle('computer:save', async (_event, value: Settings) => {
    if (!value || !Array.isArray(value.roots) || !Array.isArray(value.mcps) || typeof value.host !== 'string' || typeof value.cliPath !== 'string' || typeof value.name !== 'string') throw new Error('Некорректные настройки');
    const oldHost = config.host, oldPath = config.cliPath, oldUser = config.sshUser, oldLogin = config.login;
    const nextMcps = withDesktop(value.mcps, desktopEnabled());
    const resourcesChanged = JSON.stringify([nextMcps, value.roots]) !== JSON.stringify([config.mcps, config.roots]);
    if (!value.commands) local.revokeCommands();
    config = { ...value, id: config.id, appearance: config.appearance, desktopControl: config.desktopControl, mcps: nextMcps, webUrl:config.webUrl,autoCheckUpdates:config.autoCheckUpdates };
    if (resourcesChanged) desktop.controller.invalidate();
    manifest = { ...manifest, name: config.name, roots: config.roots, commands: config.commands,
      mcps: manifest.mcps.filter((item) => config.mcps.some((next) => next.id === item.id && next.enabled)) };
    if (peer) await peer.request('register', { protocolVersion: PROTOCOL_VERSION, manifest }, 10000).catch(showError);
    if (!isolatedProfile && config.login !== oldLogin) app.setLoginItemSettings({ openAtLogin: config.login });
    await saveSettings();
    if (oldHost !== config.host || oldPath !== config.cliPath || oldUser !== config.sshUser) disconnect();
    if (resourcesChanged) { await mcps.close(); await refreshManifest(); }
    publish();
    return snapshot();
  });
  handle('computer:add-root', async () => {
    const choice = window ? await dialog.showOpenDialog(window, { title: 'Папки, доступные из AI-web', properties: ['openDirectory', 'multiSelections'] }) : await dialog.showOpenDialog({ title: 'Папки, доступные из AI-web', properties: ['openDirectory', 'multiSelections'] });
    for (const root of choice.filePaths) {
      const real = await fs.realpath(root);
      if (!config.roots.some((item) => item.path === real)) config.roots.push({ id: randomUUID(), path: real, name: path.basename(real) });
    }
    await saveSettings(); await refreshManifest(); return snapshot();
  });
  handle('computer:open-root', async (_event, id) => {
    const root = config.roots.find((item) => item.id === id);
    if (!root) throw new Error('Папка не найдена');
    const error = await shell.openPath(root.path);
    if (error) throw new Error(error);
  });
  handle('computer:discover', async () => {
    const discovered = await discoverMcps(config.roots.map((item) => item.path));
    const existing = new Map(config.mcps.map((item) => [item.id, item]));
    for (const item of discovered) if (!existing.has(item.id)) config.mcps.push(item);
    await saveSettings(); await refreshManifest(); return snapshot();
  });
  handle('computer:connect', async () => { disconnect(); await refreshManifest(); await connect(); return snapshot(); });
  handle('computer:disconnect', () => { disconnect(); return snapshot(); });
  powerMonitor.on('resume', () => { if (wanted && !connection) void connect().catch(showError); });
  powerMonitor.on('suspend', () => desktop.controller.invalidate());
  powerMonitor.on('lock-screen', () => desktop.controller.invalidate());
  await refreshManifest();
  publish();
  if (pendingShow || !config.login || !config.host || updateToken) showWindow(pendingSection);
  else { hiddenToMenu = true; hideDock(); }
  if (config.host) void connect().catch(showError);
  if(!isolatedProfile){app.setLoginItemSettings({openAtLogin:config.login});if(app.isPackaged)app.setAsDefaultProtocolClient('aiweb');}
  const check=()=>{if(config.autoCheckUpdates)void updater.check();};
  setTimeout(check,15000).unref();updateTimer=setInterval(check,6*60*60*1000);updateTimer.unref();
  const token=updateToken;
  if(token&&/^[0-9a-f-]{36}$/.test(token)){for(let i=0;i<400&&!rendererReady;i++)await new Promise((resolve)=>setTimeout(resolve,50));if(!rendererReady)throw new Error('Не удалось открыть интерфейс обновлённого приложения');await fs.mkdir(path.join(directory(),'updates'),{recursive:true,mode:0o700});await fs.writeFile(path.join(directory(),'updates','installed-'+token),JSON.stringify({version:app.getVersion(),pid:process.pid}),{mode:0o600});}
}
if (!app.requestSingleInstanceLock()) { void app.whenReady().then(async()=>{const migrated=await fs.access(path.join(directory(),'desktop-shell')).then(()=>true,()=>false);if(!migrated)dialog.showMessageBoxSync({type:'info',message:'AI-web уже работает',detail:'Если сейчас запущен прежний AI-web Connect, выберите «Выйти» в его меню строки меню, затем откройте AI-web снова. Это необходимо только при первом переходе со старого Connect.',buttons:['Понятно']});app.quit();}); }
else {
  const openLink=(value:string)=>{const callback=browserLoginLink(value);if(callback){if(chat?.login?.callback(callback))showWindow();return;}const route=deepLink(value);if(route){queuedLink=route;showWindow();chat?.open(config.webUrl,route);}};
  app.on('open-url',(event,url)=>{event.preventDefault();openLink(url);});
  app.on('second-instance', (_event,args) => {const link=args.find((value)=>value.startsWith('aiweb:'));if(link)openLink(link);else showWindow();});
  app.on('activate', () => showWindow());
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault(); quitting = true; disconnect();
    clearTimeout(dockHideTimer);clearInterval(updateTimer);const flush=chat?.flush();chat?.dispose();
    void Promise.allSettled([mcps?.close(), local?.close(), desktop?.controller.idle(), saving, flush]).then(() => app.exit());
  });
  process.on('SIGTERM', () => app.quit());
  void app.whenReady().then(main).catch(showError);
}
