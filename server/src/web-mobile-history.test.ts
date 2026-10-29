import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Opt in with CW_PLAYWRIGHT_MODULE (module path) and CW_BROWSER_EXECUTABLE.
// A separate Vite instance and intercepted APIs keep the user's chats untouched.
const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('mobile goal and history pagination preserve the reading position', {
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
  const id = '11111111-1111-4111-8111-111111111111';

  for (const scenario of ['collapsed', 'expanded', 'text']) await t.test(scenario, async () => {
    const grouped = scenario !== 'text';
    const expanded = scenario === 'expanded';
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    });
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    const items = Array.from({ length: 320 }, (_, seq) => ({
      seq, uuid: `item-${seq}`, kind: 'assistant', msgId: `turn-${seq}`,
      blocks: [{ type: grouped && seq >= 80 && seq < 319 ? 'thinking' : 'text',
        text: (`Message ${seq} of the conversation. `).repeat(grouped ? seq === 319 ? 35 : 2 : 15) }],
    }));
    const requests: number[] = [];
    let release: (() => void) | undefined;
    await page.routeWebSocket('**/api/ws', () => {});
    await page.route('**/api/**', async (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/messages')) {
        const end = Number(url.searchParams.get('before') ?? items.length);
        const start = Math.max(0, end - 80);
        requests.push(start);
        if (url.searchParams.has('before')) await new Promise<void>(resolve => { release = resolve; });
        return route.fulfill({ json: { items: items.slice(start, end), start, total: items.length, epoch: 0, toolResults: {} } });
      }
      if (url.pathname.endsWith('/goal')) return route.fulfill({ json: { goal: {
        objective: 'An active goal with a long objective that must fit on a narrow phone screen',
        status: 'active', tokenBudget: null, tokensUsed: 100, timeUsedSeconds: 60, createdAt: 0, updatedAt: 0,
      } } });
      if (url.pathname.endsWith('/subagents')) return route.fulfill({ json: { agents: [] } });
      return route.fulfill({ json: { runner: { engine: 'codex', status: 'idle', settings: {}, pending: [] }, settings: { engine: 'codex' } } });
    });
    await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="/src/styles.css">
      <script type="module">
        import R from '/@react-refresh'; R.injectIntoGlobalHook(window);
        window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>t=>t;
        window.__vite_plugin_react_preamble_installed__=true;
      </script>
      <div id="root" style="height:100dvh;display:flex"></div>
      <script type="module">
        import React from '/node_modules/.vite/deps/react.js';
        import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {ChatView} from '/src/components/ChatView.tsx';
        import {socket} from '/src/lib/ws.ts'; socket.start();
        D.createRoot(document.getElementById('root')).render(React.createElement(ChatView,{id:'${id}',onMenu:()=>{}}));
      </script>` }));
    try {
      await page.goto(origin);
      await page.waitForSelector('.chat-body:not([data-loading])');
      const strip = page.locator('.goal-strip');
      await strip.waitFor({ state: 'visible' });
      const box = await strip.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 390, 'the active goal fits the phone');
      await page.waitForTimeout(300); // startReached would already have fired while pinned.
      await page.locator('.chat-scroller').evaluate((el: HTMLElement) => {
        el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      });
      if (expanded) {
        await page.locator('.activity-head').first().click();
        await page.locator('.chat-scroller').evaluate((el: HTMLElement) => { el.scrollTop = 160; el.dispatchEvent(new Event('scroll')); });
      }
      const nested = '[data-message-id="item-242"] .thinking-head';
      const content = expanded ? page.locator(nested) : grouped ? page.locator('.activity-head').first() : page.locator('[data-index="0"] .md');
      const before = await content.evaluate((el: HTMLElement) => el.getBoundingClientRect().top);
      for (let pageNumber = 1; pageNumber <= (grouped && !expanded ? 3 : 1); pageNumber++) {
        const deadline = Date.now() + 5000;
        while (!release && Date.now() < deadline) await page.waitForTimeout(20);
        assert.ok(release, 'scrolling to the top requests each older page, even when its rows merge');
        const resume = release;
        release = undefined;
        resume();
        if (!grouped) await page.waitForSelector('[data-index="80"] .md');
        await page.waitForTimeout(300); // Include Virtuoso's asynchronous size measurements.
        const target = expanded ? page.locator(nested) : grouped ? page.locator('.activity-head').first() : page.locator('[data-index="80"] .md');
        const after = await target.evaluate((el: HTMLElement) => el.getBoundingClientRect().top);
        assert.ok(Math.abs(after - before) <= 3, `visible content moved from ${before} to ${after}`);
      }
      assert.deepEqual(requests, grouped && !expanded ? [240, 160, 80, 0] : [240, 160]);
      assert.deepEqual(errors, []);
    } finally {
      release?.();
      await page.close();
    }
  });
});
