import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const playwright = process.env.CW_PLAYWRIGHT_MODULE;
const executablePath = process.env.CW_BROWSER_EXECUTABLE;
test('chat image stays in the conversation and closes with the button, Escape or backdrop', {
  skip: !playwright || !executablePath,
}, async t => {
  const root = path.resolve(import.meta.dirname, '../../web');
  const requireWeb = createRequire(path.join(root, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { chromium } = await import(pathToFileURL(playwright!).href);
  const vite = await createServer({
    root, configFile: false, server: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'image-fixture',
      resolveId: (id: string) => id === '/image-fixture.js' ? id : null,
      load: (id: string) => id === '/image-fixture.js' ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ChatImage } from '/src/components/ChatImage.tsx';
        import '/src/styles.css';
        createRoot(document.querySelector('main')).render(React.createElement(ChatImage, { src:'/fixture.svg', alt:'Вложение' }));
      ` : null,
    }],
  });
  await vite.listen();
  t.after(() => vite.close());
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  for (const width of [375, 1320]) await t.test(String(width), async () => {
    const page = await browser.newPage({ viewport: { width, height: 720 } });
    page.setDefaultTimeout(5000);
    const url = vite.resolvedUrls.local[0] + 'chat';
    await page.route(url, (route: any) => route.fulfill({ contentType: 'text/html',
      body: '<meta name="viewport" content="width=device-width"><section style="height:600px;overflow:auto"><div style="height:900px"></div><div class="chat-body"><main class="user-images"></main></div><div style="height:900px"></div></section><script type="module" src="/image-fixture.js"></script>' }));
    await page.route('**/fixture.svg', (route: any) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1400"><rect width="100%" height="100%" fill="red"/></svg>' }));
    await page.goto(url);
    const thumb = page.locator('.chat-image-thumb');
    await thumb.waitFor();
    await page.locator('section').evaluate((el: HTMLElement) => { el.scrollTop = 850; });
    for (const how of ['button', 'escape', 'backdrop']) {
      await thumb.click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      const close = page.getByRole('button', { name: 'Закрыть изображение' });
      if (how === 'button') {
        await dialog.locator('img').click();
        await close.click();
      } else if (how === 'escape') await page.keyboard.press('Escape');
      else await page.mouse.click(3, 400);
      await dialog.waitFor({ state: 'detached' });
      assert.equal(page.url(), url);
      assert.equal(await page.locator('section').evaluate((el: HTMLElement) => el.scrollTop), 850);
      assert.ok(await thumb.evaluate((el: HTMLElement) => el === document.activeElement));
    }
    await page.close();
  });
});
