import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('Mac Command shortcuts reach Linux Chromium as Control and release on focus loss', {
  skip: !playwright || !executablePath,
}, async (t) => {
  const web = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const vite = await createServer({ root: web, server: { host: '127.0.0.1', port: 0 } });
  await vite.listen();
  t.after(() => vite.close());
  const address = vite.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }));
  await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
    <canvas tabindex="0"></canvas><button>Outside remote screen</button>
    <script type="module">
      import Keyboard from '/node_modules/@novnc/novnc/core/input/keyboard.js';
      import { bindBrowserCommandKey } from '/src/lib/browserKeyboard.ts';
      const screen = document.querySelector('canvas');
      window.events = [];
      const keyboard = new Keyboard(screen);
      keyboard.onkeyevent = (keysym, code, down) => events.push([keysym, code, down]);
      keyboard.grab();
      window.install = () => window.cleanup = bindBrowserCommandKey(screen,
        down => events.push([0xffe3, 'ControlLeft', down]));
    </script>` }));
  await page.goto(origin);
  await page.waitForFunction(() => typeof (window as any).install === 'function');
  const events = () => page.evaluate(() => (window as any).events.splice(0));
  await page.locator('canvas').focus();
  await page.keyboard.press('Meta+c');
  assert.deepEqual(await events(), [
    [0xffe9, 'MetaLeft', true], [0x63, 'KeyC', true], [0x63, 'KeyC', false], [0xffe9, 'MetaLeft', false],
  ]);
  await page.evaluate(() => (window as any).install());
  for (const key of ['c', 'l', 'a', 'x', 'z']) {
    await page.keyboard.press(`Meta+${key}`);
    assert.deepEqual(await events(), [
      [0xffe3, 'ControlLeft', true], [key.charCodeAt(0), `Key${key.toUpperCase()}`, true],
      [key.charCodeAt(0), `Key${key.toUpperCase()}`, false], [0xffe3, 'ControlLeft', false],
    ]);
  }
  await page.keyboard.down('MetaLeft');
  await page.keyboard.down('MetaRight');
  await page.keyboard.up('MetaLeft');
  assert.deepEqual(await events(), [[0xffe3, 'ControlLeft', true]]);
  await page.keyboard.up('MetaRight');
  assert.deepEqual(await events(), [[0xffe3, 'ControlLeft', false]]);
  await page.keyboard.down('Meta');
  await page.keyboard.down('Meta'); // Repeating the modifier must not send a second Control press.
  await page.locator('button').focus();
  assert.deepEqual(await events(), [[0xffe3, 'ControlLeft', true], [0xffe3, 'ControlLeft', false]]);
  await page.keyboard.up('Meta');
  await page.locator('canvas').focus();
  await page.keyboard.down('Meta');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.keyboard.up('Meta');
  assert.deepEqual(await events(), [[0xffe3, 'ControlLeft', true], [0xffe3, 'ControlLeft', false]]);
  await page.keyboard.down('Meta');
  await page.evaluate(() => (window as any).cleanup());
  assert.deepEqual(await events(), [[0xffe3, 'ControlLeft', true], [0xffe3, 'ControlLeft', false]]);
  await page.keyboard.up('Meta');
  await page.keyboard.press('Control+c');
  assert.deepEqual(await events(), [
    [0xffe3, 'ControlLeft', true], [0x63, 'KeyC', true], [0x63, 'KeyC', false], [0xffe3, 'ControlLeft', false],
  ]);
});
