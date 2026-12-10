import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('Claude defaults to the VPS clipboard and uses local codes only in explicit manual sessions', {
  skip: !playwright || !executablePath,
}, async (t) => {
  const web = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const vite = await createServer({
    root: web, configFile: false, server: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'login-fixture',
      resolveId: (id: string) => id === '/login-fixture.js' ? id : null,
      load: (id: string) => id === '/login-fixture.js' ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { LoginBrowser } from '/src/components/LoginBrowser.tsx';
        import '/src/styles.css';
        createRoot(document.querySelector('main')).render(React.createElement(LoginBrowser, {
          provider: 'claude', manual: location.hash === '#manual', onClose() {}, onSuccess() { document.title = 'Connected'; },
        }));
      ` : null,
    }],
  });
  await vite.listen();
  t.after(() => vite.close());
  const origin = vite.resolvedUrls.local[0];
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  for (const width of [375, 1280]) await t.test(String(width), async () => {
    const page = await browser.newPage({ viewport: { width, height: 700 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(10000);
    let state = 'pending';
    const submissions: unknown[] = [];
    let density = 0;
    let codeSubmitted = false;
    const unexpected: string[] = [];
    await page.route(origin, (route: any) => route.fulfill({
      contentType: 'text/html', body: '<main></main><script type="module" src="/login-fixture.js"></script>',
    }));
    await page.route('**/api/**', (route: any) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/login-browser' && request.method() === 'GET') return route.fulfill({ json: { available: true } });
      if (path === '/api/login-browser' || path === '/api/login-browser/example') {
        if (request.method() === 'POST') density = request.postDataJSON().devicePixelRatio;
        return route.fulfill({ json: { id: 'example', provider: 'claude', state, codeSubmitted } });
      }
      if (path.endsWith('/connection')) return route.fulfill({ json: { password: 'fixture' } });
      if (path.endsWith('/clipboard-code')) {
        submissions.push(request.postDataJSON());
        if (submissions.length === 1) return route.fulfill({ status: 400, json: { error: 'Скопируйте код на VPS' } });
        codeSubmitted = true;
      } else if (!path.endsWith('/cancel')) unexpected.push(path);
      return route.fulfill({ json: { ok: true } });
    });
    try {
      await page.routeWebSocket('**/api/login-browser/example/ws', () => {});
      const connection = page.waitForRequest('**/api/login-browser/example/connection');
      await page.goto(origin);
      await connection;
      await page.locator('.login-browser-screen').waitFor();
      assert.equal(density, 2);
      assert.equal(await page.locator('a, input').count(), 0);
      const submit = page.getByText('Подключить Claude');
      await submit.click();
      await page.getByText('Скопируйте код на VPS').waitFor();
      await submit.click();
      await page.getByText('Проверяем подключение к Claude…').waitFor();
      assert.deepEqual(submissions, [{}, {}]);
      await page.reload();
      await page.getByText('Проверяем подключение к Claude…').waitFor();
      assert.notEqual(await page.title(), 'Connected');
      state = 'failed';
      const retry = page.getByText('Начать заново');
      await retry.waitFor();
      state = 'pending';
      codeSubmitted = false;
      await retry.click();
      await submit.waitFor();
      state = 'success';
      await page.waitForFunction(() => document.title === 'Connected');
      assert.deepEqual(unexpected, [], 'no external link or local code endpoint');
    } finally { await page.close(); }
  });

  await t.test('manual mode submits a code without contacting the remote browser and restores the active mode', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
    page.setDefaultTimeout(10000);
    const submissions: unknown[] = [];
    const unexpected: string[] = [];
    let active = false;
    let success = false;
    await page.route(origin, (route: any) => route.fulfill({
      contentType: 'text/html', body: '<main></main><script type="module" src="/login-fixture.js"></script>',
    }));
    await page.route('**/api/**', (route: any) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const session = { id: 'manual', provider: 'claude', manual: true, state: success ? 'success' : 'pending', codeSubmitted: submissions.length > 0 };
      if (path === '/api/login-browser' && request.method() === 'GET') return route.fulfill({ json: { available: false, session: active ? session : undefined } });
      if (path === '/api/login-browser' && request.postDataJSON().manual === true) active = true;
      else if (path.endsWith('/code')) submissions.push(request.postDataJSON());
      else if (path !== '/api/login-browser/manual' && !path.endsWith('/cancel')) unexpected.push(path);
      return route.fulfill({ json: session });
    });
    try {
      await page.goto(origin + '#manual');
      const link = page.getByRole('link', { name: 'Открыть Claude в новой вкладке' });
      assert.equal(await link.getAttribute('href'), '/api/login-browser/manual/authorization-url');
      assert.equal(active, true);
      await page.evaluate(() => history.replaceState(null, '', '/'));
      await page.reload();
      await page.getByLabel('Код из Claude').fill('fixture-code');
      await page.getByRole('button', { name: 'Подтвердить' }).click();
      await page.getByText('Проверяем подключение к Claude…').waitFor();
      assert.deepEqual(submissions, [{ code: 'fixture-code' }]);
      assert.equal(await page.locator('.login-browser-screen').count(), 0);
      success = true;
      await page.waitForFunction(() => document.title === 'Connected');
      assert.deepEqual(unexpected, []);
    } finally { await page.close(); }
  });
});
