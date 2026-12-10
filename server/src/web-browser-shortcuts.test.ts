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
  await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <canvas tabindex="0"></canvas><button>Outside remote screen</button>
    <script type="module">
      import Keyboard from '/node_modules/@novnc/novnc/core/input/keyboard.js';
      import { bindBrowserCommandKey, bindBrowserPaste, bindLoginKeyboard } from '/src/lib/browserKeyboard.ts';
      const screen = document.querySelector('canvas');
      window.events = [];
      const keyboard = new Keyboard(screen);
      keyboard.onkeyevent = (keysym, code, down) => events.push([keysym, code, down]);
      keyboard.grab();
      window.install = () => window.cleanup = bindBrowserCommandKey(screen,
        down => events.push([0xffe3, 'ControlLeft', down]));
      window.installLogin = mac => {
        const unbind = bindLoginKeyboard(screen, mac, key => events.push(key), () => events.push('invalid'));
        if (mac) window.install();
        window.removeLogin = () => { unbind(); if (mac) window.cleanup(); };
      };
      window.installPaste = mac => {
        window.writes = [];
        window.testText = 'Две строки\\n\\t🙂';
        // Supply a controlled payload without reading or changing the machine clipboard.
        document.addEventListener('paste', e => {
          Object.defineProperty(e, 'clipboardData', { value: {
            types: window.formats ?? ['text/plain'], getData: () => window.testText,
          } });
          window.nativePaste = e.isTrusted;
        }, true);
        bindBrowserPaste(screen, mac, text => {
          writes.push(text);
          return new Promise((resolve, reject) => { window.done = resolve; window.fail = reject; });
        }, () => events.push('paste'), () => events.push('error'));
        if (mac) window.install();
      };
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
  const mac = process.platform === 'darwin';
  const modifier = mac ? 'Meta' : 'Control';
  const controlDown = [0xffe3, 'ControlLeft', true], controlUp = [0xffe3, 'ControlLeft', false];
  await page.evaluate(() => (window as any).installLogin(true));
  const paste = (text: string) => page.evaluate((value: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    document.querySelector('canvas')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
  await page.keyboard.down('Meta');
  await page.evaluate(() => {
    for (const [key, code] of [['ф', 'KeyA'], ['я', 'KeyZ']]) {
      document.querySelector('canvas')!.dispatchEvent(new KeyboardEvent('keydown', { key, code, metaKey: true, bubbles: true }));
    }
  });
  assert.deepEqual(await events(), [controlDown, 97, 122]);
  await paste('Я@🙂');
  assert.deepEqual(await events(), []);
  await page.keyboard.up('Meta');
  await page.waitForFunction(() => (window as any).events.length === 4);
  assert.deepEqual(await events(), [controlUp, 0x0100042f, 64, 0x0101f642]);
  for (const unsafe of ['a\nb', 'a\tb', 'x'.repeat(4097)]) {
    await paste(unsafe);
    assert.deepEqual(await events(), ['invalid']);
  }
  await page.keyboard.down('Meta');
  await paste('never send');
  await page.locator('button').focus();
  await page.keyboard.up('Meta');
  assert.deepEqual(await events(), [controlDown, controlUp]);
  await page.evaluate(() => (window as any).removeLogin());
  await page.locator('canvas').focus();
  await page.evaluate((mac: boolean) => (window as any).installPaste(mac), mac);
  await page.keyboard.down(modifier);
  await page.keyboard.press('v');
  await page.waitForFunction(() => (window as any).writes.length === 1);
  assert.deepEqual(await page.evaluate(() => [(window as any).nativePaste, (window as any).writes]), [true, ['Две строки\n\t🙂']]);
  await page.evaluate(() => (window as any).done());
  assert.deepEqual(await events(), [controlDown]); // No remote V before the physical modifier releases.
  await page.keyboard.up(modifier);
  await page.waitForFunction(() => (window as any).events.includes('paste'));
  assert.deepEqual(await events(), [controlUp, 'paste']);
  await page.keyboard.press('a');
  assert.deepEqual(await events(), [[0x61, 'KeyA', true], [0x61, 'KeyA', false]]);

  await page.keyboard.press(modifier + '+v');
  await page.waitForFunction(() => (window as any).writes.length === 2);
  await page.locator('button').focus();
  await page.evaluate(() => (window as any).done());
  assert.deepEqual(await events(), [controlDown, controlUp]); // No delayed paste into a different field.
  await page.locator('canvas').focus();
  await page.keyboard.press(modifier + '+v');
  await page.waitForFunction(() => (window as any).writes.length === 3);
  await page.evaluate(() => (window as any).fail(new Error()));
  assert.deepEqual(await events(), [controlDown, controlUp, 'error']);
  await page.evaluate(() => { (window as any).testText = ''; (window as any).formats = ['image/png']; });
  await page.keyboard.press(modifier + '+v');
  await page.keyboard.press('b');
  assert.deepEqual(await events(), [controlDown, controlUp, [0x62, 'KeyB', true], [0x62, 'KeyB', false]]);
  await page.evaluate(() => { (window as any).formats = []; });
  await page.keyboard.press(modifier + '+v');
  await page.waitForFunction(() => (window as any).events.includes('paste'));
  assert.deepEqual(await events(), [controlDown, controlUp, 'paste']);
  assert.equal(await page.evaluate(() => (window as any).writes.length), 3);
});
