import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('starting an answer preserves a reader scrolling up', { skip: !playwright || !executablePath }, async (t) => {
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
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  const id = '11111111-1111-4111-8111-111111111111';
  const items = Array.from({ length: 40 }, (_, seq) => ({ seq, uuid: `item-${seq}`, kind: 'assistant', msgId: `turn-${seq}`, blocks: [{ type: 'text', text: (`Message ${seq} text. `).repeat(30) }] }));
  let socket: any;
  await page.routeWebSocket('**/api/ws', (ws: any) => { socket = ws; });
  await page.route('**/api/**', (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { items, start: 0, total: items.length, epoch: 0, toolResults: {} } });
    if (url.pathname.endsWith('/subagents')) return route.fulfill({ json: { agents: [] } });
    return route.fulfill({ json: { runner: { status: 'running', settings: {}, pending: [] }, settings: {} } });
  });
  await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
    <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
    <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
    <div id="root" style="height:100dvh;display:flex"></div><script type="module">
      import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
      import {ChatView} from '/src/components/ChatView.tsx';import {socket} from '/src/lib/ws.ts';socket.start();
      D.createRoot(document.getElementById('root')).render(React.createElement(ChatView,{id:'${id}',onMenu:()=>{}}));
    </script>` }));
  await page.goto(origin);
  await page.waitForSelector('.chat-body:not([data-loading])');
  const scroller = page.locator('.chat-scroller');
  await scroller.evaluate((el: HTMLElement) => {
    const touch = new Touch({ identifier: 1, target: el, clientX: 200, clientY: 400 });
    el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch], changedTouches: [touch] }));
  });
  socket.send(JSON.stringify({ type: 'stream', sessionId: id, events: [{ k: 'start', msgId: 'first-turn' }, { k: 'block', i: 0, type: 'text' }, { k: 'd', i: 0, t: 'Начало ответа '.repeat(40) }] }));
  await page.getByText('Пишет ответ').waitFor();
  const delayed = await scroller.evaluate((el: HTMLElement) => {
    const point = (y: number) => new Touch({ identifier: 1, target: el, clientX: 200, clientY: y });
    el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [point(450)], changedTouches: [point(450)] }));
    // WebKit can dispatch the scroll event after touchend, even though the position has moved.
    el.scrollTop -= 40;
    const expected = el.scrollTop;
    el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [point(450)] }));
    return { expected, actual: el.scrollTop };
  });
  assert.equal(delayed.actual, delayed.expected, 'release must not pull the list back before the scroll event');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 400 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 200, y: 440 }] });
  await page.waitForTimeout(100);
  const before = await scroller.evaluate((el: HTMLElement) => el.scrollTop);
  socket.send(JSON.stringify({ type: 'stream', sessionId: id, events: [{ k: 'start', msgId: 'new-turn' }, { k: 'block', i: 0, type: 'text' }, { k: 'd', i: 0, t: 'Новое сообщение '.repeat(80) }] }));
  await page.waitForTimeout(200);
  const after = await scroller.evaluate((el: HTMLElement) => el.scrollTop);
  assert.ok(Math.abs(after - before) < 20, `scroll moved from ${before} to ${after} during touch`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(300);
  const released = await scroller.evaluate((el: HTMLElement) => el.scrollTop);
  assert.ok(Math.abs(released - before) < 100, `scroll moved from ${before} to ${released} after touch`);
});
