import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
const project = path.resolve(import.meta.dirname, '..');
const fixtureDirectory = await fs.mkdtemp('/tmp/aiwc-input-fixture-');
await fs.mkdir(path.join(fixtureDirectory, 'assets'));
await fs.copyFile(path.join(project, 'dist/assets/mac-control.node'), path.join(fixtureDirectory, 'assets/mac-control.node'));
await build({ entryPoints: [path.join(import.meta.dirname, 'desktop-native-main.ts')], outfile: path.join(fixtureDirectory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['electron'], banner: { js: "import { createRequire as __nativeRequire } from 'node:module';const require = __nativeRequire(import.meta.url);" } });
await fs.copyFile(path.join(import.meta.dirname, 'desktop-native-preload.cjs'), path.join(fixtureDirectory, 'desktop-native-preload.cjs'));
const { _electron } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const profile = await fs.mkdtemp('/tmp/aiwc-native-input-');
let application, cursor;
try {
  application = await _electron.launch({ executablePath: require('electron'), args: [path.join(fixtureDirectory, 'main.mjs')], env: { ...process.env, AI_WEB_CONNECT_DATA_DIR: profile } });
  const page = await application.firstWindow(); page.setDefaultTimeout(8000);
  await page.getByRole('heading', { name: 'Connect native test' }).waitFor();
  const status = await page.evaluate(() => window.fixture.status());
  assert.equal(status.error, undefined); assert.equal(status.screen, 'granted', 'grant Screen Recording to test Electron first'); assert.ok(status.accessibility && status.postEvents, 'grant Accessibility to test Electron first');
  cursor = await application.evaluate(({ screen }) => screen.getCursorScreenPoint());
  async function call(name, args = {}) {
    const result = await page.evaluate(({ name, args }) => window.fixture.call(name, args), { name, args });
    assert.ok(!result.isError, result.content[0]?.text); return result;
  }
  const displays = JSON.parse((await call('get_displays')).content[0].text);
  const bounds = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds());
  const display = displays.find((d) => bounds.x >= d.bounds.x && bounds.x + bounds.width <= d.bounds.x + d.bounds.width && bounds.y >= d.bounds.y && bounds.y + bounds.height <= d.bounds.y + d.bounds.height);
  assert.ok(display, 'test window must fit on one display');
  async function action(name, selector, args = {}) {
    const result = await call('take_screenshot', { displayId: display.id });
    assert.equal(result.content[1].mimeType, 'image/jpeg');
    const meta = JSON.parse(result.content[0].text);
    const box = selector ? await page.locator(selector).boundingBox() : null;
    const x = box ? (bounds.x + box.x + box.width / 2 - meta.bounds.x) * meta.image.width / meta.bounds.width : undefined;
    const y = box ? (bounds.y + box.y + box.height / 2 - meta.bounds.y) * meta.image.height / meta.bounds.height : undefined;
    return call(name, { frameId: meta.frameId, ...(box ? { x, y } : {}), ...args });
  }
  await action('mouse_click', '#button'); await page.waitForFunction(() => window.clicks === 1);
  await action('mouse_click', '#text');
  await action('type_text', null, { text: 'Проверка Mac 🙂' }); await page.waitForFunction(() => document.querySelector('#text').value === 'Проверка Mac 🙂');
  await action('press_key', null, { key: 'a', modifiers: ['command'] });
  await action('type_text', null, { text: 'Готово' }); await page.waitForFunction(() => document.querySelector('#text').value === 'Готово');
  await action('scroll', '#scroll', { deltaY: 120 }); await page.waitForFunction(() => document.querySelector('#scroll').scrollTop > 0);
  const result = await call('take_screenshot', { displayId: display.id }); const meta = JSON.parse(result.content[0].text); const box = await page.locator('#drag').boundingBox();
  const convert = (x, y) => ({ x: (bounds.x + x - meta.bounds.x) * meta.image.width / meta.bounds.width, y: (bounds.y + y - meta.bounds.y) * meta.image.height / meta.bounds.height });
  const start = convert(box.x + 30, box.y + 25), end = convert(box.x + 200, box.y + 25);
  await call('mouse_drag', { frameId: meta.frameId, ...start, endX: end.x, endY: end.y, durationMs: 180 });
  await page.waitForFunction(() => window.dragged > 0);
  console.log('Passed: actual MCP screenshot, Retina-coordinate click, Unicode typing, Command+A, scroll and drag in the owned test window.');
} finally {
  if (application && cursor) await application.evaluate((_, { cursor, project }) => { const require = process.getBuiltinModule('node:module').createRequire(project + '/package.json'); require(project + '/dist/assets/mac-control.node').mouse('move', cursor.x, cursor.y, 0, 1, 0); }, { cursor, project }).catch(() => {});
  await application?.close(); await fs.rm(profile, { recursive: true, force: true });
  await fs.rm(fixtureDirectory, { recursive: true, force: true });
}
