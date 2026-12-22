import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Use a fresh browser context with intercepted APIs. No real chats or files.
const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('attach a Mac to an open VPS chat, copy files and revoke access', { skip: !playwright || !executablePath }, async (t) => {
  const web = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const vite = await createServer({ root: web, server: { host: '127.0.0.1', port: 0 } });
  await vite.listen();
  t.after(() => vite.close());
  const address = vite.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());

  for (const mobile of [false, true]) await t.test(mobile ? 'mobile' : 'desktop', async () => {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    const id = '11111111-1111-4111-8111-111111111110';
    const cwd = '/srv/project';
    const computers = [{ id: 'my-mac', online: true, name: 'MacBook', commands: true, hybridWorkspace: true,
      roots: [{ id: 'local', name: 'Local', path: '/Users/test/local' }],
      mcps: [{ id: 'optional', name: 'Optional', enabled: true, tools: [] }] }];
    const runner = { sessionId: id, cwd, status: 'idle', settings: { engine: 'codex' }, inflight: [], queued: [], pending: [], stream: null };
    const transfers: any[] = [];
    const saves: any[] = [];
    await page.routeWebSocket('**/api/ws', () => {});
    await page.route('**/api/**', (route: any) => {
      const req = route.request();
      const p = new URL(req.url()).pathname;
      if (p === '/api/bootstrap') return route.fulfill({ json: {
        computers, home: '/tmp', models: [{ value: 'haiku', displayName: 'Haiku' }], defaults: { modelSettings: {} },
        lastUsed: { cwd, engine: 'codex' }, activity: {}, projects: [],
        codex: { configured: true, loggedIn: true, models: [{ value: 'gpt-test', displayName: 'Codex', isDefault: true }], modes: ['default'] },
      } });
      if (p === '/api/sessions') return route.fulfill({ json: { sessions: [{ id, engine: 'codex', cwd, title: 'VPS chat', tokens: {} }], activity: {} } });
      if (p === '/api/computers') return route.fulfill({ json: { computers } });
      if (p.endsWith('/messages')) return route.fulfill({ json: { items: [], start: 0, total: 0, epoch: 0, toolResults: {} } });
      if (p.endsWith('/subagents')) return route.fulfill({ json: { agents: [] } });
      if (p === '/api/commands') return route.fulfill({ json: { commands: [] } });
      if (p === '/api/sessions/' + id + '/computer' && req.method() === 'POST') {
        const body = req.postDataJSON();
        saves.push(body);
        return route.fulfill({ json: { computer: { ...body, ...body.targets[0], id: 'link', name: 'MacBook', revision: saves.length } } });
      }
      if (p === '/api/sessions/' + id + '/computer/transfer') {
        transfers.push(req.postDataJSON());
        return route.fulfill({ json: { bytes: 42, sha256: 'a'.repeat(64) } });
      }
      return route.fulfill({ json: { runner, settings: { engine: 'codex' } } });
    });
    await page.route(origin + '/', (route: any) => route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root" style="height:100dvh"></div><script type="module">
        import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {ChatView} from '/src/components/ChatView.tsx';
        import {loadBootstrap,loadSessions} from '/src/lib/store.ts';
        await loadBootstrap();await loadSessions();
        D.createRoot(document.getElementById('root')).render(React.createElement(ChatView,{id:'${id}',onMenu:()=>{}}));
      </script>` }));
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const access = page.getByLabel('Доступ к файлам на MacBook');
    const copy = async (toMac: boolean) => {
      await button('Передать файл').click();
      if (toMac) await button('VPS → Mac').click();
      else assert.ok(await button('VPS → Mac').isDisabled());
      const dialog = page.getByRole('dialog');
      assert.ok((await dialog.innerText()).includes(cwd));
      assert.ok((await dialog.innerText()).includes('/Users/test/local/sub'));
      await dialog.getByLabel(/Исходный файл/).fill('from.zip');
      await dialog.getByLabel(/Новый файл/).fill('to.zip');
      await button('Скопировать на ' + (toMac ? 'Mac' : 'VPS')).click();
      await button('Готово').click();
      assert.deepEqual(transfers.at(-1), { direction: toMac ? 'to_mac' : 'to_vps', computerId: 'my-mac', revision: toMac ? 2 : 1, expectedVpsCwd: cwd,
        vpsPath: toMac ? 'from.zip' : 'to.zip', macPath: toMac ? 'to.zip' : 'from.zip' });
    };
    try {
      await page.goto(origin);
      await page.locator('.composer textarea').fill('черновик');
      await button('Ещё').click();
      await page.getByRole('menuitem', { name: 'Подключить Mac' }).click();
      await page.getByRole('checkbox', { name: /MacBook/ }).check();
      assert.ok(await button('Подключить').isDisabled());
      await access.selectOption('read');
      await page.getByLabel(/Подпапка внутри/).fill('sub');
      await button('Подключить').click();
      await button('Передать файл').waitFor();
      assert.equal(saves[0].workspace, 'vps');
      assert.equal(saves[0].revision, 0);
      assert.deepEqual(saves[0].targets, [{ computerId: 'my-mac', cwd: '/Users/test/local/sub', rootId: 'local', mcpIds: [], access: 'read' }]);
      await copy(false);
      await button('Доступ к Mac').click();
      await access.selectOption('write');
      await button('Сохранить').click();
      await copy(true);
      await button('Доступ к Mac').click();
      await button('Отозвать весь доступ к этому Mac').click();
      await button('Сохранить').click();
      await page.getByText('Доступ к Mac отозван').waitFor();
      assert.equal(await button('Передать файл').count(), 0);
      assert.equal(await page.locator('.composer textarea').inputValue(), 'черновик');
      assert.deepEqual(saves[2].targets, [{ computerId: 'my-mac', cwd: '', rootId: '', mcpIds: [] }]);
      assert.deepEqual(errors, []);
    } catch (error) {
      t.diagnostic(JSON.stringify(errors));
      throw error;
    } finally { await page.close(); }
  });
});
