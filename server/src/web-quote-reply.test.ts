import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

// Real ChatView + Composer + MessageRow against Vite and mocked API boundaries.
test('selecting agent output lets the user quote and reply on desktop and mobile', { skip: !playwright || !executablePath }, async (t) => {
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

  const id = '22222222-2222-4222-8222-222222222222';
  const boot = {
    home: '/tmp',
    models: [{ value: 'haiku', displayName: 'Haiku' }],
    defaults: { modelSettings: {} },
    lastUsed: { cwd: '/tmp', engine: 'claude' },
    activity: {},
    projects: [],
  };

  const items = [
    {
      seq: 0,
      uuid: 'u-1',
      kind: 'user',
      ts: '2026-11-25T10:00:00Z',
      text: 'Расскажи про архитектуру кэша',
    },
    {
      seq: 1,
      uuid: 'a-1',
      kind: 'assistant',
      msgId: 'm-1',
      ts: '2026-11-25T10:00:02Z',
      blocks: [
        {
          type: 'text',
          text: 'Первый абзац ответа агента про TTL кэша и повторные попытки.\n\n```ts\nfunction retryDelay(n: number) {\n  return Math.min(480, 15 * 2 ** n);\n}\n```\n\nВторой абзац объясняет, как сбрасывать состояние при перезапуске.',
        },
      ],
    },
    {
      seq: 2,
      uuid: 'u-2',
      kind: 'user',
      ts: '2026-11-25T10:00:10Z',
      text: 'Понял, а что насчёт очереди?',
    },
    {
      seq: 3,
      uuid: 'a-2',
      kind: 'assistant',
      msgId: 'm-2',
      ts: '2026-11-25T10:00:12Z',
      blocks: [
        {
          type: 'text',
          text: 'Очередь сообщений живёт в памяти сервера и отправляется по одному на паузе.',
        },
      ],
    },
  ];

  for (const mobile of [false, true]) {
    await t.test(mobile ? 'mobile' : 'desktop', async () => {
      const page = await browser.newPage({
        viewport: { width: mobile ? 390 : 1200, height: 844 },
        isMobile: mobile,
        hasTouch: mobile,
      });
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on('pageerror', (e: Error) => errors.push(e.message));
      if (!mobile) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [
            { name: 'hover', value: 'hover' },
            { name: 'pointer', value: 'fine' },
          ],
        });
      }

      const sentPayloads: any[] = [];
      let socket: any;
      await page.routeWebSocket('**/api/ws', (ws: any) => { socket = ws; });
      await page.route('**/api/**', async (route: any) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === '/api/bootstrap') return route.fulfill({ json: boot });
        if (url.pathname === '/api/sessions') {
          return route.fulfill({
            json: { sessions: [{ id, engine: 'claude', cwd: '/tmp', title: 'Quote test', tokens: {} }], activity: {} },
          });
        }
        if (url.pathname.endsWith('/messages')) {
          return route.fulfill({ json: { items, start: 0, total: items.length, epoch: 0, toolResults: {} } });
        }
        if (url.pathname.endsWith('/send')) {
          sentPayloads.push(req.postDataJSON());
          return route.fulfill({ json: { id } });
        }
        if (url.pathname.endsWith('/subagents')) return route.fulfill({ json: { agents: [] } });
        if (url.pathname === '/api/commands') return route.fulfill({ json: { commands: [] } });
        return route.fulfill({
          json: {
            runner: { sessionId: id, cwd: '/tmp', status: 'idle', settings: {}, inflight: [], queued: [], pending: [], stream: null },
            settings: {},
          },
        });
      });

      await page.route(`${origin}/`, (route: any) =>
        route.fulfill({
          contentType: 'text/html',
          body: `
            <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
            <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
            <div id="root" style="height:100dvh"></div><script type="module">
              import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
              import {ChatView} from '/src/components/ChatView.tsx';
              import {socket} from '/src/lib/ws.ts';import {loadBootstrap,loadSessions} from '/src/lib/store.ts';
              await loadBootstrap();await loadSessions();socket.start();
              D.createRoot(document.getElementById('root')).render(React.createElement(ChatView,{id:'${id}',onMenu:()=>{}}));
            </script>`,
        }),
      );

      async function selectSubstring(selector: string, needle: string) {
        await page.evaluate(
          ({ sel, target }: { sel: string; target: string }) => {
            const container = document.querySelector(sel);
            if (!container) throw new Error(`Missing container: ${sel}`);
            const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
            let node: Node | null;
            while ((node = walker.nextNode())) {
              const text = node.textContent || '';
              const idx = text.indexOf(target);
              if (idx >= 0) {
                const range = document.createRange();
                range.setStart(node, idx);
                range.setEnd(node, idx + target.length);
                const selection = window.getSelection()!;
                selection.removeAllRanges();
                selection.addRange(range);
                document.dispatchEvent(new Event('selectionchange'));
                return;
              }
            }
            throw new Error(`Text not found in ${sel}: ${target}`);
          },
          { sel: selector, target: needle },
        );
      }

      try {
        await page.goto(origin);
        await page.waitForSelector('.chat-body:not([data-loading])');
        await page.getByText('Очередь сообщений живёт в памяти сервера').waitFor();

        // 1. Selecting user text must NOT trigger any quote UI.
        await selectSubstring('.row-user', 'Расскажи про архитектуру');
        await page.waitForTimeout(150);
        assert.equal(await page.locator('.quote-popover, .quote-selection-bar').count(), 0);

        // 2. Selecting across an assistant message -> user message -> assistant message must NOT trigger quote UI.
        await page.evaluate(() => {
          const a1 = document.querySelector('[data-message-id="a-1"] .md p');
          const a2 = document.querySelector('[data-message-id="a-2"] .md p');
          if (!a1?.firstChild || !a2?.firstChild) throw new Error('Missing assistant paragraphs');
          const range = document.createRange();
          range.setStart(a1.firstChild, 0);
          range.setEnd(a2.firstChild, 10);
          const sel = window.getSelection()!;
          sel.removeAllRanges();
          sel.addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
        });
        await page.waitForTimeout(150);
        assert.equal(await page.locator('.quote-popover, .quote-selection-bar').count(), 0);

        // 3. Selecting agent prose triggers floating popover (desktop) or docked bar (mobile).
        await selectSubstring('[data-message-id="a-1"] .md', 'TTL кэша и повторные попытки');
        const trigger = mobile ? page.locator('.quote-selection-apply') : page.locator('.quote-popover-btn');
        await trigger.waitFor();
        if (!mobile) {
          assert.equal(await page.locator('.quote-selection-bar').count(), 0);
          const inside = await page.evaluate(() => {
            const pop = document.querySelector('.quote-popover')!.getBoundingClientRect();
            const body = document.querySelector('.chat-body')!.getBoundingClientRect();
            return pop.left >= body.left && pop.right <= body.right && pop.top >= body.top && pop.bottom <= body.bottom;
          });
          assert.equal(inside, true, 'floating quote popover stays within .chat-body bounds');
        } else {
          assert.equal(await page.locator('.quote-popover').count(), 0);
        }

        // 4. Clicking quote opens the inline comment editor (floating above selection on desktop, docked on mobile) and focuses its textarea.
        await trigger.click();
        const inlineInput = page.locator('.quote-editor-input');
        await inlineInput.waitFor();
        assert.equal(await page.locator('.composer-quote').count(), 0, 'not saved to composer until confirmed');
        assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('quote-editor-input')), true);
        assert.equal(await page.evaluate(() => window.getSelection()?.toString() || ''), '');
        if (!mobile) {
          assert.equal(await page.locator('.quote-popover-editor').count(), 1);
          const editorInside = await page.evaluate(() => {
            const pop = document.querySelector('.quote-popover-editor')!.getBoundingClientRect();
            const body = document.querySelector('.chat-body')!.getBoundingClientRect();
            return pop.left >= body.left && pop.right <= body.right && pop.top >= body.top && pop.bottom <= body.bottom;
          });
          assert.equal(editorInside, true, 'inline comment popover fits inside .chat-body bounds');
        } else {
          assert.equal(await page.locator('.quote-selection-editor').count(), 1);
        }

        // 5. Typing comment #1 and pressing Enter (desktop) or clicking Save (mobile) saves WITHOUT sending and focuses the main prompt input.
        await inlineInput.fill('Сделай TTL 60 секунд');
        if (!mobile) {
          await inlineInput.press('Enter');
        } else {
          await page.locator('.quote-editor-save').click();
        }
        await page.locator('.composer-quote').waitFor();
        assert.equal(await page.locator('.quote-editor-input').count(), 0, 'inline editor closes after save');
        assert.equal(sentPayloads.length, 0, 'plain Enter saves comment and must NOT send immediately');
        assert.equal(await page.locator('.composer-quote-text').first().innerText(), 'TTL кэша и повторные попытки');
        assert.equal(await page.locator('.composer-quote-input').first().inputValue(), 'Сделай TTL 60 секунд');
        assert.equal(
          await page.evaluate(() => document.activeElement === document.querySelector('.composer > textarea')),
          true,
          'focus moves to the main prompt input after saving a comment',
        );

        // 6. Selecting from a second agent response opens a fresh inline editor; saving adds a second quote card without sending.
        await selectSubstring('[data-message-id="a-2"] .md', 'живёт в памяти сервера');
        await trigger.waitFor();
        await trigger.click();
        await inlineInput.waitFor();
        await inlineInput.fill('Сохраняй на диск');
        if (!mobile) {
          await inlineInput.press('Enter');
        } else {
          await page.locator('.quote-editor-save').click();
        }
        assert.equal(await page.locator('.composer-quote').count(), 2);
        assert.equal(sentPayloads.length, 0, 'multiple comments can be accumulated before sending');

        // 7. Plain Enter while editing an already-saved quote card in Composer also moves focus to prompt without sending.
        if (!mobile) {
          const savedInput = page.locator('.composer-quote-input').nth(1);
          await savedInput.focus();
          await savedInput.press('Enter');
          assert.equal(sentPayloads.length, 0);
          assert.equal(
            await page.evaluate(() => document.activeElement === document.querySelector('.composer > textarea')),
            true,
          );
        }

        // 8. Removing the first quote keeps the second quote and its comment intact.
        await page.locator('.composer-quote-remove').first().click();
        assert.equal(await page.locator('.composer-quote').count(), 1);
        assert.equal(await page.locator('.composer-quote-text').first().innerText(), 'живёт в памяти сервера');
        assert.equal(await page.locator('.composer-quote-input').first().inputValue(), 'Сохраняй на диск');

        // 9. Quoting from a live streaming message and pressing Cmd/Ctrl+Enter (or clicking Send) immediately sends all quotes together!
        socket.send(JSON.stringify({
          type: 'stream',
          sessionId: id,
          events: [
            { k: 'start', msgId: 'm-live' },
            { k: 'block', i: 0, type: 'text' },
            { k: 'd', i: 0, t: 'Стриминговый фрагмент для проверки цитирования.\n\nХвост ответа.' },
          ],
        }));
        await page.getByText('Стриминговый фрагмент').waitFor();
        await selectSubstring('.md.streaming', 'Стриминговый фрагмент');
        await trigger.waitFor();
        await trigger.click();
        await inlineInput.waitFor();
        await inlineInput.fill('Раскрой этот пункт подробнее');
        if (!mobile) {
          await inlineInput.press('Control+Enter');
        } else {
          await page.locator('.quote-editor-send').click();
        }
        await page.locator('.user-bubble.pending .user-quote-item').first().waitFor();
        await inlineInput.waitFor({ state: 'detached' });

        assert.equal(sentPayloads.length, 1);
        assert.equal(
          sentPayloads[0].text,
          '> живёт в памяти сервера\n\nСохраняй на диск\n\n> Стриминговый фрагмент\n\nРаскрой этот пункт подробнее',
        );
        assert.equal(await page.locator('.quote-editor-input').count(), 0);
        assert.equal(await page.locator('.composer-quote').count(), 0);
        assert.equal(await page.locator('.user-bubble.pending .user-quote-item').count(), 2);
        assert.equal(await page.locator('.user-bubble.pending .user-quote-comment').nth(0).innerText(), 'Сохраняй на диск');
        assert.equal(await page.locator('.user-bubble.pending .user-quote-comment').nth(1).innerText(), 'Раскрой этот пункт подробнее');

        assert.deepEqual(errors, []);
        assert.ok(
          await page.locator('body').evaluate((el: HTMLElement) => el.scrollWidth <= innerWidth),
          'layout fits within viewport width',
        );
      } finally {
        await page.close();
      }
    });
  }
});
