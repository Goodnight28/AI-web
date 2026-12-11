import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { currentStep, generateTotpSecret, hashPassword, totpAt } from '../src/crypto.ts';
import { createBrowserRuntime } from '../src/login-browser-runtime.ts';

// Linux, as an unprivileged user, after building web/dist. Point the variable to the
// installed runtime.json; only its binary paths are copied, never existing profiles.
const configFile = process.env.CW_BROWSER_RUNTIME_JSON;
const server = path.resolve(import.meta.dirname, '..');
async function until(label: string, check: () => Promise<unknown>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(120);
  }
  assert.fail(label);
}

test('a human can click and type in the chat browser, return the same page, and safely disconnect', {
  skip: !configFile || process.platform !== 'linux', timeout: 100_000,
}, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aiweb-control-test-'));
  const config = path.join(temp, 'config'), data = path.join(temp, 'data'), claude = path.join(temp, 'claude');
  const runtime = path.join(data, 'login-browser'), project = path.join(claude, 'projects', '-tmp-handoff');
  const chat = randomUUID(), username = 'fixture', password = randomUUID(), secret = generateTotpSecret();
  const env = { HOME: temp, PATH: process.env.PATH, LANG: 'C.UTF-8', NODE_ENV: 'production',
    CLAUDE_WEB_CONFIG_DIR: config, CLAUDE_WEB_DATA_DIR: data, CLAUDE_CONFIG_DIR: claude,
    XDG_CONFIG_HOME: path.join(temp, 'xdg-config'), XDG_DATA_HOME: path.join(temp, 'xdg-data'), CODEX_HOME: path.join(temp, 'codex') };
  const page = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<textarea id="field" style="position:fixed;inset:0;width:100%;height:100%" onclick="window.clicks++"></textarea><script>window.clicks=0</script>');
  });
  const control = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['src/cli.ts', 'browser', ...args], { cwd: server, env });
    return JSON.parse(stdout);
  };
  const checkField = async () => (await control('cdp', chat, 'Runtime.evaluate', JSON.stringify({
    expression: '({url:location.href, clicks:window.clicks, text:field.value})',
  }))).result.value;
  let child: ReturnType<typeof spawn> | undefined;
  let viewer: Awaited<ReturnType<typeof createBrowserRuntime>> | undefined;
  try {
    await Promise.all([config, runtime, project].map(p => fs.mkdir(p, { recursive: true })));
    await fs.copyFile(configFile!, path.join(runtime, 'runtime.json'));
    await fs.writeFile(path.join(project, chat + '.jsonl'), JSON.stringify({ type: 'user', sessionId: chat, cwd: temp,
      timestamp: new Date().toISOString(), message: { role: 'user', content: 'Browser control test' } }) + '\n');
    page.listen(0, '127.0.0.1'); await once(page, 'listening');
    const targetUrl = 'http://127.0.0.1:' + (page.address() as AddressInfo).port + '/form';
    const probe = http.createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(r => probe.close(() => r()));
    const origin = 'http://127.0.0.1:' + port;
    await fs.writeFile(path.join(config, 'config.json'), JSON.stringify({ port, host: '127.0.0.1', disableIpAllowlist: true, publicOrigins: [origin] }));
    await fs.writeFile(path.join(config, 'auth.json'), JSON.stringify({ username, passwordHash: await hashPassword(password), totpSecret: secret }), { mode: 0o600 });
    child = spawn(process.execPath, ['src/index.ts'], { cwd: server, env, stdio: 'ignore' });
    await until('isolated app did not start', async () => (await fetch(origin + '/api/auth/status').catch(() => undefined))?.ok);
    await control('open', chat, targetUrl);
    viewer = await createBrowserRuntime({ width: 1440, height: 1000 }, { dir: runtime, agent: true });
    await viewer.open(origin);
    const cdp = viewer.devtools!;
    const { targetInfos } = await cdp('Target.getTargets');
    const { sessionId } = await cdp('Target.attachToTarget', { targetId: (targetInfos as { type: string; targetId: string }[]).find(t => t.type === 'page')!.targetId, flatten: true });
    const run = (method: string, params: Record<string, unknown>) => cdp(method, params, sessionId as string);
    const js = async (expression: string) => {
      const r = await run('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      assert.equal(r.exceptionDetails, undefined, 'viewer script failed');
      return (r.result as { value: any }).value;
    };
    await run('Page.navigate', { url: origin });
    await until('isolated login page did not load', async () => await js('location.origin') === origin);
    const credentials = JSON.stringify({ username, password, code: totpAt(secret, currentStep()) });
    assert.equal(await js(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json','x-cw':'1'},body:JSON.stringify(${credentials})}).then(r=>r.status)`), 200);
    await run('Page.navigate', { url: origin + '/s/' + chat + '/browser' });
    const ready = (manual: boolean) => until('viewer did not connect (' + (manual ? 'manual' : 'watch') + ')', async () =>
      await js(`document.querySelector('canvas')?.width >= 1000 && document.body.innerText.includes(${JSON.stringify(manual ? 'Вы управляете браузером' : 'только просмотр')})`));
    const button = (label: string) => js(`[...document.querySelectorAll('button')].find(b=>!b.disabled && b.textContent.trim()===${JSON.stringify(label)})?.click()`);
    const interact = async (key: string) => {
      const { x, y } = await js('(()=>{ const c=document.querySelector("canvas").getBoundingClientRect();return {x:c.x+c.width/2,y:c.y+c.height/2} })()');
      for (const type of ['mousePressed', 'mouseReleased']) await run('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      for (const type of ['keyDown', 'keyUp']) await run('Input.dispatchKeyEvent', { type, key, code: 'Key' + key.toUpperCase(),
        windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), ...(type === 'keyDown' ? { text: key } : {}) });
      await sleep(250);
    };
    await ready(false);
    await interact('v');
    assert.deepEqual(await checkField(), { url: targetUrl, clicks: 0, text: '' });
    await button('Взять управление'); await ready(true);
    await assert.rejects(control('cdp', chat, 'Page.reload'), /управл/i);
    await interact('h');
    await button('Клавиатура');
    await until('text input did not receive focus', async () => await js('document.activeElement?.getAttribute("aria-label") === "Ввод в браузер агента"'));
    await run('Input.insertText', { text: 'Привет, é🙂' });
    await sleep(250);
    await button('Вернуть управление агенту'); await ready(false);
    assert.deepEqual(await checkField(), { url: targetUrl, clicks: 1, text: 'hПривет, é🙂' });
    await interact('v');
    assert.deepEqual(await checkField(), { url: targetUrl, clicks: 1, text: 'hПривет, é🙂' });
    await control('cdp', chat, 'Input.insertText', JSON.stringify({ text: 'i' }));
    assert.equal((await checkField()).text, 'hПривет, é🙂i');
    await control('cdp', chat, 'Runtime.evaluate', JSON.stringify({
      expression: `document.body.innerHTML='<a href="/next" target="_blank" style="position:fixed;inset:0">Next page</a>'`,
    }));
    await button('Взять управление'); await ready(true);
    await interact('j'); // follow the link in Chromium, opening another foreground tab
    await button('Вернуть управление агенту'); await ready(false);
    assert.equal((await checkField()).url, targetUrl.replace('/form', '/next'));
    await button('Взять управление'); await ready(true);
    await viewer.close(); viewer = undefined;
    await until('agent did not regain control after disconnect', async () => (await checkField().catch(() => undefined))?.url === targetUrl.replace('/form', '/next'));
  } finally {
    await viewer?.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit'); child.kill('SIGTERM'); await done;
    }
    page.closeAllConnections(); if (page.listening) await new Promise<void>(r => page.close(() => r()));
    await fs.rm(temp, { recursive: true, force: true });
  }
});
