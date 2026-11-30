import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const playwright = process.env.PLAYWRIGHT_MODULE;
if (!playwright) throw new Error('Set PLAYWRIGHT_MODULE to the installed playwright/index.mjs path');
const { _electron } = await import(pathToFileURL(playwright).href);
const project = path.resolve(import.meta.dirname, '..');
const profile = await fs.mkdtemp('/tmp/aiwc-native-');
const root = path.join(profile, 'project'); await fs.mkdir(root);
const initial = { id: randomUUID(), name: 'Тестовый Mac', host: '', sshUser: 'dev', cliPath: '~/.local/bin/claude-web', roots: [], commands: false, login: false, mcps: [], appearance: { theme: 'light', compact: false, minimizeToMenu: true } };
await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify(initial), { mode: 0o600 });
const starts = path.join(profile, 'mcp-starts');
const wrapper = path.join(profile, 'mcp-wrapper.mjs');
const fixture = path.resolve(project, '../server/src/computer/fixtures/mcp.ts');
await fs.writeFile(wrapper, `import fs from 'node:fs/promises';await fs.appendFile(${JSON.stringify(starts)},'start\\n');await import(${JSON.stringify(pathToFileURL(fixture).href)});`);
const executablePath = process.env.CONNECT_EXECUTABLE || require('electron');
const launch = () => _electron.launch({ executablePath, args: process.env.CONNECT_EXECUTABLE ? [] : [project], env: { ...process.env, AI_WEB_CONNECT_DATA_DIR: profile } });
async function waitFor(read, predicate, label) { for (let i = 0; i < 100; i++) { const value = await read(); if (predicate(value)) return value; await new Promise((resolve) => setTimeout(resolve, 70)); } throw new Error('Timed out: ' + label); }
let application;
async function closeCleanly() {
  const process = application.process();
  await application.close();
  application = undefined;
  assert.equal(process.signalCode, null, 'native app must not crash while quitting');
  assert.equal(process.exitCode, 0, 'native app must exit successfully');
}
try {
  application = await launch();
  const page = await application.firstWindow(); page.setDefaultTimeout(8000);
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('heading', { name: 'Подключите этот Mac', exact: true }).waitFor();
  const native = async () => application.evaluate(({ BrowserWindow, app, nativeTheme, Menu }) => {
    const window = BrowserWindow.getAllWindows()[0];
    return { visible: window.isVisible(), minimized: window.isMinimized(), bounds: window.getBounds(), dock: app.dock?.isVisible(), theme: nativeTheme.themeSource, menu: Menu.getApplicationMenu().items[0].label };
  });
  const originalBounds = (await native()).bounds;
  assert.equal((await native()).menu, 'AI-web Connect');
  await application.evaluate(({ app }) => { app.dock.getMenu().__smokeMarker = 'persistent'; });
  await page.screenshot({ path: '/tmp/connect-app-light.png' });
  await page.getByRole('button', { name: 'Папки', exact: true }).click();
  await application.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }); }, root);
  await page.getByRole('button', { name: 'Добавить папку', exact: true }).click();
  await waitFor(() => page.evaluate(() => window.computer.state()), (s) => s.settings.roots.length === 1, 'folder picker');
  await page.getByRole('button', { name: 'MCP', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить вручную', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Название', { exact: true }).fill('Test MCP');
  await dialog.getByLabel('Конфигурация JSON', { exact: true }).fill(JSON.stringify({ command: process.execPath, args: [wrapper] }));
  await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('switch', { name: 'Разрешить Test MCP', exact: true }).check();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await waitFor(() => page.evaluate(() => window.computer.state()), (s) => s.manifest.mcps.some((m) => m.name === 'Test MCP' && m.tools.length === 2), 'MCP tool discovery');
  assert.equal((await fs.readFile(starts, 'utf8')).trim().split('\n').length, 1);
  await page.getByRole('button', { name: 'Подключение', exact: true }).click();
  await page.getByRole('switch', { name: 'Разрешить команды', exact: true }).check();
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('radio', { name: 'Тёмная', exact: true }).check();
  await waitFor(native, (s) => s.theme === 'dark', 'native dark chrome');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await page.screenshot({ path: '/tmp/connect-app-dark-settings.png' });
  await page.getByRole('switch', { name: 'Компактный вид', exact: true }).check();
  await waitFor(native, (s) => s.bounds.width === 560, 'compact native window');
  await page.waitForFunction(() => document.documentElement.dataset.view === 'compact');
  await page.getByRole('switch', { name: 'Компактный вид', exact: true }).uncheck();
  await waitFor(native, (s) => s.bounds.width === originalBounds.width, 'restore native window size');
  assert.equal((await native()).bounds.x, originalBounds.x);
  await page.getByRole('switch', { name: 'Компактный вид', exact: true }).check();
  await page.getByRole('button', { name: 'Подключение', exact: true }).click();
  assert.equal(await page.getByRole('switch', { name: 'Разрешить команды', exact: true }).isChecked(), true, 'appearance must preserve unsaved access changes');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.screenshot({ path: '/tmp/connect-app-compact.png' });
  assert.equal((await fs.readFile(starts, 'utf8')).trim().split('\n').length, 1, 'theme/view/access saving must not restart unchanged MCPs');
  // AppKit can still be using the previous Dock menu during state persistence.
  // Exercise snapshot updates and GC before the native hide/restore sequence.
  for (let i = 0; i < 12; i++) {
    await page.evaluate((theme) => window.computer.preferences({ theme }), i % 2 ? 'dark' : 'light');
  }
  assert.equal(await application.evaluate(({ app }) => {
    process.getBuiltinModule('node:v8').setFlagsFromString('--expose-gc');
    const collect = process.getBuiltinModule('node:vm').runInNewContext('gc');
    for (let i = 0; i < 5; i++) collect();
    return app.dock.getMenu()?.__smokeMarker;
  }), 'persistent', 'snapshot updates must preserve the native Dock menu lifetime');
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  await waitFor(native, (s) => !s.visible && !s.dock, 'minimize into menu bar');
  assert.equal((await page.evaluate(() => window.computer.state())).manifest.mcps[0].tools.length, 2);
  await application.evaluate(({ app }) => app.emit('activate'));
  await waitFor(native, (s) => s.visible && !s.minimized, 'restore hidden window');
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('switch', { name: 'Сворачивать в строку меню', exact: true }).uncheck();
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  await waitFor(native, (s) => s.minimized && s.dock, 'normal Dock minimize');
  await application.evaluate(({ app }) => app.emit('activate'));
  await waitFor(native, (s) => s.visible && !s.minimized, 'restore Dock window');
  await page.getByRole('switch', { name: 'Сворачивать в строку меню', exact: true }).check();
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await waitFor(native, (s) => !s.visible && !s.dock, 'close keeps app in menu bar');
  await application.evaluate(({ app }) => app.emit('activate'));
  await waitFor(native, (s) => s.visible, 'restore after close');
  const image = await application.evaluate(({ nativeImage, app }) => {
    const icon = nativeImage.createFromPath(app.getAppPath() + '/dist/assets/trayTemplate.png');
    return { empty: icon.isEmpty(), size: icon.getSize(), scales: icon.getScaleFactors() };
  });
  assert.equal(image.empty, false); assert.deepEqual(image.size, { width: 18, height: 18 }); assert.ok(image.scales.includes(2));
  assert.deepEqual(errors, []);
  await closeCleanly();
  const saved = JSON.parse(await fs.readFile(path.join(profile, 'settings.json'), 'utf8'));
  assert.equal(saved.appearance.theme, 'dark'); assert.equal(saved.appearance.compact, true); assert.equal(saved.commands, true); assert.equal(saved.id, initial.id);
  application = await launch();
  const relaunched = await application.firstWindow(); relaunched.setDefaultTimeout(8000);
  await relaunched.getByRole('heading', { name: 'Доступ приостановлен', exact: true }).waitFor().catch(async () => { await relaunched.getByRole('heading', { name: 'Подключите этот Mac', exact: true }).waitFor(); });
  assert.equal(await relaunched.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await relaunched.locator('html').getAttribute('data-view'), 'compact');
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize()[0]), 560);
  await closeCleanly();
  console.log('Passed: live folders/MCP, dirty edits, light/dark native chrome, compact sizing, menu-bar/Dock minimize, close/restore, persistent native menus under GC, clean native exits, persistence and Retina tray assets.');
} finally { await application?.close(); await fs.rm(profile, { recursive: true, force: true }); }
