import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Real chat UI, isolated Vite instance and intercepted APIs: no production chats or credentials.
const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('capacity retry countdown and Stop work on mobile and desktop', { skip: !playwright || !executablePath }, async (t) => {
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
  const id = '11111111-1111-4111-8111-111111111111';
  const now = Date.UTC(2026, 9, 26, 12);

  for (const mobile of [true, false]) await t.test(mobile ? 'mobile' : 'desktop', async () => {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.clock.setFixedTime(now);
    let socket: any;
    let interrupted = 0;
    let continued = 0;
    const capacityRow = (seq: number) => ({ seq, uuid: `failed-${seq}:end`, msgId: `failed-${seq}`, kind: 'system', subtype: 'capacity_error', level: 'error', text: 'Selected model is at capacity. Please try a different model.' });
    const items = [{ seq: 0, uuid: 'u1', kind: 'user', text: 'Продолжи задачу' }, capacityRow(1), capacityRow(2)];
    let runner: any = {
      sessionId: id, cwd: '/tmp', status: 'running', settings: { engine: 'codex' }, inflight: [], queued: [], pending: [], stream: null,
      capacityRetry: { attempt: 1, retryAt: now + 15_000 },
    };
    await page.routeWebSocket('**/api/ws', (ws: any) => { socket = ws; });
    await page.route('**/api/**', (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/sessions') return route.fulfill({ json: { sessions: [{ id, engine: 'codex', cwd: '/tmp', title: 'Capacity test', archived: false, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }], activity: {} } });
      if (url.pathname.endsWith('/send')) {
        assert.deepEqual(route.request().postDataJSON(), { capacityRetry: true, turnId: (items.at(-1) as any).msgId });
        continued++;
        runner = { sessionId: id, cwd: '/tmp', settings: { engine: 'codex' }, inflight: [], queued: [], pending: [], ...runner, status: 'running', capacityRetry: undefined, stream: { msgId: `continued-${continued}`, blocks: [] } };
        socket.send(JSON.stringify({ type: 'runner', sessionId: id, state: runner }));
        return route.fulfill({ json: { id } });
      }
      if (url.pathname.endsWith('/interrupt')) {
        interrupted++;
        runner = { ...runner, status: 'idle', capacityRetry: undefined };
        socket.send(JSON.stringify({ type: 'runner', sessionId: id, state: runner }));
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { items, start: 0, total: items.length, epoch: 0, toolResults: {} } });
      if (url.pathname.endsWith('/subagents')) return route.fulfill({ json: { agents: [] } });
      if (url.pathname.endsWith('/goal')) return route.fulfill({ json: { goal: null } });
      return route.fulfill({ json: { runner, settings: { engine: 'codex' } } });
    });
    await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root" style="height:100dvh;display:flex"></div><script type="module">
        import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {ChatView} from '/src/components/ChatView.tsx';import {socket} from '/src/lib/ws.ts';
        import {loadSessions} from '/src/lib/store.ts';await loadSessions();socket.start();
        D.createRoot(document.getElementById('root')).render(React.createElement(ChatView,{id:'${id}',onMenu:()=>{}}));
      </script>` }));
    try {
      await page.goto(origin);
      const status = page.locator('.status-line');
      await status.getByText('Модель занята · повтор через 15 с · 1/6', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Продолжить 15 с.', exact: true }).waitFor();
      await page.clock.setFixedTime(now + 2000);
      await status.getByText('Модель занята · повтор через 13 с · 1/6', { exact: true }).waitFor();
      const box = await status.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= (mobile ? 390 : 1200));
      assert.ok(await status.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth), 'countdown fits without horizontal scrolling');
      const retry = page.getByRole('button', { name: 'Продолжить 13 с.', exact: true });
      assert.equal(await retry.count(), 1, 'only the latest failed turn has a continuation button');
      assert.equal(await retry.evaluate((el: HTMLElement) => el.closest('.system-note') === null), true, 'the action stays outside the scrolling error text');
      await retry.click();
      await retry.waitFor({ state: 'hidden' });
      assert.equal(continued, 1, 'clicking continues immediately without advancing time');
      assert.equal(await page.locator('.row-user').count(), 1, 'service input does not appear as a pending user message');
      runner = { ...runner, status: 'idle', stream: null, lastResult: { subtype: 'completed', isError: false, turnId: 'continued-1' } };
      socket.send(JSON.stringify({ type: 'runner', sessionId: id, state: runner }));
      await status.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('.capacity-banner-actions button').count(), 0, 'successful work with no visible output must not reactivate an old error');
      items.push(capacityRow(3));
      socket.send(JSON.stringify({ type: 'items', sessionId: id, items: [items.at(-1)], total: items.length, epoch: 0 }));
      runner = { ...runner, status: 'running', lastResult: { subtype: 'failed', isError: true, capacityError: true, turnId: 'failed-3' }, capacityRetry: { attempt: 2, retryAt: now + 32_000 } };
      socket.send(JSON.stringify({ type: 'runner', sessionId: id, state: runner }));
      await status.getByText('Модель занята · повтор через 30 с · 2/6', { exact: true }).waitFor();
      const stop = page.getByRole('button', { name: 'Остановить', exact: true });
      await stop.click();
      await status.waitFor({ state: 'hidden' });
      assert.equal(interrupted, 1);
      assert.equal(await stop.count(), 0);
      await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
      assert.equal(continued, 2, 'manual continuation stays available after stopping');
      // Reload with no hosted runner, as after a server restart: the saved capacity banner still works.
      runner = null;
      await page.reload();
      await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
      assert.equal(continued, 3);
      assert.equal(await page.locator('.row-user').count(), 1);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
