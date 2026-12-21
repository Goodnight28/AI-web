import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppServer } from './appserver.ts';
import { CodexCatalog } from './catalog.ts';
import { CodexTitles } from './titles.ts';

const chat = {
  id: 'chat', name: null, preview: 'Можно поправить открытие чата, чтобы после загрузки он не скакал?',
  cwd: '/tmp/project', createdAt: 1760000000, updatedAt: 1760000100, turns: [],
  parentThreadId: null, ephemeral: false,
};
const model = { value: 'gpt-6-luna', supportedEffortLevels: ['low', 'medium', 'high'] };

async function setup(t: TestContext, opts: { name?: string; status?: string; text?: string; delayMs?: number; timeoutMs?: number; models?: typeof model[]; silent?: boolean; emptyPreview?: boolean; missingLists?: number; failFirstStart?: boolean; retryDelaysMs?: number[] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-titles-'));
  const log = path.join(dir, 'log');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ mode: 'byMethod', handlers: {
    'thread/list': opts.missingLists ? [
      ...Array.from({ length: opts.missingLists }, () => ({ result: { data: [], nextCursor: null } })),
      { result: { data: [chat], nextCursor: null } },
    ] : opts.emptyPreview ? [
      { result: { data: [{ ...chat, preview: '' }], nextCursor: null } },
      { result: { data: [chat], nextCursor: null } },
    ] : { result: { data: [{ ...chat, name: opts.name ?? null }], nextCursor: null } },
    'thread/start': opts.failFirstStart ? [
      { error: { code: -32000, message: 'Temporarily unavailable' } },
      { result: { thread: { id: 'title-job', ephemeral: true } } },
    ] : { result: { thread: { id: 'title-job', ephemeral: true } } },
    'turn/start': { result: { turn: { id: 'title-turn' } }, emit: opts.silent ? [] : [
      { method: 'item/completed', delayMs: opts.delayMs ?? 0, params: { threadId: 'title-job', turnId: 'title-turn', item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: opts.text ?? '{"title":"Исправление прокрутки чата"}' } } },
      { method: 'turn/completed', params: { threadId: 'title-job', turn: { id: 'title-turn', status: opts.status ?? 'completed' } } },
    ] },
    'turn/interrupt': { result: {} },
    'thread/unsubscribe': { result: { status: 'unsubscribed' } },
    'thread/name/set': { result: {} },
    'test/firstMessage': { result: {}, emit: [
      { method: 'item/started', params: { threadId: 'chat', turnId: 'main-turn', item: { type: 'userMessage', id: 'user-1', content: [{ type: 'text', text: 'Исправь скачок чата при открытии' }, { type: 'image', url: 'data:image/png;base64,test' }] } } },
    ] },
    'test/hiddenMessages': { result: {}, emit: ['child', 'temporary'].flatMap((id) => [
      { method: 'thread/started', params: { thread: { ...chat, id, parentThreadId: id === 'child' ? 'chat' : null, ephemeral: id === 'temporary' } } },
      { method: 'item/started', params: { threadId: id, item: { type: 'userMessage', content: [{ type: 'text', text: 'Internal task' }] } } },
    ]) },
  } }));
  const server = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [path.join(import.meta.dirname, 'fake-appserver.ts'), scenario], env: { FAKE_APPSERVER_LOG: log }, requestTimeoutMs: 1000 });
  await server.start();
  const catalog = new CodexCatalog(() => server);
  t.after(() => { titles.stop(); catalog.stop(); server.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await catalog.refresh();
  const named: Array<[string, string]> = [];
  const titles = new CodexTitles(() => server, catalog, async () => opts.models ?? [model], opts.timeoutMs ?? 1000, opts.retryDelaysMs ?? [0, 5, 10], (id, title) => named.push([id, title]));
  const sent = (method: string) => fs.readFileSync(log, 'utf8').trim().split('\n').map((x) => JSON.parse(x)).filter((x) => x.method === method);
  return { server, catalog, titles, sent, named };
}

test('Luna high names an unnamed chat from its first prompt once, even when a later message triggers naming', async (t) => {
  const s = await setup(t);
  await Promise.all([s.titles.maybeName('chat', 'Теперь добавь кнопку поиска'), s.titles.maybeName('chat', 'Повторное событие')]);
  assert.equal(s.catalog.get('chat')?.title, 'Исправление прокрутки чата');
  assert.deepEqual(s.named, [['chat', 'Исправление прокрутки чата']]);
  assert.equal(s.sent('thread/start').length, 1);
  const start = s.sent('thread/start')[0].params;
  assert.equal(start.ephemeral, true);
  assert.equal(start.model, 'gpt-6-luna');
  const turn = s.sent('turn/start')[0].params;
  assert.equal(turn.threadId, 'title-job');
  assert.equal(turn.effort, 'high');
  assert.equal(turn.serviceTierForTurn, 'default');
  assert.ok(turn.input[0].text.includes(chat.preview));
  assert.deepEqual(JSON.parse(turn.input[0].text), { user: chat.preview });
  assert.equal(s.sent('thread/unsubscribe')[0].params.threadId, 'title-job');
  await s.titles.maybeName('chat', 'Следующий ответ');
  assert.equal(s.sent('thread/start').length, 1);
});

test('the first user message starts naming while the main reply is still running', async (t) => {
  const s = await setup(t, { emptyPreview: true });
  s.titles.sync();
  await s.server.request('test/firstMessage');
  await waitFor(() => s.catalog.get('chat')?.title === 'Исправление прокрутки чата');
  const turn = s.sent('turn/start');
  assert.equal(turn.length, 1);
  assert.equal(turn[0].params.threadId, 'title-job');
  assert.deepEqual(JSON.parse(turn[0].params.input[0].text), { user: 'Исправь скачок чата при открытии' });
});

test('an unnamed chat can be named before its preview is written', async (t) => {
  const s = await setup(t, { emptyPreview: true });
  await s.titles.maybeName('chat', 'Исправь скачок чата при открытии');
  assert.equal(s.catalog.get('chat')?.title, 'Исправление прокрутки чата');
  assert.deepEqual(s.named, [['chat', 'Исправление прокрутки чата']]);
});

test('a first message missed by the catalog is named after delayed refreshes without another user message', async (t) => {
  const s = await setup(t, { missingLists: 3 });
  s.titles.sync();
  await s.server.request('test/firstMessage');
  await waitFor(() => s.catalog.get('chat')?.title === 'Исправление прокрутки чата');
  assert.deepEqual(JSON.parse(s.sent('turn/start')[0].params.input[0].text), { user: chat.preview });
  assert.equal(s.sent('thread/start').length, 1);
});

test('a transient generation error is retried automatically', async (t) => {
  const s = await setup(t, { failFirstStart: true });
  await s.titles.maybeName('chat', chat.preview);
  assert.equal(s.catalog.get('chat')?.title, 'Исправление прокрутки чата');
  assert.deepEqual(s.named, [['chat', 'Исправление прокрутки чата']]);
  assert.equal(s.sent('thread/start').length, 2);
});

test('permanent failures stop after the retry budget even if another user message arrives', async (t) => {
  const s = await setup(t, { status: 'failed' });
  await s.titles.maybeName('chat', chat.preview);
  await s.titles.maybeName('chat', 'Следующее сообщение');
  assert.equal(s.catalog.get('chat')?.titleSource, 'prompt');
  assert.equal(s.sent('thread/start').length, 3);
});

test('a manual rename during the initial delay prevents generation', async (t) => {
  const s = await setup(t, { retryDelaysMs: [100, 5, 10] });
  const work = s.titles.maybeName('chat', chat.preview);
  await s.catalog.rename('chat', 'Название пользователя');
  await work;
  assert.equal(s.catalog.get('chat')?.title, 'Название пользователя');
  assert.equal(s.sent('thread/start').length, 0);
});

test('shutdown cancels delayed attempts before any model request', async (t) => {
  const s = await setup(t, { retryDelaysMs: [100, 5, 10] });
  const work = s.titles.maybeName('chat', chat.preview);
  await new Promise((resolve) => setTimeout(resolve, 10));
  s.titles.stop();
  await work;
  assert.equal(s.sent('thread/start').length, 0);
});

test('subagent and temporary messages do not schedule naming retries', async (t) => {
  const s = await setup(t);
  s.titles.sync();
  await s.server.request('test/hiddenMessages');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s.sent('thread/list').length, 1);
  assert.equal(s.sent('thread/start').length, 0);
});

test('manual titles and unavailable Luna high skip inference', async (t) => {
  for (const opts of [{ name: 'Моё название' }, { models: [] }, { models: [{ ...model, supportedEffortLevels: ['low', 'medium'] }] }]) {
    const s = await setup(t, opts);
    await s.titles.maybeName('chat', 'Ответ');
    assert.equal(s.sent('thread/start').length, 0);
    assert.equal(s.sent('thread/name/set').length, 0);
  }
});

test('a manual rename while Luna is working wins', async (t) => {
  const s = await setup(t, { delayMs: 200 });
  const work = s.titles.maybeName('chat', 'Ответ');
  await waitFor(() => s.sent('turn/start').length > 0);
  await s.catalog.rename('chat', 'Название пользователя');
  await work;
  assert.equal(s.catalog.get('chat')?.title, 'Название пользователя');
  assert.deepEqual(s.named, []);
  assert.equal(s.sent('thread/name/set').length, 1);
});

test('failed or malformed title results preserve the existing preview and release the temporary thread', async (t) => {
  for (const opts of [{ status: 'failed' }, { status: 'interrupted' }, { text: 'Не JSON' }, { text: '{"title":""}' }, { text: JSON.stringify({ title: 'x'.repeat(91) }) }]) {
    const s = await setup(t, opts);
    await s.titles.maybeName('chat', 'Ответ');
    assert.equal(s.catalog.get('chat')?.titleSource, 'prompt');
    assert.equal(s.sent('thread/name/set').length, 0);
    assert.equal(s.sent('thread/unsubscribe').length, 3);
  }
});

test('a stuck title request is interrupted and unloaded', async (t) => {
  const s = await setup(t, { silent: true, timeoutMs: 200 });
  await s.titles.maybeName('chat', 'Ответ');
  assert.equal(s.catalog.get('chat')?.titleSource, 'prompt');
  assert.equal(s.sent('turn/interrupt')[0].params.turnId, 'title-turn');
  assert.equal(s.sent('thread/unsubscribe').length, 3);
});

test('shutdown discards a pending generated title', async (t) => {
  const s = await setup(t, { delayMs: 100 });
  const work = s.titles.maybeName('chat', 'Ответ');
  await waitFor(() => s.sent('turn/start').length > 0);
  s.titles.stop();
  await work;
  assert.equal(s.catalog.get('chat')?.titleSource, 'prompt');
  assert.equal(s.sent('thread/unsubscribe').length, 1);
});

test('versioned gpt-6.x-luna is preferred for chat naming when available', async (t) => {
  const s = await setup(t, {
    models: [
      { value: 'gpt-6.2-luna', supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'gpt-6-luna', supportedEffortLevels: ['low', 'medium', 'high'] },
    ],
  });
  await s.titles.maybeName('chat', 'Проверка новой версии Luna');
  assert.equal(s.sent('thread/start')[0].params.model, 'gpt-6.2-luna');
});

async function waitFor(check: () => boolean) {
  const until = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > until) throw new Error('Timed out waiting for the title request');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
