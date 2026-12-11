import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('agent browser offers exclusive handoff, returns to viewing, and releases on disconnect or navigation', { skip: !playwright || !executablePath }, async t => {
  const web = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const id = 'eeaaa111-86a6-41f2-be67-102e8eea3ca5';
  const base = `/api/sessions/${id}/browser`;
  // The RFB fixture records exactly which websocket is selected and which client accepts input.
  // Routes and the UI are real; no user chats or production displays are contacted.
  const vite = await createServer({
    root: web, configFile: false, server: { host: '127.0.0.1', port: 0 },
    optimizeDeps: { exclude: ['@novnc/novnc'] },
    plugins: [{
      name: 'agent-browser-fixture', enforce: 'pre',
      resolveId: (id: string) => id === '@novnc/novnc' || id === '/agent-browser-fixture.js' ? '\0' + id : null,
      load: (module: string) => module === '\0@novnc/novnc' ? `
        export default class RFB extends EventTarget {
          constructor(host,url) {
            super(); this.url=url; this.canvas=document.createElement('canvas');this.canvas.tabIndex=0;
            host.append(this.canvas); window.client=this;
            this.canvas.onclick=()=>{ if(!this.viewOnly) window.inputEvents.push('click'); };
            this.canvas.onkeydown=e=>{ if(!this.viewOnly) window.inputEvents.push(e.key); };
            setTimeout(()=>this.dispatchEvent(new Event('connect')),0);
          }
          focus(){this.canvas.focus();}
          disconnect(){this.canvas.remove();this.dispatchEvent(new Event('disconnect'));}
          sendKey(k,code,down){if (!this.viewOnly) window.inputEvents.push(down === undefined ? k : [code,down]);}
        }` : module === '\0/agent-browser-fixture.js' ? `
          import React from 'react'; import {createRoot} from 'react-dom/client';
          import {AgentBrowserView} from '/src/components/AgentBrowserView.tsx'; import '/src/styles.css';
          const root=createRoot(document.querySelector('main'));window.leave=()=>root.unmount();window.inputEvents=[];
          root.render(React.createElement(AgentBrowserView,{ id: ${JSON.stringify(id)}, onMenu(){} }));
        ` : null,
    }],
  });
  await vite.listen(); t.after(() => vite.close());
  const origin = vite.resolvedUrls.local[0];
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());

  for (const width of [390, 1280]) await t.test(String(width), async () => {
    const context = await browser.newContext({ viewport: { width, height: 800 }, isMobile: width < 500, hasTouch: width < 500 });
    const first = await context.newPage(), second = await context.newPage();
    let owner = '', rejectOnce = false, delayNext = false;
    let finishTake: (() => void) | undefined;
    const owners = new Set<string>();
    const releases: string[] = [];
    const errors: string[] = [];
    for (const page of [first, second]) {
      page.setDefaultTimeout(7500);
      page.on('pageerror', (err: Error) => errors.push(err.message));
    }
    await context.route(origin, (r: any) => r.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width"><main style="height:100dvh"></main><script type="module" src="/agent-browser-fixture.js"></script>' }));
    await context.route('**/api/**', async (r: any) => {
      const suffix = new URL(r.request().url()).pathname.slice(base.length);
      const ok = (json: any) => r.fulfill({ json });
      if (!suffix) return ok({ available: true, active: true, control: owner ? 'human' : 'agent' });
      if (suffix === '/connection') return ok({ password: 'viewer' });
      const [, client, action] = /^\/control\/([a-f\d-]{36})\/(take|connection|release)$/.exec(suffix) ?? [];
      if (action === 'take' && rejectOnce) { rejectOnce = false; return r.fulfill({ status: 409, json: { error: 'Уже занято' } }); }
      if (action === 'take' && delayNext) {
        delayNext = false;
        await new Promise<void>(resolve => { finishTake = resolve; });
      }
      if (action === 'take' && !owner) { owner = client; owners.add(owner); return ok({ ok: true }); }
      if (client && client === owner) {
        if (action === 'connection') return ok({ password: 'controller' });
        if (action === 'release') { releases.push(client); owner = ''; return ok({ ok: true }); }
      }
      return r.fulfill({ status: 409, json: { error: 'Нет управления' } });
    });
    try {
      await Promise.all([first.goto(origin), second.goto(origin)]);
      const button = (p: any) => p.getByRole('button', { name: 'Взять управление' });
      const view = (p: any) => p.waitForFunction((b: string) => (window as any).client?.viewOnly && new URL((window as any).client.url).pathname === b + '/ws', base);
      const hasControl = (p: any) => p.getByText('Вы управляете браузером', { exact: true }).waitFor();
      await Promise.all([view(first), view(second)]);
      await first.locator('canvas').click();
      assert.deepEqual(await first.evaluate(() => (window as any).inputEvents), []);
      rejectOnce = true; await button(first).click(); await first.getByText('Уже занято').waitFor();
      await button(first).click(); await hasControl(first);
      const firstOwner = owner;
      assert.equal(await first.evaluate(() => new URL((window as any).client.url).pathname), base + '/control/' + owner + '/ws');
      await second.getByText('Управление в другой вкладке · только просмотр').waitFor();
      assert.equal(await button(second).isDisabled(), true);
      assert.equal(await second.getByRole('button', { name: 'Клавиатура' }).count(), 0);
      await first.locator('canvas').click(); await first.keyboard.press('a');
      await first.getByRole('button', { name: 'Клавиатура' }).click();
      const input = first.getByLabel('Ввод в браузер агента');
      await input.fill('я'); await input.press('Enter');
      assert.deepEqual(await first.evaluate(() => (window as any).inputEvents), [
        'click', 'a', ['ControlLeft', true], ['ShiftLeft', true], 0x55,
        ['ShiftLeft', false], ['ControlLeft', false], ...[...'44f'].map(digit => digit.charCodeAt(0)), 0xff0d, 0xff0d,
      ]);
      assert.equal(await first.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await first.getByRole('button', { name: 'Вернуть управление агенту' }).click();
      await view(first);
      await button(second).click(); await hasControl(second);
      assert.notEqual(firstOwner, owner);
      await second.evaluate(() => (window as any).client.dispatchEvent(new Event('disconnect')));
      await view(second); assert.equal(await second.getByRole('button', { name: 'Клавиатура' }).count(), 0);
      await button(first).click(); await hasControl(first);
      assert.notEqual(owner, firstOwner, 'a stale release cannot match a new control lease in the same tab');
      assert.equal(await first.evaluate(async (url: string) => (await fetch(url, { method: 'POST' })).status, base + '/control/' + firstOwner + '/release'), 409);
      await first.evaluate(() => (window as any).leave());
      await t.waitFor(() => assert.equal(owner, ''));
      assert.equal(owners.size, 3);
      assert.equal(releases.length, 3);
      delayNext = true;
      await button(second).click();
      await t.waitFor(() => assert.ok(finishTake));
      const earlyRelease = second.waitForResponse((response: any) => response.url().endsWith('/release'));
      await second.evaluate(() => (window as any).leave());
      await earlyRelease;
      finishTake!();
      await t.waitFor(() => assert.equal(releases.length, 4));
      assert.equal(owner, '', 'late success after unmount releases that lease');
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
});
