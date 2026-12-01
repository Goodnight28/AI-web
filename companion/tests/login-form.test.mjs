import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-web-login-test-'));
const dom = new JSDOM('<main id="root"></main>', { url: 'https://fixture.invalid/' });
const originals = new Map();
function global(name, value) {
  if (!originals.has(name)) originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'FormData']) global(name, dom.window[name]);
global('IS_REACT_ACT_ENVIRONMENT', true);
const channels = [];
const NativeMessageChannel = globalThis.MessageChannel;
global('MessageChannel', class extends NativeMessageChannel {
  constructor() { super(); channels.push(this); }
});
const entry = path.join(directory, 'login.mjs');
await build({
  stdin: { contents: `import {createElement,act} from 'react';import {createRoot} from 'react-dom/client';import {Login} from './src/components/Login.tsx';export {act};export function mount(node,onLogin){const root=createRoot(node);root.render(createElement(Login,{onLogin,notConfigured:false}));return root;}`, resolveDir: path.resolve(import.meta.dirname, '../../web'), loader: 'tsx' },
  outfile: entry, bundle: true, platform: 'node', format: 'esm', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"development"' },
});
const { act, mount } = await import(pathToFileURL(entry).href);
after(async () => {
  dom.window.close();
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
  await fs.rm(directory, { recursive: true, force: true });
});

async function fixture(t, agent = 'AIWebDesktop/2 AIWebSettings/1') {
  Object.defineProperty(dom.window.navigator, 'userAgent', { configurable: true, value: agent });
  let completed = 0;
  const requests = [];
  global('fetch', async (url, options) => {
    assert.equal(url, '/api/auth/login');
    requests.push(JSON.parse(options.body));
    return Response.json({}, { status: requests.length === 1 && agent === 'failure' ? 400 : 200 });
  });
  let root;
  await act(async () => { root = mount(document.querySelector('#root'), () => completed++); });
  t.after(() => act(() => root.unmount()));
  const form = document.querySelector('form');
  const fill = (values) => {
    // Safari and password managers may set live field values without input/change events.
    for (const [name, value] of Object.entries(values)) form.elements.namedItem(name).value = value;
  };
  const submit = () => act(async () => { form.querySelector('button').click(); });
  return { form, fill, submit, requests, get completed() { return completed; } };
}

test('both desktop generations and embedded settings offer browser sign-in; ordinary browsers use the form', async t => {
  for (const agent of ['AIWebDesktop/1', 'AIWebDesktop/2', 'AIWebDesktop/2 AIWebSettings/1', 'Mozilla/5.0 Safari/605.1.15']) {
    await t.test(agent, async t => {
      const { form } = await fixture(t, agent);
      assert.equal(Boolean(form.querySelector('a[href="/desktop-login/start"]')), agent.includes('AIWebDesktop/'));
      assert.equal(form.elements.username.autocomplete, 'username');
      assert.equal(form.elements.password.autocomplete, 'current-password');
      assert.equal(form.elements.code.autocomplete, 'one-time-code');
    });
  }
});

test('autofilled credentials and 2FA submit actual field values even without React change events', async t => {
  const f = await fixture(t);
  const values = { username: 'test-user', password: ' test-only password ', code: '123456' };
  f.fill(values);
  assert.equal(f.form.checkValidity(), true);
  await f.submit();
  assert.deepEqual(f.requests, [values]);
  assert.equal(f.completed, 1);
});

test('native form validation blocks missing and incomplete autofilled 2FA', async t => {
  const f = await fixture(t);
  f.fill({ username: 'test-user', password: 'test-only password', code: '123' });
  await f.submit();
  assert.equal(f.requests.length, 0);
});

test('a failed attempt clears only 2FA and accepts newly autofilled code on retry', async t => {
  const f = await fixture(t, 'failure');
  f.fill({ username: 'test-user', password: 'test-only password', code: '123456' });
  await f.submit();
  assert.equal(f.completed, 0);
  assert.equal(f.form.elements.code.value, '');
  assert.equal(f.form.elements.username.value, 'test-user');
  assert.equal(f.form.elements.password.value, 'test-only password');
  f.fill({ code: '654321' });
  await f.submit();
  assert.equal(f.requests[1].code, '654321');
  assert.equal(f.completed, 1);
});
