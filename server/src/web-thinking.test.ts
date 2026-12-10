import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('activity only offers readable reasoning and keeps tool details available', { skip: !playwright || !executablePath }, async (t) => {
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

  for (const mobile of [true, false]) await t.test(mobile ? 'mobile' : 'desktop', async () => {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.route(`${origin}/`, (route: any) => route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles.css">
      <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root"></div><script type="module">
        import React from '/node_modules/.vite/deps/react.js';import D from '/node_modules/.vite/deps/react-dom_client.js';
        import {ActivityGroup} from '/src/components/ActivityGroup.tsx';import {MessageRow} from '/src/components/MessageRow.tsx';
        import {buildRows} from '/src/lib/chatRows.ts';
        function Fixture(){const [items,setItems]=React.useState([]);const [open,setOpen]=React.useState(false);const [running,setRunning]=React.useState(false);window.setItems=setItems;window.setOpen=setOpen;window.setRunning=setRunning;
          return buildRows(items).map(row=>{const props={key:row.key,sessionId:'test',results:new Map(),resultsVersion:0,running};
            return row.kind==='group'?React.createElement(ActivityGroup,{...props,items:row.items,showHead:row.prev?.kind!=='assistant',open,onToggle:()=>setOpen(!open)}):
              React.createElement(MessageRow,{...props,item:row.item,prevKind:row.prev?.kind});});}
        D.createRoot(document.getElementById('root')).render(React.createElement(Fixture));
      </script>` }));
    try {
      await page.goto(origin);
      await page.waitForFunction(() => typeof (window as any).setItems === 'function');
      const item = (blocks: any[], extra: Record<string, unknown> = {}) => ({ seq: 0, uuid: 'reasoning', kind: 'assistant', blocks, ...extra });
      const setItems = (items: any[]) => page.evaluate((value: any[]) => (window as any).setItems(value), items);
      const setOpen = (value: boolean) => page.evaluate((v: boolean) => (window as any).setOpen(v), value);
      const setRunning = (value: boolean) => page.evaluate((v: boolean) => (window as any).setRunning(v), value);
      const tool = { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/tmp/example.txt' } };
      await setItems([item([{ type: 'thinking', text: ' \n ' }, tool])]);
      await page.getByRole('button', { name: '1 чтение', exact: true }).waitFor();
      await page.locator('.activity-head').click();
      await page.locator('.tool-head').waitFor();
      assert.equal(await page.locator('.thinking-head').count(), 0);
      await setItems([item([{ type: 'thinking', text: 'Readable thought' }])]);
      await page.getByRole('button', { name: 'Размышлял', exact: true }).waitFor();
      await page.locator('.thinking-head').click();
      await page.locator('.thinking-body').getByText('Readable thought', { exact: true }).waitFor();
      for (const text of [undefined, '', ' \n\t ']) {
        await setItems([item([{ type: 'thinking', text }]), { seq: 1, uuid: 'answer', kind: 'assistant', blocks: [{ type: 'text', text: 'Answer' }] }]);
        await page.locator('.md').getByText('Answer', { exact: true }).waitFor();
        assert.equal(await page.locator('.activity-head').count(), 0);
        assert.equal(await page.locator('.assistant-head').count(), 1);
      }
      // Live streaming thinking and terminal output expand on click and collapse cleanly.
      await setOpen(false);
      await setRunning(true);
      await setItems([
        item([{ type: 'thinking', text: 'Inspecting workspace' }], { uuid: 'live-t', itemId: 'live-t', streaming: true }),
        item([{ type: 'tool_use', id: 'cmd-live', name: 'Bash', input: { command: 'npm test' }, liveOutput: 'PASS 42 tests\n', status: 'in_progress' }], { seq: 1, uuid: 'live-c', itemId: 'cmd-live', streaming: true }),
      ]);
      await page.locator('.activity-current').getByText('Bash: npm test').waitFor();
      await page.locator('.activity-head').click();
      await page.locator('.thinking-body').getByText('Inspecting workspace').waitFor();
      await page.locator('.live-output').getByText('PASS 42 tests').waitFor();
      await page.locator('.activity-head').click();
      assert.equal(await page.locator('.activity-body').count(), 0);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
