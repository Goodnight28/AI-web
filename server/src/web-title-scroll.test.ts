import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Opt-in browser checks use the same environment as web-mobile-history.test.ts.
const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('long chat titles scroll without changing chat gestures', { skip: !playwright || !executablePath }, async (t) => {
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
  const long = 'Очень длинное название чата, которое нужно полностью прочитать и в шапке, и в боковом списке — последний фрагмент';
  const session = { id, title: long, titleSource: 'custom', cwd: null, projectDir: '', engine: 'claude', createdAt: 1, updatedAt: 1, prompts: 1, cost: 0,
    tokens: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, size: 1, archived: false, live: null };

  for (const mobile of [true, false]) await t.test(mobile ? 'mobile autoplay' : 'desktop hover', async () => {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    if (!mobile) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }] });
    }
    await page.route('**/api/**', (route: any) => {
      const url = new URL(route.request().url());
      return route.fulfill({ json: url.pathname === '/api/sessions'
        ? { sessions: [session, { ...session, id: '22222222-2222-4222-8222-222222222222', title: 'Короткое', createdAt: 0 }], activity: {} }
        : { models: [{ value: 'haiku' }], defaults: {}, home: '/tmp', activity: {} } });
    });
    await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root"></div><script type="module">
        import React from '/node_modules/.vite/deps/react.js'; import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {ChatHeader} from '/src/components/ChatHeader.tsx'; import {Sidebar} from '/src/components/Sidebar.tsx';
        import {loadBootstrap,loadSessions,useStore,patchSession} from '/src/lib/store.ts';
        await Promise.all([loadBootstrap(),loadSessions()]); window.patchTitle=title=>patchSession('${id}',{title});
        function Fixture(){const s=useStore(s=>s.sessions.get('${id}'));const [open,setOpen]=React.useState(true);
          return React.createElement('div',{className:'shell'+(open?' drawer-open':'')},
            React.createElement(Sidebar,{onClose:()=>setOpen(false)}),React.createElement('main',{className:'main'},
              React.createElement(ChatHeader,{id:'${id}',session:s,runner:null,onMenu:()=>setOpen(true),onArchive:()=>{},onRename:async()=>{}})));}
        D.createRoot(document.getElementById('root')).render(React.createElement(Fixture));
      </script>` }));
    try {
      await page.goto(origin);
      await page.locator('.session-title').first().waitFor();
      await page.waitForTimeout(150);
      const animationsFor = (selector: string) => page.evaluate((s: string) => {
        const root = document.querySelector(s)!;
        return document.getAnimations().filter(a => {
          const target = (a.effect as KeyframeEffect)?.target;
          return target instanceof Element && target.matches('.scrolling-title-text') && root.contains(target);
        }).length;
      }, selector);
      for (const selector of ['.chat-title', '.session-title']) {
        if (!mobile) {
          assert.equal(await animationsFor(selector), 0, 'desktop title stays still before hover');
          await page.locator(selector).first().hover();
        }
        await page.waitForTimeout(60);
        assert.equal(await animationsFor(selector), 1, 'an overflowing visible title has a scrolling animation');
        if (!mobile && selector === '.session-title') {
          const geometry = await page.locator(selector).first().evaluate((el: HTMLElement) => ({
            textRight: el.querySelector('.scrolling-title')!.getBoundingClientRect().right,
            actionsLeft: el.closest('.session-row')!.querySelector('.row-actions')!.getBoundingClientRect().left,
          }));
          assert.ok(geometry.textRight <= geometry.actionsLeft + 1, 'row action buttons leave room for the full scrolling title');
        }
        const positions = await page.evaluate((s: string) => {
          const root = document.querySelector(s)!;
          const animation = document.getAnimations().find(a => root.contains((a.effect as KeyframeEffect)?.target))!;
          const text = (animation.effect as KeyframeEffect).target as HTMLElement;
          animation.pause();
          animation.currentTime = 0;
          const initial = text.getBoundingClientRect().left;
          animation.currentTime = 400;
          const waiting = text.getBoundingClientRect().left;
          animation.currentTime = 4000;
          const reading = text.getBoundingClientRect().left;
          animation.currentTime = Number(animation.effect!.getTiming().duration) - 1000;
          const returned = text.getBoundingClientRect().left;
          return { initial, waiting, reading, returned };
        }, selector);
        assert.ok(Math.abs(positions.waiting - positions.initial) < 1, 'playback starts with a reading pause');
        assert.ok(positions.reading < positions.initial - 10, 'title moves after the initial pause');
        assert.ok(Math.abs(positions.returned - positions.initial) < 1, 'title returns to the beginning before repeating');
        if (!mobile) {
          await page.mouse.move(1190, 830);
          await page.waitForTimeout(60);
          assert.equal(await animationsFor(selector), 0, 'leaving the title resets hover playback');
        }
      }
      assert.equal(await animationsFor('[data-drag-key="22222222-2222-4222-8222-222222222222"]'), 0, 'short titles remain still');
      if (mobile) {
        const row = page.locator(`[data-drag-key="${id}"]`);
        const box = await row.boundingBox();
        assert.ok(box);
        const cdp = await page.context().newCDPSession(page);
        const x = box.x + box.width - 35, y = box.y + box.height - 10;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        for (let step = 1; step <= 8; step++) {
          await page.waitForTimeout(20);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - step * 23, y }] });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(300);
        assert.ok((await row.getAttribute('class')).includes('open'), 'swiping still reveals row actions');
        await page.locator('.brand').tap();
        await page.waitForTimeout(250); // Let the existing post-swipe tap suppression expire.
        await row.locator('.session-title').tap();
        assert.equal(new URL(page.url()).pathname, `/s/${id}`, 'tapping a scrolling title still opens its chat');
        await page.getByRole('button', { name: 'Закрыть меню' }).click();
        await page.waitForTimeout(300);
        assert.equal(await animationsFor('.sidebar'), 0, 'the closed sidebar stops playback');
      }
      await page.evaluate(() => (window as any).patchTitle('Короткое'));
      await page.waitForTimeout(100);
      assert.equal(await animationsFor('.chat-title'), 0, 'a renamed short title resets playback');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate((text: string) => (window as any).patchTitle(text), long);
      if (!mobile) await page.locator('.chat-title').hover();
      await page.waitForTimeout(100);
      assert.equal(await animationsFor('.chat-title'), 0, 'reduced motion disables automatic movement');
      await page.locator('.chat-title').click();
      assert.equal(await page.locator('.title-input').inputValue(), long, 'tapping the header still opens rename');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
