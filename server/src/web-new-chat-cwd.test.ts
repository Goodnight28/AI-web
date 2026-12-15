import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Real UI with intercepted APIs; no production chats or credentials.
const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;

test('project plus switches the folder in an already open new chat', { skip: !playwright || !executablePath }, async (t) => {
  const web = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const vite = await createServer({ root: web, server: { host: '127.0.0.1', port: 0, proxy: {} } });
  await vite.listen();
  t.after(() => vite.close());
  const address = vite.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  for (const start of ['/', '/new']) for (const mobile of [false, true]) await t.test(`${start} ${mobile ? 'mobile' : 'desktop'}`, async () => {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.routeWebSocket('**/api/ws', () => {});
    await page.route('**/api/**', (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/auth/status') return route.fulfill({ json: { authenticated: true, configured: true } });
      if (url.pathname === '/api/bootstrap') return route.fulfill({ json: {
        home: '/tmp', defaults: { modelSettings: {}, subscription: true }, lastUsed: { cwd: '/tmp/alpha' },
        models: [{ value: 'haiku', displayName: 'Haiku', description: '' }], efforts: [], modes: ['bypassPermissions'],
        projects: ['/tmp/alpha', '/tmp/beta'], activity: {}, rateLimits: null, telegram: false,
      } });
      if (url.pathname === '/api/git/branches') {
        const name = url.searchParams.get('cwd')?.split('/').pop();
        return route.fulfill({ json: {
          isRepo: true, hasCommits: true, defaultBranch: 'refs/heads/main',
          branches: [
            { ref: 'refs/heads/main', name: 'main', kind: 'local' },
            { ref: 'refs/remotes/origin/' + name, name: 'origin/' + name, kind: 'remote' },
          ],
        } });
      }
      if (url.pathname === '/api/sessions' && route.request().method() === 'POST') {
        return route.fulfill({ status: 409, json: { error: 'Test request intercepted', scope: 'worktree' } });
      }
      if (url.pathname === '/api/sessions') return route.fulfill({ json: { activity: {}, sessions: ['alpha', 'beta'].map((name, i) => ({
        id: `11111111-1111-4111-8111-11111111111${i}`, cwd: `/tmp/${name}`, projectDir: `/tmp/${name}`,
        title: name, titleSource: 'user', createdAt: i + 1, updatedAt: i + 1, prompts: 1, cost: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, size: 0, archived: false, live: null,
      })) } });
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + start);
      const cwd = page.locator('#new-chat-cwd');
      await page.waitForFunction(() => (document.querySelector('#new-chat-cwd') as HTMLInputElement)?.value === '/tmp/alpha');
      const draft = page.locator('textarea');
      await draft.fill('Keep this unfinished message');
      await page.locator('.worktree-choice .switch').click();
      const base = page.locator('#new-chat-base-branch');
      await base.selectOption('refs/remotes/origin/alpha');
      for (const folder of ['beta', 'alpha', 'beta']) {
        if (mobile) await page.getByRole('button', { name: 'Меню', exact: true }).click();
        const group = page.locator('.group-row').filter({ has: page.locator('.group-name', { hasText: folder }) });
        if (!mobile) await group.hover();
        await group.getByRole('button', { name: 'Новый чат в этой папке', exact: true }).click();
        await page.waitForFunction((expected: string) => (document.querySelector('#new-chat-cwd') as HTMLInputElement)?.value === expected, `/tmp/${folder}`);
        await page.waitForFunction((name: string) => {
          const s = document.querySelector<HTMLSelectElement>('#new-chat-base-branch');
          return s?.value === 'refs/heads/main' && s.options[1]?.value === 'refs/remotes/origin/' + name;
        }, folder);
        await base.selectOption('refs/remotes/origin/' + folder);
        assert.equal(await cwd.inputValue(), `/tmp/${folder}`);
        assert.equal(await draft.inputValue(), 'Keep this unfinished message');
        assert.equal(new URL(page.url()).pathname, '/new');
        if (mobile) assert.equal(await page.locator('.shell.drawer-open').count(), 0);
      }
      // A plain new-chat click must not consume an old project hand-off again.
      await cwd.fill('/tmp/manual');
      if (mobile) await page.getByRole('button', { name: 'Меню', exact: true }).click();
      await page.locator('.new-chat-row .new-chat').click();
      assert.equal(await cwd.inputValue(), '/tmp/manual');
      await base.selectOption('refs/remotes/origin/manual');
      const sent = page.waitForRequest((req: any) => req.method() === 'POST' && req.url().endsWith('/api/sessions'));
      await page.getByRole('button', { name: 'Отправить', exact: true }).click();
      const body = (await sent).postDataJSON();
      assert.equal(body.cwd, '/tmp/manual');
      assert.equal(body.worktree.baseBranch, 'refs/remotes/origin/manual');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
});
