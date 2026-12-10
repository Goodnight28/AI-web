import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('voice recognition belongs to its draft across composer remounts', { skip: !playwright || !executablePath }, async (t) => {
  const web = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const vite = await createServer({ root: web, server: { host: '127.0.0.1', port: 0, proxy: {} } });
  await vite.listen();
  t.after(() => vite.close());
  const address = vite.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  t.after(() => browser.close());

  for (const mobile of [false, true]) for (const draftKey of ['draft:existing', 'draft:new']) await t.test(`${draftKey} ${mobile ? 'mobile' : 'desktop'}`, async () => {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (err: Error) => errors.push(err.message));
    let finish: ((fail?: boolean) => void) | undefined;
    await page.route('**/api/bootstrap?*', (r: any) => r.fulfill({ json: { models: [{}], activity: {}, voice: true } }));
    await page.route('**/api/transcribe/warm', (r: any) => r.fulfill({ json: {} }));
    await page.route(/\/api\/transcribe(\?|$)/, async (r: any) => {
      const fail = await new Promise<boolean>((resolve) => { finish = (fail = false) => resolve(fail); });
      await r.fulfill({ status: fail ? 500 : 200, json: fail ? { error: 'Test recognition failed' } : { text: 'голосом' } });
    });
    await page.route(origin + '/', (r: any) => r.fulfill({ contentType: 'text/html', body: `
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root"></div><script type="module">
        import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {Composer} from '/src/components/Composer.tsx';import {loadBootstrap} from '/src/lib/store.ts';
        await loadBootstrap();
        function Fixture(){const [key,setKey]=React.useState(${JSON.stringify(draftKey)});
          return React.createElement(React.Fragment,null,
            React.createElement('button',{onClick:()=>setKey(${JSON.stringify(draftKey)})},'Исходный чат'),
            React.createElement('button',{onClick:()=>setKey('draft:other')},'Другой чат'),
            React.createElement(Composer,{key,draftKey:key,running:false,commands:[],onSend:async()=>true}));}
        D.createRoot(document.getElementById('root')).render(React.createElement(Fixture));
      </script>` }));
    const input = page.locator('.composer textarea');
    const mic = page.getByRole('button', { name: 'Голосовой ввод', exact: true });
    async function dictate() {
      finish = undefined;
      await mic.click();
      const stop = page.getByRole('button', { name: 'Закончить запись', exact: true });
      await stop.waitFor();
      await page.waitForTimeout(100);
      const sent = page.waitForRequest(/\/api\/transcribe(\?|$)/);
      await stop.click();
      await sent;
      await page.waitForFunction(() => Boolean(document.querySelector('.mic-btn:disabled .spinner')));
    }
    async function expectText(value: string) {
      await page.waitForFunction((v: string) => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === v, value);
    }
    try {
      await page.goto(origin);
      await input.fill('До');
      await dictate();
      await page.getByText('Другой чат', { exact: true }).click();
      assert.equal(await mic.isDisabled(), false, 'other draft has no pending dictation');
      await input.fill('Другой черновик');
      await page.getByText('Исходный чат', { exact: true }).click();
      assert.equal(await mic.isDisabled(), true, 'returning restores pending recognition');
      await input.fill('Дополнено');
      finish!();
      await expectText('Дополнено голосом');
      assert.equal(await mic.isDisabled(), false);
      assert.equal(await page.evaluate((key: string) => localStorage.getItem(key), draftKey), 'Дополнено голосом');
      await page.getByText('Другой чат', { exact: true }).click();
      assert.equal(await input.inputValue(), 'Другой черновик');
      await page.getByText('Исходный чат', { exact: true }).click();
      // Completion while absent must be saved without a mounted text input.
      await dictate();
      await page.getByText('Другой чат', { exact: true }).click();
      finish!();
      await page.waitForFunction((key: string) => localStorage.getItem(key) === 'Дополнено голосом голосом', draftKey);
      assert.equal(await input.inputValue(), 'Другой черновик');
      await page.getByText('Исходный чат', { exact: true }).click();
      await expectText('Дополнено голосом голосом');
      // An error releases the pending state and preserves typed text after remounting.
      await dictate();
      await page.getByText('Другой чат', { exact: true }).click();
      await page.getByText('Исходный чат', { exact: true }).click();
      finish!(true);
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.mic-btn')?.disabled);
      assert.equal(await input.inputValue(), 'Дополнено голосом голосом');
      await page.evaluate((key: string) => {
        localStorage.setItem(key, 'Из другой вкладки');
        window.dispatchEvent(new StorageEvent('storage', { key }));
      }, draftKey);
      await expectText('Из другой вкладки');
      assert.deepEqual(errors, []);
    } catch (err) {
      console.error({ url: page.url(), errors, body: (await page.locator('body').innerText()).slice(0, 1200) });
      throw err;
    } finally { finish?.(); await page.close(); }
  });
});
