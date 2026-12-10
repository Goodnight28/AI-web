import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoginBrowser, LoginBrowserError } from './login-browser.ts';

const deferred = <T = void>() => {
  let resolve!: (v: T) => void; let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
function setup(timeoutMs = 60_000) {
  const done = deferred();
  const seen = { opened: [] as string[], closed: 0, canceled: 0, started: 0 };
  const runtime = { readClipboard: async () => '', port: 5909, password: 'testpass', open: async (url: string) => { seen.opened.push(url); }, close: async () => { seen.closed++; } };
  const providers = {
    claude: { begin: async (open: (url: string) => Promise<void>) => { seen.started++; await open('https://claude.ai/test'); return { done: done.promise, cancel: async () => { seen.canceled++; } }; } },
    codex: { begin: async (open: (url: string) => Promise<void>) => { seen.started++; await open('https://auth.openai.com/test'); return { done: done.promise, cancel: async () => { seen.canceled++; } }; } },
    gemini: { begin: async (open: (url: string) => Promise<void>) => { seen.started++; await open('https://accounts.google.com/o/oauth2/v2/auth'); return { done: done.promise, cancel: async () => { seen.canceled++; } }; } },
  };
  const manager = new LoginBrowser({ createRuntime: async () => runtime, providers, timeoutMs });
  return { manager, seen, done, runtime, providers };
}
const tick = () => new Promise((r) => setImmediate(r));

test('one login at a time; ownership protects status, connection and cancel', async () => {
  const { manager, seen } = setup();
  try {
    const s = await manager.start('codex', 'owner', { width: 390, height: 650 });
    assert.equal(s.state, 'pending');
    assert.equal(s.provider, 'codex');
    assert.deepEqual(seen.opened, ['https://auth.openai.com/test']);
    assert.deepEqual(manager.connection(s.id, 'owner'), { port: 5909, password: 'testpass' });
    assert.throws(() => manager.status(s.id, 'other'), /не найден/);
    assert.throws(() => manager.connection(s.id, 'other'), /не найден/);
    await assert.rejects(manager.cancel(s.id, 'other'), /не найден/);
    await assert.rejects(manager.start('codex', 'other', { width: 390, height: 650 }), /Уже выполняется/);
    await manager.cancel(s.id, 'owner');
    assert.equal(manager.status(s.id, 'owner').state, 'canceled');
    assert.equal(seen.canceled, 1); assert.equal(seen.closed, 1);
    assert.throws(() => manager.connection(s.id, 'owner'), /завершён/);
  } finally { await manager.stop(); }
});

test('provider success is authoritative and releases temporary runtime', async () => {
  const { manager, seen, done } = setup();
  const s = await manager.start('codex', 'owner', { width: 900, height: 700 });
  done.resolve(); await tick(); await tick();
  assert.equal(manager.status(s.id, 'owner').state, 'success');
  assert.equal(seen.closed, 1); assert.equal(seen.canceled, 0);
  await manager.stop();
});

test('canceling Gemini during provider startup aborts the pending request before Google can open', async () => {
  const started = deferred(), { runtime, seen, providers } = setup();
  const manager = new LoginBrowser({ createRuntime: async () => runtime, providers: {
    ...providers, gemini: { async begin(open, signal) {
      started.resolve();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      await open('https://accounts.google.com/o/oauth2/v2/auth');
      throw new Error('an aborted browser should never open');
    } },
  } });
  try {
    const login = manager.start('gemini', 'owner', { width: 390, height: 650 });
    await started.promise;
    assert.equal(manager.isLoggingIn('gemini'), true);
    await manager.cancel(manager.current('owner')!.id, 'owner');
    assert.equal((await login).state, 'canceled');
    assert.equal(seen.closed, 1);
    assert.deepEqual(seen.opened, []);
    assert.equal(manager.isLoggingIn('gemini'), false);
  } finally { await manager.stop(); }
});

test('revoking the web session closes Gemini and keeps the slot until the CLI has stopped', async (t) => {
  const cleanup = deferred();
  const { runtime, providers } = setup();
  const manager = new LoginBrowser({ createRuntime: async () => runtime, isAlive: () => false, timeoutMs: 30, providers: {
    ...providers, gemini: { async begin() { return { done: new Promise<void>(() => {}), cancel: () => cleanup.promise }; } },
  } });
  try {
    const login = await manager.start('gemini', 'owner', { width: 390, height: 650 });
    await t.waitFor(() => assert.equal(manager.status(login.id, 'owner').state, 'canceled'));
    assert.equal(manager.isLoggingIn('gemini'), true);
    await assert.rejects(manager.start('codex', 'other', { width: 390, height: 650 }), /Уже выполняется/);
    cleanup.resolve();
    await t.waitFor(() => assert.equal(manager.isLoggingIn('gemini'), false));
  } finally { cleanup.resolve(); await manager.stop(); }
});

test('failures never expose provider messages containing secrets', async () => {
  const { manager, seen, done } = setup();
  const s = await manager.start('codex', 'owner', { width: 900, height: 700 });
  done.reject(new Error('password=DO-NOT-EXPOSE https://secret/callback')); await tick(); await tick();
  const status = manager.status(s.id, 'owner');
  assert.equal(status.state, 'failed');
  assert.equal(JSON.stringify(status).includes('DO-NOT-EXPOSE'), false);
  assert.equal(seen.closed, 1); assert.equal(seen.canceled, 1);
  await manager.stop();
});

test('shutdown during runtime startup closes it later and never starts provider', async () => {
  const wait = deferred<any>(); const { seen, runtime, providers } = setup();
  const manager = new LoginBrowser({ createRuntime: () => wait.promise, providers });
  const start = manager.start('codex', 'owner', { width: 390, height: 650 });
  await manager.stop(); wait.resolve(runtime);
  const s = await start;
  assert.equal(s.state, 'canceled'); assert.equal(seen.started, 0); assert.equal(seen.closed, 1);
});

test('expiry cancels a pending login and frees the slot', async () => {
  const { manager, seen } = setup(15);
  const s = await manager.start('codex', 'owner', { width: 390, height: 650 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(manager.status(s.id, 'owner').state, 'failed');
  assert.equal(seen.canceled, 1); assert.equal(seen.closed, 1);
  const next = await manager.start('codex', 'owner', { width: 390, height: 650 });
  assert.equal(next.state, 'pending');
  await manager.stop();
});

test('failed runtime startup frees slot; viewport is bounded', async () => {
  let size: unknown; let attempts = 0;
  const { runtime, providers } = setup();
  const manager = new LoginBrowser({ createRuntime: async (s) => { size = s; if (!attempts++) throw new Error('private path'); return runtime; }, providers });
  await assert.rejects(manager.start('codex', 'owner', { width: 1, height: 100_000 }), /браузер/);
  const s = await manager.start('codex', 'owner', { width: 1, height: 100_000, devicePixelRatio: 2 });
  assert.deepEqual(size, { width: 360, height: 1200, devicePixelRatio: 2 });
  assert.equal(s.state, 'pending');
  await manager.stop();
});

test('a lost start response can be recovered by its owner, including cancellation before runtime is ready', async () => {
  const wait = deferred<any>(); const { seen, runtime, providers } = setup();
  const manager = new LoginBrowser({ createRuntime: () => wait.promise, providers });
  const first = manager.start('codex', 'owner', { width: 390, height: 650 }, 'request-1');
  const current = manager.current('owner')!;
  assert.equal(current.state, 'starting'); assert.equal(current.requestId, 'request-1');
  assert.equal(manager.current('other'), undefined);
  const retry = await manager.start('codex', 'owner', { width: 390, height: 650 }, 'request-1');
  assert.equal(retry.id, current.id);
  await manager.cancel(current.id, 'owner'); wait.resolve(runtime);
  assert.equal((await first).state, 'canceled');
  assert.equal(seen.closed, 1); assert.equal(seen.started, 0);
  assert.equal(manager.current('owner'), undefined);
  await manager.stop();
});

test('Claude opens only in the remote desktop and only exposes safe login failures', async () => {
  for (const failure of [new Error('secret callback'), new LoginBrowserError(502, 'Получите новый код')]) {
    const { manager, seen, done } = setup();
    try {
      const login = await manager.start('claude', 'owner', { width: 390, height: 650 });
      assert.equal(login.state, 'pending');
      done.reject(failure);
      await tick();
      const status = manager.status(login.id, 'owner');
      assert.equal(status.state, 'failed');
      assert.equal(status.error, failure instanceof LoginBrowserError ? failure.message : 'Не удалось завершить вход. Попробуйте ещё раз.');
      assert.deepEqual(seen.opened, ['https://claude.ai/test']);
    } finally { await manager.stop(); }
  }
});
