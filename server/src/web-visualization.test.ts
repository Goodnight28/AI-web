import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { registerVisualizationRoutes } from './visualization.ts';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('interactive HTML is isolated and remains interactive in completed and streaming messages', { skip: !playwright || !executablePath }, async (t) => {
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
  page.setDefaultTimeout(4000);
  page.on('pageerror', (error: Error) => console.error(error.message));
  const code = '<button id="increase" onclick="this.textContent=String(Number(this.textContent)+1)">0</button><script>try{parent.document.body.dataset.broken="yes"}catch(e){};fetch("/api/private").catch(()=>{})</script>';
  const message = `Перед визуализацией\n\n\`\`\`html-visualization\n${code}\n\`\`\`\n\nПосле визуализации\n\n\`\`\`html\n<b>Пример кода</b>\n\`\`\``;
  const api = Fastify();
  registerVisualizationRoutes(api);
  t.after(() => api.close());
  await page.context().addCookies([{ name: 'test-session', value: 'example', url: origin, sameSite: 'Strict' }]);
  let authenticatedFrame = false;
  await page.route('**/api/visualization**', async (route: any) => {
    authenticatedFrame ||= (await route.request().headerValue('cookie'))?.includes('test-session=example') ?? false;
    const response = await api.inject('/api/visualization');
    return route.fulfill({ status: response.statusCode, headers: response.headers, body: response.body });
  });
  let leaked = false;
  await page.route('**/api/private', (route: any) => { leaked = true; return route.abort(); });
  await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
    <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
    <div id="root"></div><script type="module">
      import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
      import {Markdown} from '/src/components/MessageRow.tsx';import {StreamText} from '/src/components/StreamText.tsx';
      const text = ${JSON.stringify(message).replaceAll('<', '\\u003c')};
      const root = D.createRoot(document.getElementById('root'));
      window.renderTest = (partial) => root.render(React.createElement('div',null,React.createElement(Markdown,{text}),React.createElement(StreamText,{text:partial})));
      window.renderTest(text);
    </script>` }));
  await page.goto(origin);
  await page.getByText('После визуализации').first().waitFor();
  const frames = page.locator('iframe');
  assert.equal(await frames.count(), 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(await frames.nth(i).getAttribute('sandbox'), 'allow-scripts');
    const button = frames.nth(i).contentFrame().locator('#increase');
    await button.click();
    assert.equal(await button.textContent(), '1');
  }
  assert.equal(authenticatedFrame, true, 'sandboxed frame sends the same-site session cookie');
  assert.equal(await page.locator('body').getAttribute('data-broken'), null);
  assert.equal(leaked, false, 'visualization cannot fetch private endpoints');
  assert.equal(await page.locator('.code-block').count(), 2, 'ordinary HTML remains source code');
  const partial = message.slice(0, message.indexOf('\n```', message.indexOf('html-visualization')));
  await page.evaluate((text: string) => (window as any).renderTest(text), partial);
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 1);
  await page.evaluate((text: string) => (window as any).renderTest(text), message);
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 2);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 2);
  const restored = page.locator('iframe').first().contentFrame().locator('#increase');
  await restored.click();
  assert.equal(await restored.textContent(), '1', 'the saved message stays interactive after reload');
});
