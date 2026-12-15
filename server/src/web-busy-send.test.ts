import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Real chat UI, isolated Vite instance and intercepted APIs: no production chats or credentials.
const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('active team chat respects queue preference and sends corrections on mobile and desktop', { skip: !playwright || !executablePath }, async (t) => {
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


  for (const mobile of [true, false]) await t.test(mobile ? 'mobile' : 'desktop', async () => {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    let socket: any;
    const sends: boolean[] = [];
    let promoted = false;
    const runner = {
      sessionId: id, cwd: '/tmp', status: 'running', settings: { engine: 'gemini' }, inflight: [], pending: [],
      queued: [{ uuid: 'first', text: 'waiting', images: 0, at: Date.now() }],
      stream: { msgId: 'live', blocks: [] },
    };
    await page.routeWebSocket('**/api/ws', (ws: any) => { socket = ws; });
    await page.route('**/api/**', (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/sessions') return route.fulfill({ json: { sessions: [{ id, engine: 'gemini', teamChat: true, cwd: '/tmp', title: 'Steering', archived: false, tokens: {} }], activity: {} } });
      if (url.pathname.endsWith('/send')) {
        sends.push(route.request().postDataJSON().queue);
        return route.fulfill({ json: { id } });
      }
      if (url.pathname.endsWith('/queue/first/now')) promoted = true;
      if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { items: [], start: 0, total: 0, epoch: 0, toolResults: {} } });
      if (url.pathname.endsWith('/subagents')) return route.fulfill({ json: { agents: [] } });
      return route.fulfill({ json: { runner, settings: { engine: 'gemini' } } });
    });
    await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root" style="height:100dvh;display:flex"></div><script type="module">
        import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {ChatView} from '/src/components/ChatView.tsx';import {socket} from '/src/lib/ws.ts';
        import {loadSessions,startGlobalFeed} from '/src/lib/store.ts';await loadSessions();startGlobalFeed();socket.start();
        D.createRoot(document.getElementById('root')).render(React.createElement(ChatView,{id:'${id}',onMenu:()=>{}}));
      </script>` }));
    try {
      await page.goto(origin);
      await page.getByRole('button', { name: 'Сейчас', exact: true }).click();
      const input = page.locator('.composer textarea').first();
      await input.fill('live');
      await page.getByRole('button', { name: 'Отправить сразу', exact: true }).click();
      await page.waitForFunction(() => !document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value);
      socket.send(JSON.stringify({ type: 'preferences', busySendMode: 'queue' }));
      await input.fill('later');
      await page.getByRole('button', { name: 'В очередь', exact: true }).click();
      await page.waitForFunction(() => !document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value);
      assert.equal(promoted, true);
      assert.deepEqual(sends, [false, true]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
