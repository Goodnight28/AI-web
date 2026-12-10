import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

// Real components against isolated Vite and API boundaries; no user chats or model calls.
test('goals use the message input and retain ordinary drafts', { skip: !playwright || !executablePath }, async (t) => {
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
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  t.after(() => browser.close());
  const id = '11111111-1111-4111-8111-111111111111';
  const boot = {
    home: '/tmp', models: [{ value: 'haiku', displayName: 'Haiku' }], defaults: { modelSettings: {} },
    lastUsed: { cwd: '/tmp', engine: 'codex' }, activity: {}, projects: [], voice: true,
    codex: { configured: true, loggedIn: true, models: [{ value: 'gpt-test', displayName: 'Codex', isDefault: true }], modes: ['default'] },
  };

  for (const scenario of ['mobile', 'desktop', 'voice', 'new']) await t.test(scenario, async () => {
    const mobile = scenario !== 'desktop';
    const isNew = scenario === 'new';
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    if (!mobile) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }] });
    }
    let socket: any;
    let finishTranscription: (() => void) | undefined;
    let goal: any = null;
    let failSave = false;
    let ordinarySends = 0;
    const writes: any[] = [];
    const created: any[] = [];
    const runner = { sessionId: id, cwd: '/tmp', status: 'idle', settings: { engine: 'codex' }, inflight: [], queued: [], pending: [], stream: null };
    await page.routeWebSocket('**/api/ws', (ws: any) => { socket = ws; });
    await page.route('**/api/**', async (route: any) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/transcribe') {
        await new Promise<void>(resolve => { finishTranscription = resolve; });
        return route.fulfill({ json: { text: 'голосом' } });
      }
      if (url.pathname === '/api/bootstrap') return route.fulfill({ json: boot });
      if (url.pathname === '/api/sessions' && req.method() === 'POST') {
        created.push(req.postDataJSON());
        return route.fulfill({ json: { id } });
      }
      if (url.pathname === '/api/sessions') return route.fulfill({ json: { sessions: [{ id, engine: 'codex', cwd: '/tmp', title: 'Goal test', tokens: {} }], activity: {} } });
      if (url.pathname.endsWith('/goal')) {
        if (req.method() === 'DELETE') { goal = null; writes.push(null); }
        if (req.method() === 'POST') {
          if (failSave) return route.fulfill({ status: 503, json: { error: 'Не удалось сохранить цель' } });
          const patch = req.postDataJSON();
          writes.push(patch);
          goal = { threadId: id, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 0, updatedAt: 0, ...goal, ...patch };
        }
        return route.fulfill({ json: { goal } });
      }
      if (url.pathname.endsWith('/send')) { ordinarySends++; return route.fulfill({ json: { id } }); }
      if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { items: [], start: 0, total: 0, epoch: 0, toolResults: {} } });
      if (url.pathname.endsWith('/subagents')) return route.fulfill({ json: { agents: [] } });
      if (url.pathname === '/api/commands') return route.fulfill({ json: { commands: [] } });
      return route.fulfill({ json: { runner, settings: { engine: 'codex' } } });
    });
    await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root" style="height:100dvh"></div><script type="module">
        import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {ChatView} from '/src/components/ChatView.tsx';import {NewChat} from '/src/components/NewChat.tsx';
        import {socket} from '/src/lib/ws.ts';import {loadBootstrap,loadSessions} from '/src/lib/store.ts';
        await loadBootstrap();await loadSessions();socket.start();
        D.createRoot(document.getElementById('root')).render(React.createElement(${isNew ? 'NewChat,{onMenu:()=>{}}' : `ChatView,{id:'${id}',onMenu:()=>{}}`}));
      </script>` }));
    try {
      await page.goto(origin);
      const input = page.locator('.composer textarea');
      await input.fill('Обычный черновик');
      await page.locator('.composer input[type=file]').setInputFiles([{
        name: 'draft.png', mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
      }, ...(isNew ? [{ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') }] : [])]);
      await page.locator('.attachment').first().waitFor();
      await page.locator('.goal-pill').click();
      assert.equal(await page.getByRole('dialog', { name: 'Цель Codex' }).count(), 0, 'goal mode uses no popover');
      assert.equal(await input.inputValue(), '', 'creation opens in the existing input');
      assert.equal(await page.getByText('Бюджет токенов', { exact: false }).count(), 0, 'goals always use an unlimited budget');
      assert.equal(await page.locator('.attachment').count(), 0, 'message attachments stay out of goal mode');
      await input.fill('/help Добавить поиск по чатам');
      await page.getByRole('button', { name: 'Отмена', exact: true }).click();
      assert.equal(await input.inputValue(), 'Обычный черновик');
      assert.equal(await page.locator('.attachment').count(), isNew ? 2 : 1, 'cancel retains message attachments');
      await page.locator('.goal-pill').click();
      await input.fill('/help Добавить поиск по чатам');
      await page.locator('.send-btn:not(.stop)').click();
      if (isNew) {
        await page.waitForURL(`**/s/${id}`);
        assert.equal(created.length, 1);
        assert.deepEqual(created[0].goal, { objective: '/help Добавить поиск по чатам' });
        assert.equal(created[0].text, '/help Добавить поиск по чатам');
        assert.deepEqual(created[0].images, []);
        assert.deepEqual(created[0].files ?? [], [], 'goal creation excludes draft documents too');
      } else {
        await page.locator('.goal-strip').waitFor();
        assert.deepEqual(writes, [{ objective: '/help Добавить поиск по чатам', status: 'active' }]);
        assert.equal(await input.inputValue(), 'Обычный черновик');
        assert.equal(await page.locator('.attachment').count(), 1);
        await page.getByRole('button', { name: 'Приостановить цель', exact: true }).click();
        await page.getByRole('button', { name: 'Продолжить цель', exact: true }).waitFor();
        goal.tokenBudget = 10000;
        await page.reload();
        await page.getByRole('button', { name: 'Редактировать цель', exact: true }).click();
        assert.equal(await input.inputValue(), '/help Добавить поиск по чатам');
        await input.fill('Новая цель');
        await page.getByRole('button', { name: 'Редактировать цель', exact: true }).click();
        assert.equal(await input.inputValue(), 'Новая цель', 'repeated Edit focuses the existing draft');
        if (scenario === 'voice') {
          await page.getByRole('button', { name: 'Голосовой ввод', exact: true }).click();
          const stop = page.getByRole('button', { name: 'Закончить запись', exact: true });
          await stop.waitFor();
          await page.waitForTimeout(150);
          const transcribing = page.waitForRequest('**/api/transcribe');
          await stop.click();
          await transcribing;
          assert.equal(await page.locator('.send-btn:not(.stop)').isDisabled(), true, 'goal waits for pending dictation');
          finishTranscription!();
          await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === 'Новая цель голосом');
          assert.equal(await page.locator('.send-btn:not(.stop)').isDisabled(), false);
          await input.fill('Новая цель');
        }
        goal = { ...goal, tokensUsed: 1234 };
        socket.send(JSON.stringify({ type: 'runner', sessionId: id, state: { ...runner, status: 'running', goal } }));
        await page.locator('.goal-stats').getByText(/1[.,]2/).waitFor();
        assert.equal(await input.inputValue(), 'Новая цель', 'accounting updates do not replace typed edits');
        if (process.env.CW_GOAL_SCREENSHOTS) await page.screenshot({ path: `/tmp/cw-goal-${scenario}-edit.png` });
        failSave = true;
        if (mobile) await page.locator('.send-btn:not(.stop)').click();
        else await input.press('Control+Enter');
        await page.locator('.goal-error').getByText('Не удалось сохранить цель').waitFor();
        assert.equal(await input.inputValue(), 'Новая цель', 'failed save retains edit');
        failSave = false;
        await page.locator('.send-btn:not(.stop)').click();
        await page.getByRole('button', { name: 'Отмена', exact: true }).waitFor({ state: 'hidden' });
        assert.deepEqual(writes.at(-1), { objective: 'Новая цель', tokenBudget: null });
        assert.equal(goal.status, 'paused');
        assert.equal(goal.tokenBudget, null);
        assert.equal(await page.getByRole('menu').count(), 0, 'goal send has no queue menu');
        goal = { ...goal, tokenBudget: 10000, tokensUsed: 2345 };
        socket.send(JSON.stringify({ type: 'runner', sessionId: id, state: { ...runner, goal } }));
        await page.locator('.goal-stats').getByText(/2[.,]3/).waitFor();
        await page.getByRole('button', { name: 'Продолжить цель', exact: true }).click();
        await page.getByRole('button', { name: 'Приостановить цель', exact: true }).waitFor();
        assert.deepEqual(writes.at(-1), { status: 'active', tokenBudget: null });
        assert.equal(goal.tokenBudget, null, 'resuming an old goal removes its former limit');
        await page.getByRole('button', { name: 'Редактировать цель', exact: true }).click();
        await page.getByRole('button', { name: 'Удалить цель', exact: true }).click();
        await page.locator('.goal-strip').waitFor({ state: 'hidden' });
        assert.equal(await page.getByRole('button', { name: 'Отмена', exact: true }).count(), 0);
        assert.equal(writes.at(-1), null);
        assert.equal(await input.inputValue(), 'Обычный черновик');
      }
      assert.equal(ordinarySends, 0, 'goal submit is never a slash command or ordinary chat message');
      assert.deepEqual(errors, []);
      assert.ok(await page.locator('body').evaluate((el: HTMLElement) => el.scrollWidth <= innerWidth), 'controls fit the viewport');
    } catch (err) {
      if (process.env.CW_GOAL_SCREENSHOTS) await page.screenshot({ path: `/tmp/cw-goal-${scenario}-failure.png` });
      assert.deepEqual(errors, [], 'browser errors');
      throw err;
    } finally { finishTranscription?.(); await page.close(); }
  });
});
