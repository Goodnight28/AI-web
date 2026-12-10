import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('connector settings keep OAuth inside the VPS browser and require explicit tool selection', {
  skip: !playwright || !executablePath,
}, async (t) => {
  const web = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const vite = await createServer({
    root: web, configFile: false, server: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'connectors-fixture',
      resolveId: (id: string) => id === '/connectors.js' ? id : null,
      load: (id: string) => id === '/connectors.js' ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { Connectors } from '/src/components/Connectors.tsx';
        import '/src/styles.css';
        createRoot(document.querySelector('main')).render(React.createElement(Connectors));
      ` : null,
    }],
  });
  await vite.listen();
  t.after(() => vite.close());
  const origin = vite.resolvedUrls.local[0];
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());

  for (const width of [375, 1280]) await t.test(String(width), async () => {
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    page.setDefaultTimeout(7500);
    let opened = false;
    const posts: { path: string; body: any }[] = [];
    let provider = '', state = 'pending', configured = false, connected = false, write = false;
    let notion = false, enabled = false, signedIn = false;
    const external: string[] = [];
    await page.route('**/*', (route: any) => {
      const req = route.request();
      if (new URL(req.url()).host !== new URL(origin).host) { external.push(req.url()); return route.abort(); }
      const path = new URL(req.url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width"><main></main><script type="module" src="/connectors.js"></script>' });
      if (!path.startsWith('/api/')) return route.continue();
      const body = req.method() === 'POST' ? req.postDataJSON() : null;
      if (body) posts.push({ path, body });
      let json: unknown = { ok: true };
      if (path === '/api/connectors/google') json = { configured, connected, write, remember: false };
      else if (path === '/api/connectors/google/account') json = { email: 'work@example.org' };
      else if (path === '/api/connectors/google/profile') json = { remember: body.remember };
      else if (path === '/api/connectors/google/disconnect') configured = connected = write = false;
      else if (path === '/api/connectors' && body) { notion = body.name === 'Notion'; json = { id: 'test' }; }
      else if (path === '/api/connectors') json = { connectors: notion ? [{
        id: 'test', name: 'Notion', auth: 'oauth', url: 'https://mcp.notion.com/mcp', connected: signedIn,
        tools: signedIn ? [{ name: 'search', description: 'Поиск', enabled }] : [],
      }] : [] };
      else if (path.endsWith('/tools')) enabled = body.enabled.includes('search');
      else if (path.endsWith('/remove')) notion = false;
      else if (path.endsWith('/google-client') && body.field !== 'id') { configured = true; state = 'success'; }
      else if (path.endsWith('/connection')) { opened = true; json = { password: 'fixture' }; }
      else if (path === '/api/login-browser' && !body) json = { available: true };
      else if (path === '/api/login-browser' || path === '/api/login-browser/current') {
        if (body) { provider = body.provider; state = 'pending'; opened = false; }
        json = { id: 'current', provider, state, connectorId: provider === 'connector' ? 'test' : undefined };
      }
      return route.fulfill({ json });
    });
    await page.goto(origin);
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
    const ready = async () => { await t.waitFor(() => assert.ok(opened)); opened = false; };
    await click('Запоминать вход в Google на VPS');
    await click('Забыть вход');
    await click('Удалить профиль');
    await page.getByRole('button', { name: 'Запоминать вход в Google на VPS' }).waitFor();
    await click('Настроить Google на VPS');
    await ready();
    assert.equal(provider, 'google-setup');
    assert.equal(await page.locator('a, input').count(), 0);
    if (width === 375) {
      await click('Взять данные из буфера VPS');
      await click('Взять Client ID из буфера VPS');
      await click('Взять Client Secret из буфера VPS');
    } else await click('Импортировать JSON с VPS');
    const checkbox = page.getByRole('checkbox', { name: /Google Docs/ });
    await checkbox.waitFor();
    assert.equal(await checkbox.isChecked(), false);
    if (width === 375) await checkbox.check();
    const sheets = page.getByRole('checkbox', { name: /Google Sheets/ });
    assert.equal(await sheets.isChecked(), false);
    if (width === 375) {
      await sheets.check();
      await click('Открыть Google Cloud на VPS');
      await ready();
      assert.equal(provider, 'google-sheets-setup');
      await click('Готово');
      assert.equal(await sheets.isChecked(), true);
    }
    await click('Подключить Google');
    await ready();
    assert.equal(provider, width === 375 ? 'google-sheets-write' : 'google-read');
    write = width === 375; connected = true; state = 'success';
    await page.getByText('work@example.org').waitFor();
    await click('Отключить');
    await click('Удалить настройки');
    await click('Добавить MCP-сервер');
    await page.getByRole('combobox', { name: /Сервис/ }).selectOption('notion');
    await click('Добавить сервер');
    await page.getByRole('button', { name: 'Войти на VPS' }).waitFor();
    assert.deepEqual(posts.at(-1)?.body, { name: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth' });
    await click('Войти на VPS');
    await ready();
    assert.equal(provider, 'connector');
    assert.equal(posts.at(-1)?.body.connectorId, 'test');
    signedIn = true; state = 'success';
    const tool = page.getByRole('checkbox').last();
    await tool.waitFor();
    assert.equal(await tool.isChecked(), false);
    await tool.check();
    await click('Сохранить выбор (1)');
    await page.getByText(/Включено 1 из 1/).waitFor();
    assert.deepEqual(posts.at(-1)?.body, { enabled: ['search'] });
    await click('Удалить');
    await click('Удалить коннектор');
    await click('Добавить MCP-сервер');
    await page.getByRole('combobox', { name: /Сервис/ }).selectOption('github');
    await page.locator('input[type=password]').fill('test-only');
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    await click('Добавить сервер');
    await page.getByRole('button', { name: 'Добавить MCP-сервер' }).waitFor();
    assert.deepEqual(posts.at(-1)?.body, { name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', auth: 'bearer', token: 'test-only' });
    assert.deepEqual(external, []);
    await page.close();
  });
});
