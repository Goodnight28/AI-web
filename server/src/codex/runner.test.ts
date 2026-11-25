import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';
import { AppServer } from './appserver.ts';
import { CodexRunner, permissionToCodex } from './runner.ts';
import type { ChatRunner } from '../engine.ts';

const FAKE = path.join(import.meta.dirname, 'fake-appserver.ts');
const TH = 'th1';

test('codex runner: local image views take a stream block before the following text', async () => {
  const { runner, done } = await setup([startedTurn('t1', 'u1')]);
  try {
    runner.send('Покажи макет', 'u1');
    await up(runner, 'u1');
    note(runner, 'item/started', { turnId: 't1', item: { type: 'imageView', id: 'view1', path: '/tmp/mockup.png' } });
    note(runner, 'item/completed', { turnId: 't1', item: { type: 'imageView', id: 'view1', path: '/tmp/mockup.png' } });
    note(runner, 'item/started', { turnId: 't1', item: { type: 'agentMessage', id: 'a1', text: '' } });
    assert.deepEqual(runner.state.stream?.blocks.map((b) => [b.i, b.type]), [[0, 'image'], [1, 'text']]);
  } finally { done(); }
});

test('codex runner: native image generation appears in the live stream', async () => {
  const { runner, done } = await setup([startedTurn('t1', 'u1')]);
  try {
    runner.send('Нарисуй дерево', 'u1');
    await up(runner, 'u1');
    note(runner, 'item/started', { turnId: 't1', item: { type: 'imageGeneration', id: 'ig1', status: 'in_progress', result: '', revisedPrompt: null, failure: null } });
    assert.equal(runner.state.stream?.blocks.at(-1)?.type, 'image');
  } finally { done(); }
});

test('codex runner: image tool progress keeps the last real message in the stream', async () => {
  const { runner, done } = await setup([startedTurn('t1', 'u1')]);
  try {
    runner.send('Нарисуй дерево', 'u1');
    await up(runner, 'u1');
    note(runner, 'item/started', { turnId: 't1', item: { type: 'mcpToolCall', id: 'gen1', server: 'image_gen', tool: 'imagegen' } });
    note(runner, 'item/mcpToolCall/progress', { turnId: 't1', itemId: 'gen1', message: 'Подготавливает изображение' });
    note(runner, 'item/mcpToolCall/progress', { turnId: 't1', itemId: 'gen1', message: 'Сохраняет результат' });
    assert.equal(runner.state.stream?.blocks.at(-1)?.text, 'Подготавливает изображение\nСохраняет результат\n');
  } finally { done(); }
});

test('codex runner: started commands and searches carry structured input and live output in stream blocks', async () => {
  const { runner, events, done } = await setup([startedTurn('t1', 'u1')]);
  try {
    runner.send('Проверь тесты', 'u1');
    await up(runner, 'u1');
    note(runner, 'item/started', { turnId: 't1', item: { type: 'commandExecution', id: 'cmd1', command: 'npm test' } });
    note(runner, 'item/commandExecution/outputDelta', { turnId: 't1', itemId: 'cmd1', delta: 'running...\n' });
    note(runner, 'item/commandExecution/outputDelta', { turnId: 't1', itemId: 'cmd1', delta: 'PASS\n' });
    note(runner, 'item/started', { turnId: 't1', item: { type: 'webSearch', id: 'ws1', query: 'node test' } });
    const snap = runner.snapshot();
    assert.deepEqual(snap.stream?.blocks[0], { i: 0, itemId: 'cmd1', type: 'tool_use', name: 'Bash', text: 'running...\nPASS\n', input: { command: 'npm test' } });
    assert.deepEqual(snap.stream?.blocks[1], { i: 1, itemId: 'ws1', type: 'tool_use', name: 'WebSearch', text: '', input: { query: 'node test' } });
    const stream = events.filter((e) => e.type === 'stream').flatMap((e) => e.events);
    assert.ok(stream.some((e) => e.k === 'block' && e.itemId === 'cmd1' && e.input?.command === 'npm test'));
  } finally { done(); }
});

const turn = (id: string, status = 'inProgress', extra: object = {}) => ({ id, status, items: [], error: null, durationMs: 5, ...extra });
const ev = (method: string, params: object) => ({ method, params: { threadId: TH, ...params } });
const started = (id: string) => ev('turn/started', { turn: turn(id) });
const completed = (id: string, status = 'completed', extra: object = {}) => ev('turn/completed', { turn: turn(id, status, extra) });
/** С `clientId` фейк после turn/started шлёт userMessage: по снятию inflight тест знает, что настоящее уведомление разобрано. */
const startedTurn = (id: string, clientId?: string) => ({
  expect: { method: 'turn/start' },
  reply: { result: { turn: turn(id) } },
  emit: [started(id), ...(clientId ? [ev('item/started', { turnId: id, item: { type: 'userMessage', id: `um-${id}`, clientId } })] : [])],
});
const up = (r: CodexRunner, uuid: string) => waitFor(() => !r.state.inflight.some((m) => m.uuid === uuid) && r.state.stream, 'настоящий turn/started разобран');
/** Уведомление Codex по треду, поданное раннеру напрямую: порядок и момент задаёт тест, а не таймер. */
const note = (r: CodexRunner, m: string, params: object) => (r as any).onNotification(m, { threadId: TH, ...params });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const capacityError = { message: 'Selected model is at capacity. Please try a different model.', codexErrorInfo: 'serverOverloaded' };
const failCapacity = (r: CodexRunner, id: string, error: object = capacityError) => note(r, 'turn/completed', { turn: turn(id, 'failed', { error }) });
const blockedGoal = { threadId: TH, objective: 'Выполнить задачу', status: 'blocked', tokenBudget: null, tokensUsed: 100, timeUsedSeconds: 10, createdAt: 1, updatedAt: 2 };
async function realWaitFor(cond: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await realDelay(5);
  }
  assert.fail('Codex did not receive the expected turn');
}

for (const how of ['automatic', 'manual', 'message'] as const) test(`codex capacity: ${how} continuation restores a blocked goal`, async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('t1'), {
    expect: { method: 'thread/goal/set', params: { threadId: TH, status: 'active', origin: 'user' } },
    reply: { result: { goal: { ...blockedGoal, status: 'active' } } },
  }]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    note(s.runner, 'thread/goal/updated', { goal: blockedGoal });
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    if (how === 'automatic') t.mock.timers.tick(15_000);
    else if (how === 'manual') assert.equal(s.runner.continueAfterCapacity('t0'), true);
    else s.runner.send('Продолжи');
    await realWaitFor(() => s.runner.state.goal?.status === 'active');
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

for (const status of ['paused', 'budgetLimited', 'usageLimited', 'complete'] as const) test(`codex capacity: continuation keeps ${status} goal unchanged`, async () => {
  const s = await setup([startedTurn('t0'), startedTurn('t1')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    note(s.runner, 'thread/goal/updated', { goal: { ...blockedGoal, status } });
    failCapacity(s.runner, 't0');
    assert.equal(s.runner.continueAfterCapacity('t0'), true);
    await realWaitFor(() => s.runner.state.stream?.msgId === 't1');
    await (s.runner as any).chain;
    assert.equal(s.runner.state.goal?.status, status);
    assert.equal(s.sent('thread/goal/set').length, 0);
  } finally { s.runner.close(); s.done(); }
});

test('codex capacity: six delayed continuations preserve the thread/model and stop without progress', async (t) => {
  const s = await setup(Array.from({ length: 7 }, (_, i) => startedTurn(`t${i}`)), { settings: { model: 'gpt-test', effort: 'high' } });
  try {
    s.runner.send('Выполни задачу');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    for (const [i, seconds] of [15, 30, 60, 120, 240, 480].entries()) {
      failCapacity(s.runner, `t${i}`);
      const retry = (s.runner.state as any).capacityRetry;
      assert.deepEqual(retry, { attempt: i + 1, retryAt: Date.now() + seconds * 1000 });
      assert.equal(s.runner.busy, true, 'keep the chat alive and Stop available while waiting');
      assert.equal(s.turnEnds().length, 0, 'bots and scheduled jobs must not finish during recovery');
      t.mock.timers.tick(seconds * 1000 - 1);
      await realDelay(5);
      assert.equal(s.sent('turn/start').length, i + 1, 'never retry early');
      t.mock.timers.tick(1);
      await realWaitFor(() => s.runner.state.stream?.msgId === `t${i + 1}`);
      const req = s.sent('turn/start').at(-1).params;
      assert.equal(req.threadId, TH);
      assert.equal(req.model, 'gpt-test');
      assert.equal(req.effort, 'high');
      assert.match(req.input[0].text, /Автоматическое продолжение/);
      assert.notEqual(req.input[0].text, 'Выполни задачу', 'continue rather than replay the original task');
    }
    failCapacity(s.runner, 't6');
    assert.equal((s.runner.state as any).capacityRetry, undefined);
    assert.equal(s.runner.busy, false);
    assert.equal(s.runner.state.lastResult?.isError, true);
    assert.equal(s.turnEnds().length, 1);
    t.mock.timers.tick(1_000_000);
    await realDelay(10);
    assert.equal(s.sent('turn/start').length, 7);
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

for (const progress of ['text', 'reasoning', 'tool', 'completed-text', 'plan', 'subagent', 'agent-activity', 'completed-reasoning']) test(`codex capacity: ${progress} progress restarts the next wait at 15 seconds`, async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('t1'), startedTurn('t2')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    t.mock.timers.tick(15_000);
    await realWaitFor(() => s.runner.state.stream?.msgId === 't1');
    // An empty message and the user echo are not model progress.
    note(s.runner, 'item/started', { turnId: 't1', item: { type: 'agentMessage', id: 'empty', text: '' } });
    note(s.runner, 'item/started', { turnId: 't1', item: { type: 'userMessage', id: 'echo', content: [] } });
    failCapacity(s.runner, 't1');
    assert.equal((s.runner.state as any).capacityRetry?.retryAt, Date.now() + 30_000);
    t.mock.timers.tick(30_000);
    await realWaitFor(() => s.runner.state.stream?.msgId === 't2');
    if (progress === 'text') note(s.runner, 'item/agentMessage/delta', { turnId: 't2', itemId: 'a2', delta: 'Продолжаю работу' });
    if (progress === 'reasoning') note(s.runner, 'item/reasoning/summaryTextDelta', { turnId: 't2', itemId: 'r2', delta: 'Проверяю решение' });
    if (progress === 'tool') note(s.runner, 'item/started', { turnId: 't2', item: { type: 'commandExecution', id: 'c2', command: 'pwd' } });
    if (progress === 'completed-text') note(s.runner, 'item/completed', { turnId: 't2', item: { type: 'agentMessage', id: 'a2', text: 'Готов первый шаг' } });
    if (progress === 'plan') note(s.runner, 'item/plan/delta', { turnId: 't2', itemId: 'p2', delta: 'Проверить результат' });
    if (progress === 'subagent') note(s.runner, 'item/started', { turnId: 't2', item: { type: 'collabAgentToolCall', id: 'sub2', tool: 'spawnAgent' } });
    if (progress === 'agent-activity') note(s.runner, 'item/started', { turnId: 't2', item: { type: 'subAgentActivity', id: 'sub2' } });
    if (progress === 'completed-reasoning') note(s.runner, 'item/completed', { turnId: 't2', item: { type: 'reasoning', id: 'r2', summary: ['Проверю результат'], content: [] } });
    failCapacity(s.runner, 't2');
    assert.deepEqual((s.runner.state as any).capacityRetry, { attempt: 1, retryAt: Date.now() + 15_000 });
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

for (const action of ['stop', 'send', 'enqueue', 'close', 'exit']) test(`codex capacity: ${action} cancels pending recovery`, async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('user-next')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    assert.ok((s.runner.state as any).capacityRetry);
    if (action === 'stop') {
      await s.runner.interrupt();
      assert.equal(s.runner.busy, false);
      assert.equal(s.runner.state.lastResult?.interrupted, true);
      assert.equal(s.turnEnds().length, 1);
    }
    if (action === 'send') s.runner.send('Новое сообщение');
    if (action === 'enqueue') s.runner.enqueue('Новое сообщение');
    if (action === 'close') s.runner.close();
    if (action === 'exit') (s.runner as any).onServerExit();
    assert.equal((s.runner.state as any).capacityRetry, undefined);
    if (action === 'send' || action === 'enqueue') await realWaitFor(() => s.runner.state.stream?.msgId === 'user-next');
    t.mock.timers.tick(1_000_000);
    await realDelay(10);
    assert.equal(s.sent('turn/start').length, action === 'send' || action === 'enqueue' ? 2 : 1);
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

test('codex capacity: duplicate failure cannot restart the timer or consume another attempt', async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('t1')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    const retry = structuredClone((s.runner.state as any).capacityRetry);
    assert.ok(retry);
    t.mock.timers.tick(5_000);
    failCapacity(s.runner, 't0');
    assert.deepEqual((s.runner.state as any).capacityRetry, retry);
    t.mock.timers.tick(10_000);
    await realWaitFor(() => s.runner.state.stream?.msgId === 't1');
    assert.equal(s.sent('turn/start').length, 2);
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

test('codex capacity: recovery preserves user queue until a successful continuation', async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('t1'), startedTurn('queued-next')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    s.runner.enqueue('Следующая задача', 'queued');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    assert.deepEqual(s.runner.state.queued.map((m) => m.uuid), ['queued']);
    t.mock.timers.tick(15_000);
    await realWaitFor(() => s.runner.state.stream?.msgId === 't1');
    assert.deepEqual(s.runner.state.queued.map((m) => m.uuid), ['queued']);
    note(s.runner, 'turn/completed', { turn: turn('t1', 'completed') });
    await realWaitFor(() => s.runner.state.stream?.msgId === 'queued-next');
    assert.equal(s.sent('turn/start').at(-1).params.input[0].text, 'Следующая задача');
    assert.equal(s.turnEnds().length, 1);
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

test('codex capacity: successful native continuation releases queued work and cancels the timer', async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('queued-next')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    s.runner.enqueue('Следующая задача', 'queued');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    note(s.runner, 'turn/started', { turn: turn('native') });
    assert.equal((s.runner.state as any).capacityRetry, undefined);
    note(s.runner, 'turn/completed', { turn: turn('native', 'completed') });
    await realWaitFor(() => s.runner.state.stream?.msgId === 'queued-next');
    t.mock.timers.tick(15_000);
    await realDelay(10);
    assert.equal(s.sent('turn/start').length, 2);
    assert.equal(s.sent('turn/start')[1].params.input[0].text, 'Следующая задача');
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

for (const action of ['stop', 'send', 'enqueue']) test(`codex capacity: ${action} invalidates continuation already waiting for another request`, async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('user-next')]);
  let release!: () => void;
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    await (s.runner as any).chain;
    // A settings/goal operation can occupy the same serialization chain when the timer expires.
    (s.runner as any).chain = new Promise<void>((resolve) => { release = resolve; });
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    t.mock.timers.tick(15_000);
    let stopped: Promise<void> | undefined;
    if (action === 'stop') stopped = s.runner.interrupt();
    if (action === 'send') s.runner.send('Новое сообщение');
    if (action === 'enqueue') s.runner.enqueue('Новое сообщение');
    release();
    await stopped;
    await (s.runner as any).chain;
    if (action !== 'stop') await realWaitFor(() => s.runner.state.stream?.msgId === 'user-next');
    assert.equal(s.sent('turn/start').length, action === 'stop' ? 1 : 2, 'cancelled automatic input must never reach Codex');
    if (action === 'stop') assert.equal(s.runner.busy, false);
    else assert.equal(s.sent('turn/start')[1].params.input[0].text, 'Новое сообщение');
    assert.equal(s.runner.state.inflight.some((m) => /Автоматическое продолжение/.test(m.text)), false);
  } finally { release?.(); s.runner.close(); t.mock.timers.reset(); s.done(); }
});

test('codex capacity: Stop holds the user queue and late output cannot restart recovery', async (t) => {
  const s = await setup([startedTurn('t0')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    s.runner.enqueue('Следующая задача', 'queued');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    await s.runner.interrupt();
    note(s.runner, 'item/agentMessage/delta', { turnId: 't0', itemId: 'late', delta: 'Поздний ответ' });
    failCapacity(s.runner, 't0');
    t.mock.timers.tick(1_000_000);
    await realDelay(10);
    assert.equal(s.sent('turn/start').length, 1);
    assert.deepEqual(s.runner.state.queued.map((m) => m.uuid), ['queued']);
    assert.equal(s.runner.busy, false);
    assert.equal(s.turnEnds().length, 1);
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

for (const error of [{ message: capacityError.message }, { message: 'Overloaded', codexErrorInfo: 'serverOverloaded' }]) test('codex capacity: recognizes structured and legacy model overload errors', async (t) => {
  const s = await setup([startedTurn('t0')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0', error);
    assert.deepEqual((s.runner.state as any).capacityRetry, { attempt: 1, retryAt: Date.now() + 15_000 });
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

test('codex capacity: native retries are left alone and unrelated failures never auto-continue', async () => {
  const s = await setup([startedTurn('t0')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    note(s.runner, 'error', { turnId: 't0', error: capacityError, willRetry: true });
    assert.equal((s.runner.state as any).capacityRetry, undefined);
    assert.equal(s.runner.state.stream?.msgId, 't0');
    note(s.runner, 'turn/completed', { turn: turn('t0', 'failed', { error: { message: capacityError.message, codexErrorInfo: 'usageLimitExceeded' } }) });
    assert.equal((s.runner.state as any).capacityRetry, undefined);
    assert.equal(s.runner.busy, false);
    assert.equal(s.turnEnds().length, 1);
  } finally { s.runner.close(); s.done(); }
});

test('codex capacity: manual continuation skips the delay once and preserves the next backoff', async (t) => {
  const s = await setup([startedTurn('t0'), startedTurn('t1')]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    assert.equal(s.runner.continueAfterCapacity('t0'), true);
    assert.equal(s.runner.continueAfterCapacity('t0'), false, 'repeated taps cannot submit twice');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't1');
    assert.match(s.sent('turn/start')[1].params.input[0].text, /Автоматическое продолжение/);
    failCapacity(s.runner, 't1');
    assert.deepEqual(s.runner.state.capacityRetry, { attempt: 2, retryAt: Date.now() + 30_000 });
    t.mock.timers.tick(15_000);
    await realDelay(10);
    assert.equal(s.sent('turn/start').length, 2, 'the old timeout is cancelled');
    assert.equal(s.events.some((e) => e.type === 'runner' && e.state.inflight.some((m: any) => /Автоматическое продолжение/.test(m.text))), false);
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

test('codex capacity: manual continuation works in a cold idle runner without exposing its prompt', async () => {
  const s = await setup([startedTurn('t1'), { expect: { method: 'thread/goal/get' }, reply: { result: { goal: blockedGoal } } }, {
    expect: { method: 'thread/goal/set', params: { status: 'active', origin: 'user' } },
    reply: { result: { goal: { ...blockedGoal, status: 'active' } } },
  }]);
  try {
    assert.equal(s.runner.continueAfterCapacity('saved', 'saved'), true);
    assert.equal(s.runner.state.inflight.length, 0);
    await realWaitFor(() => s.runner.state.stream?.msgId === 't1');
    await realWaitFor(() => s.runner.state.goal?.status === 'active');
    assert.equal(s.sent('turn/start').length, 1);
    assert.equal(s.runner.continueAfterCapacity('saved', 'saved'), false, 'do not add continuation input to active work');
  } finally { s.runner.close(); s.done(); }
});

test('codex capacity: Stop before cold continuation preserves the saved error and allows retrying again', async () => {
  const s = await setup([]);
  try {
    assert.equal(s.runner.continueAfterCapacity('saved', 'saved'), true);
    await s.runner.interrupt();
    await (s.runner as any).chain;
    assert.equal(s.sent('turn/start').length, 0);
    assert.equal(s.runner.state.status, 'idle');
    assert.equal(s.runner.state.lastResult?.turnId, 'saved');
    assert.equal(s.runner.state.lastResult?.capacityError, true);
    assert.equal(s.runner.state.lastResult?.interrupted, true);
    assert.equal(s.turnEnds().length, 1);
    assert.equal(s.runner.continueAfterCapacity('saved', 'saved'), true);
    await s.runner.interrupt();
    await (s.runner as any).chain;
    assert.equal(s.sent('turn/start').length, 0);
  } finally { s.runner.close(); s.done(); }
});

test('codex capacity: retry after cancelling a cold continuation still restores the saved goal', async () => {
  const s = await setup([startedTurn('t1'), { expect: { method: 'thread/goal/get' }, reply: { result: { goal: blockedGoal } } }, {
    expect: { method: 'thread/goal/set', params: { status: 'active' } },
    reply: { result: { goal: { ...blockedGoal, status: 'active' } } },
  }]);
  try {
    assert.equal(s.runner.continueAfterCapacity('saved', 'saved'), true);
    await s.runner.interrupt();
    assert.equal(s.runner.continueAfterCapacity('saved'), true);
    await realWaitFor(() => s.runner.state.goal?.status === 'active');
  } finally { s.runner.close(); s.done(); }
});

test('codex capacity: stale buttons cannot continue a newer successful task or an unrelated failure', async () => {
  const s = await setup([startedTurn('t0'), startedTurn('new-task')]);
  try {
    assert.equal(s.runner.continueAfterCapacity('stale'), false, 'cold input needs a verified persisted failure');
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    failCapacity(s.runner, 't0');
    await s.runner.interrupt();
    assert.equal(s.runner.continueAfterCapacity('wrong-turn'), false);
    s.runner.send('Новая задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 'new-task');
    note(s.runner, 'turn/completed', { turn: turn('new-task', 'completed') });
    assert.equal(s.runner.continueAfterCapacity('t0', 't0'), false, 'live results override old persisted state');
    assert.equal(s.sent('turn/start').length, 2);
  } finally { s.runner.close(); s.done(); }
});

test('codex capacity: automatic continuation is hidden while pending and after a dispatch failure', async (t) => {
  const s = await setup([startedTurn('t0'), { expect: { method: 'turn/start' }, reply: { error: { code: -1, message: 'Test unavailable' } } }]);
  try {
    s.runner.send('Задача');
    await realWaitFor(() => s.runner.state.stream?.msgId === 't0');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    failCapacity(s.runner, 't0');
    t.mock.timers.tick(15_000);
    assert.equal(s.runner.state.inflight.length, 0);
    await realWaitFor(() => Boolean(s.runner.state.error));
    assert.equal(s.runner.state.queued.length, 0);
    assert.equal(s.runner.busy, false);
    assert.equal(s.events.some((e) => e.type === 'runner' && [...e.state.inflight, ...e.state.queued].some((m: any) => /Автоматическое продолжение/.test(m.text))), false);
  } finally { s.runner.close(); t.mock.timers.reset(); s.done(); }
});

async function waitFor(cond: () => unknown, what: string, ms = 4000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`не дождались: ${what}`);
    await sleep(10);
  }
}

async function setup(steps: unknown[], o: { threadLoaded?: boolean; fastTier?: string | null | ((m: string | undefined) => string | null); settings?: object; route?: boolean; threadConfig?: () => Promise<Record<string, unknown>> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-runner-'));
  const scenario = path.join(dir, 's.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scenario, JSON.stringify(steps));
  fs.writeFileSync(log, '');
  const server = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [FAKE, scenario], env: { FAKE_APPSERVER_LOG: log }, requestTimeoutMs: 3000 });
  await server.start();
  const events: any[] = [];
  const exits: ChatRunner[] = [];
  const runner = new CodexRunner({
    sessionId: TH,
    cwd: dir,
    threadConfig: o.threadConfig,
    settings: { ...o.settings },
    config: {} as any,
    emit: (_id, e) => events.push(e.type === 'runner' ? { ...e, state: structuredClone(e.state) } : e), // снимок: раннер правит state на месте
    onExit: (r) => exits.push(r),
    server,
    threadLoaded: o.threadLoaded ?? true,
    fastTier: o.fastTier,
    tmpDir: path.join(dir, 'tmp'),
  });
  if (o.route) server.onServerRequest((m, p) => runner.onServerRequest(m, p));
  const sent = (method?: string) =>
    fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((m) => !method || m.method === method);
  const turnEnds = () => events.filter((e) => e.type === 'turn_end');
  const done = () => {
    server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { runner, server, events, exits, sent, turnEnds, done, dir };
}

test('permissionToCodex maps all four modes', () => {
  assert.deepEqual(permissionToCodex('default'), { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
  assert.deepEqual(permissionToCodex('acceptEdits'), { approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  assert.deepEqual(permissionToCodex('plan'), { approvalPolicy: 'on-request', sandbox: 'read-only' });
  assert.deepEqual(permissionToCodex('bypassPermissions'), { approvalPolicy: 'never', sandbox: 'danger-full-access' });
  // режимы только Claude ведут себя как default
  assert.deepEqual(permissionToCodex('dontAsk'), permissionToCodex('default'));
});

test('codex runner: send starts a turn with current settings and streams the answer', async () => {
  const { runner, events, sent, turnEnds, done } = await setup(
    [
      {
        expect: { method: 'turn/start', params: { threadId: TH, input: [{ type: 'text', text: 'привет', text_elements: [] }], model: 'gpt-x', effort: 'high', approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly' } } },
        reply: { result: { turn: turn('t1') } },
        emit: [
          started('t1'),
          ev('item/started', { turnId: 't1', item: { type: 'reasoning', id: 'r1', summary: [], content: [] } }),
          ev('item/reasoning/summaryTextDelta', { turnId: 't1', itemId: 'r1', delta: 'думаю', summaryIndex: 0 }),
          ev('item/completed', { turnId: 't1', item: { type: 'reasoning', id: 'r1', summary: ['думаю'], content: [] } }),
          ev('item/started', { turnId: 't1', item: { type: 'commandExecution', id: 'c1' } }),
          ev('item/commandExecution/outputDelta', { turnId: 't1', itemId: 'c1', delta: 'out' }),
          ev('item/completed', { turnId: 't1', item: { type: 'commandExecution', id: 'c1' } }),
          ev('item/started', { turnId: 't1', item: { type: 'agentMessage', id: 'a1', text: '' } }),
          ev('item/agentMessage/delta', { turnId: 't1', itemId: 'a1', delta: 'Здра' }),
          ev('item/agentMessage/delta', { turnId: 't1', itemId: 'a1', delta: 'вствуй' }),
          { delayMs: 120, ...ev('item/completed', { turnId: 't1', item: { type: 'agentMessage', id: 'a1', text: 'Здравствуй' } }) },
          completed('t1'),
        ],
      },
    ],
    { fastTier: 'priority' },
  );
  try {
    // настройки сменились после создания раннера — берутся на момент хода
    await runner.setModel('gpt-x');
    await runner.setEffort('high');
    await runner.setPermissionMode('plan');
    assert.equal(events.at(-1).state.settings.permissionMode, 'plan');
    runner.send('привет', 'u1');
    assert.equal(runner.state.status, 'running');
    assert.equal(runner.state.inflight[0].uuid, 'u1');
    await waitFor(() => turnEnds().length, 'turn_end');
    assert.equal(runner.state.status, 'idle');
    assert.equal(runner.state.inflight.length, 0);
    assert.equal(runner.state.stream, null);
    assert.equal(turnEnds()[0].text, 'Здравствуй');
    assert.equal(turnEnds()[0].result.isError, false);
    // быстрый режим выключен, но уровень известен: ход идёт со стандартной скоростью
    assert.equal(sent('turn/start')[0].params.serviceTier, null);

    const flat = events.filter((e) => e.type === 'stream').flatMap((e) => e.events);
    assert.deepEqual(flat.filter((e) => e.k !== 'd' && e.k !== 'stop'), [
      { k: 'start', msgId: 't1', model: 'gpt-x', effort: 'high' },
      { k: 'block', i: 0, itemId: 'r1', type: 'thinking', name: undefined },
      { k: 'block', i: 1, itemId: 'c1', type: 'tool_use', name: 'Bash' },
      { k: 'block', i: 2, itemId: 'a1', type: 'text', name: undefined },
    ]);
    // дельты одного блока склеиваются
    assert.deepEqual(flat.filter((e) => e.k === 'd'), [
      { k: 'd', i: 0, t: 'думаю' },
      { k: 'd', i: 1, t: 'out' },
      { k: 'd', i: 2, t: 'Здравствуй' },
    ]);
    assert.equal(flat.filter((e) => e.k === 'stop').length, 3);
    // на «горячем» пути статус успел побыть running
    assert.ok(events.some((e) => e.type === 'runner' && e.state.status === 'running'));
  } finally {
    done();
  }
});

test('codex runner: fast mode sends the tier; without a known tier it stays off', async () => {
  const { runner, sent, turnEnds, done } = await setup([startedTurn('t1'), { emit: [completed('t1')] }], { fastTier: 'priority' });
  try {
    await runner.setFast(true);
    assert.deepEqual(runner.state.fast, { state: 'on' });
    runner.send('a');
    await waitFor(() => turnEnds().length, 'turn_end');
    assert.equal(sent('turn/start')[0].params.serviceTier, 'priority');
  } finally {
    done();
  }
  const bare = await setup([startedTurn('t1'), { emit: [completed('t1')] }]);
  try {
    await bare.runner.setFast(true);
    assert.deepEqual(bare.runner.state.fast, { state: 'off', reason: 'unavailable' });
    bare.runner.send('a');
    await waitFor(() => bare.turnEnds().length, 'turn_end');
    assert.equal('serviceTier' in bare.sent('turn/start')[0].params, false);
    await bare.runner.setFast(false);
    assert.deepEqual(bare.runner.state.fast, { state: 'off' });
  } finally {
    bare.done();
  }
});

test('codex runner: the fast tier follows the current model (model set after fast, switch to a model without a tier)', async () => {
  const tiers: Record<string, string> = { fastm: 'priority' };
  const { runner, sent, turnEnds, done } = await setup(
    [startedTurn('t1'), { emit: [completed('t1')] }, startedTurn('t2'), { emit: [completed('t2')] }, startedTurn('t3'), { emit: [completed('t3')] }],
    { fastTier: (m) => (m && tiers[m]) || null },
  );
  try {
    // чат без модели: быстрого режима нет
    await runner.setFast(true);
    assert.deepEqual(runner.state.fast, { state: 'off', reason: 'unavailable' });
    // модель выбрана позже — режим включается без повторного setFast
    await runner.setModel('fastm');
    assert.deepEqual(runner.state.fast, { state: 'on' });
    runner.send('a');
    await waitFor(() => turnEnds().length === 1, 'turn 1');
    assert.equal(sent('turn/start')[0].params.serviceTier, 'priority');
    // модель без уровня: режим выключается, а ушедший на сервер уровень сбрасывается
    await runner.setModel('slowm');
    assert.deepEqual(runner.state.fast, { state: 'off', reason: 'unavailable' });
    runner.send('b');
    await waitFor(() => turnEnds().length === 2, 'turn 2');
    assert.equal(sent('turn/start')[1].params.serviceTier, null);
    // дальше поле не посылается
    runner.send('c');
    await waitFor(() => turnEnds().length === 3, 'turn 3');
    assert.equal('serviceTier' in sent('turn/start')[2].params, false);
  } finally {
    done();
  }
});

test('codex runner: an old thread is resumed once, before the first turn', async () => {
  const { runner, sent, turnEnds, done } = await setup(
    [
      { expect: { method: 'thread/resume', params: { threadId: TH } }, reply: { result: { thread: { id: TH } } } },
      startedTurn('t1'),
      { emit: [completed('t1')] },
      startedTurn('t2'),
      { emit: [completed('t2')] },
    ],
    { threadLoaded: false, settings: { permissionMode: 'bypassPermissions' } },
  );
  try {
    runner.send('one');
    await waitFor(() => turnEnds().length === 1, 'first turn');
    runner.send('two');
    await waitFor(() => turnEnds().length === 2, 'second turn');
    assert.equal(sent('thread/resume').length, 1);
    assert.equal(sent('thread/resume')[0].params.approvalPolicy, 'never');
    assert.equal(sent('thread/resume')[0].params.sandbox, 'danger-full-access');
    assert.deepEqual(sent('turn/start')[1].params.sandboxPolicy, { type: 'dangerFullAccess' });
  } finally {
    done();
  }
});

test('codex runner: steer when busy', async () => {
  const { runner, sent, turnEnds, done } = await setup([
    startedTurn('t1', 'u1'),
    { expect: { method: 'turn/steer', params: { threadId: TH, expectedTurnId: 't1', input: [{ type: 'text', text: 'ещё' }] } }, reply: { result: { turnId: 't1' } }, emit: [completed('t1')] },
  ]);
  try {
    runner.send('раз', 'u1');
    await up(runner, 'u1');
    runner.send('ещё', 'u2');
    await waitFor(() => turnEnds().length, 'turn_end');
    assert.equal(sent('turn/start').length, 1);
    assert.equal(sent('turn/steer').length, 1);
    assert.equal(sent('turn/steer')[0].params.clientUserMessageId, 'u2');
  } finally {
    done();
  }
});

test('codex runner: turn id from the turn/start reply when the notification is missing', async () => {
  const { runner, sent, turnEnds, done } = await setup([
    { expect: { method: 'turn/start' }, reply: { result: { turn: turn('t1') } } },
    { expect: { method: 'turn/steer', params: { expectedTurnId: 't1' } }, reply: { result: { turnId: 't1' } }, emit: [completed('t1')] },
  ]);
  try {
    runner.send('раз');
    runner.send('два'); // уходит следом: id хода известен только из ответа
    await waitFor(() => turnEnds().length, 'turn_end');
    assert.equal(sent('turn/steer').length, 1);
  } finally {
    done();
  }
});

test('codex runner: a late reply of a finished turn does not revive it', async () => {
  // turn/completed приходит раньше ответа на turn/start
  const { runner, turnEnds, done } = await setup([{ expect: { method: 'turn/start' }, reply: { result: { turn: turn('t1') } }, replyDelayMs: 200 }]);
  try {
    runner.send('быстро');
    note(runner, 'turn/started', { turn: turn('t1') });
    note(runner, 'turn/completed', { turn: turn('t1', 'completed') });
    note(runner, 'turn/started', { turn: turn('t1') }); // запоздавшее уведомление о том же ходе
    assert.equal(runner.state.status, 'idle');
    assert.equal(turnEnds().length, 1);
    await (runner as any).chain; // ответ на turn/start пришёл и разобран
    assert.equal(runner.state.status, 'idle');
    assert.equal(runner.state.stream, null);
  } finally {
    done();
  }
});

test('codex runner: interrupt asks the turn to stop and holds the queue', async () => {
  const { runner, sent, turnEnds, done } = await setup([
    startedTurn('t1'),
    { expect: { method: 'turn/interrupt', params: { threadId: TH, turnId: 't1' } }, reply: { result: {} }, emit: [completed('t1', 'interrupted')] },
  ]);
  try {
    runner.send('долго');
    await waitFor(() => runner.state.stream, 'turn started');
    runner.enqueue('потом', 'q1');
    assert.equal(runner.hasQueue, true);
    await runner.interrupt();
    await waitFor(() => turnEnds().length, 'turn_end');
    assert.equal(turnEnds()[0].result.interrupted, true);
    assert.equal(runner.state.status, 'idle');
    await sleep(100);
    assert.equal(sent('turn/start').length, 1, 'очередь на паузе');
    assert.equal(runner.hasQueue, true);
  } finally {
    done();
  }
});

test('codex runner: queued message waits for the turn and goes next; queue can be sent or cancelled', async () => {
  const { runner, sent, turnEnds, done } = await setup([
    startedTurn('t1', 'u1'),
    { expect: { method: 'turn/start', params: { input: [{ type: 'text', text: 'второе' }] } }, reply: { result: { turn: turn('t2') } }, emit: [started('t2')] },
    { emit: [completed('t2')] },
  ]);
  try {
    runner.enqueue('первое', 'u1'); // чат свободен: уходит сразу
    assert.equal(runner.hasQueue, false);
    await up(runner, 'u1');
    runner.enqueue('второе', 'q2');
    runner.enqueue('третье', 'q3');
    assert.deepEqual(runner.state.queued.map((m) => m.uuid), ['q2', 'q3']);
    assert.equal(runner.cancelQueued('q3'), true);
    assert.equal(runner.cancelQueued('q3'), false);
    assert.equal(runner.sendQueued('нет такого'), false);
    assert.equal(sent('turn/start').length, 1);
    // ход закончился — очередь продолжается
    (runner as any).onNotification('turn/completed', { threadId: TH, turn: turn('t1', 'completed') });
    await waitFor(() => sent('turn/start').length === 2, 'second turn');
    assert.equal(runner.hasQueue, false);
    await waitFor(() => turnEnds().length === 2, 'second turn_end');
  } finally {
    done();
  }
});

test('codex runner: a failed turn holds the queue until the next send', async () => {
  const { runner, sent, turnEnds, done } = await setup([
    startedTurn('t1', 'u1'),
    startedTurn('t2'),
    { emit: [completed('t2')] },
    { expect: { method: 'turn/start', params: { input: [{ type: 'text', text: 'b' }] } }, reply: { result: { turn: turn('t3') } }, emit: [started('t3'), completed('t3')] },
  ]);
  try {
    runner.send('a', 'u1');
    await up(runner, 'u1');
    runner.enqueue('b', 'q1');
    note(runner, 'item/started', { turnId: 't1', item: { type: 'agentMessage', id: 'a1', text: '' } });
    note(runner, 'item/completed', { turnId: 't1', item: { type: 'agentMessage', id: 'a1', text: 'промежуточный комментарий' } });
    note(runner, 'turn/completed', { turn: turn('t1', 'failed', { error: { message: 'лимит' } }) });
    assert.equal(turnEnds().length, 1);
    assert.equal(turnEnds()[0].result.isError, true);
    assert.deepEqual(turnEnds()[0].result.errors, ['лимит']);
    assert.equal(turnEnds()[0].text, undefined, 'при ошибке текст пустой, а не промежуточный комментарий');
    await sleep(100);
    assert.equal(sent('turn/start').length, 1);
    assert.equal(runner.hasQueue, true);
    runner.send('c');
    await waitFor(() => turnEnds().length === 3, 'next turns');
    assert.equal(turnEnds()[1].result.isError, false);
    assert.equal(runner.hasQueue, false, 'после send очередь продолжилась');
  } finally {
    done();
  }
});

test('codex runner: turn/start error returns the message to the front of the queue and holds it', async () => {
  const { runner, sent, turnEnds, events, done } = await setup([{ expect: { method: 'turn/start' }, reply: { error: { code: -1, message: 'нет доступа' } } }]);
  try {
    runner.send('a', 'u1');
    runner.enqueue('b', 'q1');
    await waitFor(() => turnEnds().length, 'turn_end');
    assert.equal(runner.state.status, 'idle');
    assert.equal(runner.state.inflight.length, 0);
    assert.equal(turnEnds()[0].result.isError, true);
    assert.match(turnEnds()[0].result.errors[0], /нет доступа/);
    assert.equal(turnEnds()[0].text, undefined);
    // пользователь видит причину и своё сообщение в панели очереди (первым)
    assert.match(runner.state.error ?? '', /нет доступа/);
    assert.deepEqual(runner.state.queued.map((m) => m.uuid), ['u1', 'q1']);
    assert.equal(events.at(-2).state.error, runner.state.error);
    await sleep(60);
    assert.equal(sent('turn/start').length, 1, 'очередь на паузе');
    // следующая отправка снимает ошибку и паузу
    assert.equal(runner.sendQueued('u1'), true);
    assert.equal(runner.state.error, undefined);
  } finally {
    done();
  }
});

test('codex runner: failed steer keeps the turn, returns the message to the queue and shows the reason', async () => {
  const { runner, sent, turnEnds, done } = await setup([
    startedTurn('t1', 'u1'),
    { expect: { method: 'turn/steer' }, reply: { error: { code: -1, message: 'нельзя дополнить' } } },
    startedTurn('t2'),
  ]);
  try {
    runner.send('раз', 'u1');
    await up(runner, 'u1');
    runner.send('два', 'u2');
    await waitFor(() => runner.state.error, 'error shown');
    assert.match(runner.state.error ?? '', /нельзя дополнить/);
    assert.equal(runner.state.status, 'running', 'ход идёт');
    assert.deepEqual(runner.state.queued.map((m) => m.uuid), ['u2']);
    assert.equal(runner.state.inflight.some((m) => m.uuid === 'u2'), false);
    // ход закончился, очередь на паузе: сообщение не уходит само
    note(runner, 'turn/completed', { turn: turn('t1') });
    await sleep(60);
    assert.equal(sent('turn/start').length, 1);
    assert.equal(runner.hasQueue, true);
    assert.equal(turnEnds().length, 1);
    assert.equal(runner.sendQueued('u2'), true);
    await waitFor(() => sent('turn/start').length === 2, 'resent');
  } finally {
    done();
  }
});

test('codex runner: steer that fails because the turn just ended starts a new turn', async () => {
  const { runner, sent, done } = await setup([
    startedTurn('t1', 'u1'),
    { expect: { method: 'turn/steer' }, reply: { error: { code: -1, message: 'нет хода' } }, replyDelayMs: 300 },
    { expect: { method: 'turn/start', params: { input: [{ type: 'text', text: 'два' }] } }, reply: { result: { turn: turn('t2') } }, emit: [started('t2')] },
  ]);
  try {
    runner.send('раз', 'u1');
    await up(runner, 'u1');
    runner.send('два', 'u2');
    await waitFor(() => sent('turn/steer').length, 'steer sent');
    note(runner, 'turn/completed', { turn: turn('t1') }); // ход закончился, пока шёл steer
    await waitFor(() => runner.state.stream?.msgId === 't2', 'new turn');
    assert.equal(runner.state.error, undefined);
    assert.equal(runner.hasQueue, false);
    assert.equal(sent('turn/start').length, 2);
  } finally {
    done();
  }
});

test('codex runner: server crash marks error', async () => {
  const { runner, events, exits, done } = await setup([startedTurn('t1'), { exit: 1 }]);
  try {
    runner.send('a');
    await waitFor(() => exits.length, 'onExit');
    assert.equal(exits[0], runner);
    assert.equal(runner.state.status, 'error');
    assert.match(runner.state.error ?? '', /Codex/);
    assert.equal(runner.state.stream, null);
    assert.equal(events.at(-1).state.status, 'error');
    assert.equal(runner.busy, false);
  } finally {
    done();
  }
});

test('codex runner: /compact starts compaction', async () => {
  const { runner, sent, done } = await setup([
    { expect: { method: 'thread/compact/start', params: { threadId: TH } }, reply: { result: {} } },
  ]);
  try {
    runner.send('/compact');
    await waitFor(() => sent('thread/compact/start').length, 'compact request');
    assert.equal(runner.state.compacting, true);
    assert.equal(runner.state.status, 'running');
    assert.equal(sent('turn/start').length, 0);
    (runner as any).onNotification('item/completed', { threadId: TH, turnId: 'c', item: { type: 'contextCompaction', id: 'k1' } });
    assert.equal(runner.state.compacting, false);
    assert.equal(runner.state.status, 'idle');
  } finally {
    done();
  }
});

test('codex runner: images go to a temp file and are removed when the turn ends', async () => {
  const { runner, sent, turnEnds, dir, done } = await setup([startedTurn('t1', 'u1')]);
  try {
    runner.send([
      { type: 'text', text: 'смотри' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('PNG!').toString('base64') } },
    ], 'u1');
    assert.equal(runner.state.inflight[0].images, 1);
    await waitFor(() => sent('turn/start').length, 'turn/start');
    const input = sent('turn/start')[0].params.input;
    assert.equal(input[0].text, 'смотри');
    assert.equal(input[1].type, 'localImage');
    assert.equal(path.dirname(input[1].path), path.join(dir, 'tmp'));
    assert.equal(fs.readFileSync(input[1].path, 'utf8'), 'PNG!');
    await up(runner, 'u1');
    assert.equal(fs.existsSync(input[1].path), true, 'пока ход идёт, файл нужен Codex');
    note(runner, 'turn/completed', { turn: turn('t1') });
    assert.equal(turnEnds().length, 1);
    assert.equal(fs.existsSync(input[1].path), false);
  } finally {
    done();
  }
});

test('codex runner: close removes images, interrupts the turn and reports exit', async () => {
  const { runner, sent, exits, dir, done } = await setup([startedTurn('t1'), { expect: { method: 'turn/interrupt', params: { turnId: 't1' } }, reply: { result: {} } }]);
  try {
    runner.send([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }]);
    await waitFor(() => runner.state.stream, 'turn started');
    assert.equal(fs.readdirSync(path.join(dir, 'tmp')).length, 1);
    runner.close();
    assert.equal(fs.readdirSync(path.join(dir, 'tmp')).length, 0);
    assert.equal(runner.state.status, 'closed');
    assert.deepEqual(exits, [runner]);
    await waitFor(() => sent('turn/interrupt').length, 'interrupt on close');
    runner.close(); // повторный close безвреден
    assert.equal(exits.length, 1);
  } finally {
    done();
  }
});

test('codex runner: notifications of other threads are ignored', async () => {
  const { runner, turnEnds, done } = await setup([
    { emit: [{ method: 'turn/started', params: { threadId: 'other', turn: turn('x') } }, { method: 'turn/completed', params: { threadId: 'other', turn: turn('x', 'completed') } }] },
  ]);
  try {
    await sleep(100);
    assert.equal(runner.state.status, 'idle');
    assert.equal(turnEnds().length, 0);
    assert.equal(runner.state.stream, null);
  } finally {
    done();
  }
});

test('codex runner: supportedCommands lists enabled skills; errors give an empty list', async () => {
  const ok = await setup([
    {
      expect: { method: 'skills/list' },
      reply: { result: { data: [{ cwd: '/x', errors: [], skills: [{ name: 'deploy', description: 'long', shortDescription: 'short', enabled: true }, { name: 'off', description: 'x', enabled: false }, { name: 'plain', description: 'desc', enabled: true }, { name: 'duplicate', path: '/native/SKILL.md', enabled: true }] }] } },
    },
  ], { threadConfig: async () => ({ 'skills.config': [{ path: '/native/SKILL.md', enabled: false }] }) });
  try {
    assert.deepEqual(await ok.runner.supportedCommands(), [
      { name: 'deploy', description: 'short', argumentHint: '' },
      { name: 'plain', description: 'desc', argumentHint: '' },
    ]);
    assert.deepEqual(await ok.runner.supportedModels(), []);
    assert.equal(await ok.runner.planUsage(), null);
    assert.equal(ok.runner.hasBackgroundWork, false);
  } finally {
    ok.done();
  }
  const bad = await setup([{ expect: { method: 'skills/list' }, reply: { error: { code: -1, message: 'нет' } } }]);
  try {
    assert.deepEqual(await bad.runner.supportedCommands(), []);
  } finally {
    bad.done();
  }
});

const pendingEntry = (id: string, answers: unknown[]) => ({
  req: { id, toolName: 'Bash', input: {}, canAlwaysAllow: false, createdAt: 0, subagent: false },
  decline: { decision: 'decline', id },
  resolve: (v: unknown) => answers.push(v),
});

test('codex runner: close and server exit reject waiting requests', async () => {
  const a = await setup([]);
  try {
    const answers: unknown[] = [];
    (a.runner as any).pendingMap.set('p1', pendingEntry('p1', answers));
    a.runner.close();
    assert.deepEqual(answers, [{ decision: 'decline', id: 'p1' }]);
    assert.equal(a.runner.state.pending.length, 0);
  } finally {
    a.done();
  }
  const b = await setup([]);
  try {
    const answers: unknown[] = [];
    (b.runner as any).pendingMap.set('p2', pendingEntry('p2', answers));
    (b.runner as any).onServerExit();
    assert.deepEqual(answers, [{ decision: 'decline', id: 'p2' }]);
    assert.equal(b.runner.state.pending.length, 0);
  } finally {
    b.done();
  }
});

test('codex runner: interrupt waits for a turn that is still starting', async () => {
  const { runner, sent, done } = await setup([
    { expect: { method: 'turn/start' }, reply: { result: { turn: turn('t1') } }, replyDelayMs: 150, emit: [started('t1')] },
    { expect: { method: 'turn/interrupt', params: { turnId: 't1' } }, reply: { result: {} } },
  ]);
  try {
    runner.send('x');
    await runner.interrupt(); // turn/start ещё без ответа
    assert.equal(sent('turn/interrupt').length, 1);
    assert.equal(runner.state.lastResult, undefined);
  } finally {
    done();
  }
});

test('codex runner: interrupt with nothing to stop leaves no flags for the next turn', async () => {
  const { runner, sent, turnEnds, done } = await setup([
    { expect: { method: 'thread/compact/start' }, reply: { result: {} } },
    startedTurn('t1', 'u2'),
  ]);
  try {
    runner.send('/compact');
    await waitFor(() => sent('thread/compact/start').length, 'compact');
    runner.enqueue('позже', 'q1');
    await runner.interrupt(); // хода нет
    assert.equal(sent('turn/interrupt').length, 0);
    runner.send('обычный ход', 'u2');
    await up(runner, 'u2');
    note(runner, 'turn/completed', { turn: turn('t1') });
    assert.equal(turnEnds()[0].result.interrupted, false);
    assert.equal((runner as any).queueHeld, false);
  } finally {
    done();
  }
});

test('codex runner: a failed dispatch does not block later sends', async () => {
  const { runner, sent, done } = await setup([startedTurn('t1')]);
  const err = mock.method(console, 'error', () => {});
  try {
    const real = (runner as any).dispatch;
    (runner as any).dispatch = async () => {
      (runner as any).dispatch = real;
      throw new Error('внезапно');
    };
    runner.send('первое');
    runner.send('второе');
    await waitFor(() => sent('turn/start').length, 'second send went out');
    await runner.interrupt(); // и interrupt не зависает на старой ошибке
  } finally {
    err.mock.restore();
    done();
  }
});

test('codex runner: close during thread/resume sends no turn and writes no image', async () => {
  const { runner, sent, dir, done } = await setup(
    [{ expect: { method: 'thread/resume' }, reply: { result: { thread: { id: TH } } }, replyDelayMs: 150 }],
    { threadLoaded: false },
  );
  try {
    runner.send([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
    await waitFor(() => sent('thread/resume').length, 'resume sent');
    runner.close();
    await (runner as any).chain;
    assert.equal(sent('turn/start').length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'tmp')), false);
    assert.equal(runner.state.status, 'closed');
    runner.send('после закрытия');
    assert.equal(runner.state.status, 'closed');
    assert.equal(runner.state.inflight.length, 0);
  } finally {
    done();
  }
});

test('codex runner: close between turn/start and its reply interrupts the started turn', async () => {
  const { runner, sent, done } = await setup([
    { expect: { method: 'turn/start' }, reply: { result: { turn: turn('t1') } }, replyDelayMs: 150 },
    { expect: { method: 'turn/interrupt', params: { threadId: TH, turnId: 't1' } }, reply: { result: {} } },
  ]);
  try {
    runner.send('x');
    await waitFor(() => sent('turn/start').length, 'turn/start sent');
    runner.close();
    await (runner as any).chain;
    await waitFor(() => sent('turn/interrupt').length, 'interrupt after close');
    assert.equal(runner.state.status, 'closed');
    assert.equal(runner.state.stream, null);
  } finally {
    done();
  }
});

test('codex runner: items map to Claude-style tool names', async () => {
  const { runner, done } = await setup([]);
  try {
    const items: any[] = [
      { type: 'fileChange', id: 'f1' },
      { type: 'mcpToolCall', id: 'm1', server: 's', tool: 't' },
      { type: 'webSearch', id: 'w1' },
      { type: 'plan', id: 'p1' },
      { type: 'userMessage', id: 'u1', clientId: null },
    ];
    for (const item of items) note(runner, 'item/started', { turnId: 't1', item });
    assert.deepEqual(runner.state.stream?.blocks.map((b) => b.name), ['Edit', 'mcp__s__t', 'WebSearch', 'TodoWrite']);
  } finally {
    done();
  }
});

test('codex runner: userMessage with our id takes the message out of inflight; others leave it', async () => {
  const { runner, done } = await setup([startedTurn('t1')]);
  try {
    runner.send('a', 'u1');
    await waitFor(() => runner.state.stream, 'turn started');
    note(runner, 'item/started', { turnId: 't1', item: { type: 'userMessage', id: 'x', clientId: 'другой' } });
    assert.equal(runner.state.inflight.length, 1);
    note(runner, 'item/started', { turnId: 't1', item: { type: 'userMessage', id: 'y', clientId: 'u1' } });
    assert.equal(runner.state.inflight.length, 0);
    assert.equal(runner.state.status, 'running');
  } finally {
    done();
  }
});

test('codex runner: userMessage without clientId takes the earliest inflight message with the same text', async () => {
  const { runner, done } = await setup([startedTurn('t1')]);
  try {
    runner.send('a', 'u1');
    await waitFor(() => runner.state.stream, 'turn started');
    runner.state.inflight = [...runner.state.inflight, { uuid: 'u2', text: 'a', images: 0, at: 1 }, { uuid: 'u3', text: 'b', images: 0, at: 1 }];
    note(runner, 'item/started', { turnId: 't1', item: { type: 'userMessage', id: 'x', clientId: null, content: [{ type: 'text', text: 'zzz' }] } });
    assert.equal(runner.state.inflight.length, 3);
    note(runner, 'item/started', { turnId: 't1', item: { type: 'userMessage', id: 'y', clientId: null, content: [{ type: 'text', text: 'a' }] } });
    assert.deepEqual(runner.state.inflight.map((m) => m.uuid), ['u2', 'u3']);
    // чужой clientId (строка) по тексту не ищется
    note(runner, 'item/started', { turnId: 't1', item: { type: 'userMessage', id: 'z', clientId: 'другой', content: [{ type: 'text', text: 'b' }] } });
    assert.equal(runner.state.inflight.length, 2);
  } finally {
    done();
  }
});

test('codex runner: claimUser — clientId undefined / наш / чужой строковый; соответствие item.id -> uuid запоминается', async () => {
  const { runner, done } = await setup([startedTurn('t1')]);
  try {
    runner.send('a', 'u1');
    await waitFor(() => runner.state.stream, 'turn started');
    runner.state.inflight = [...runner.state.inflight, { uuid: 'u2', text: 'b', images: 0, at: 1 }, { uuid: 'u3', text: 'c', images: 0, at: 1 }];
    const um = (id: string, clientId: unknown, text: string) => ({ type: 'userMessage', id, clientId, content: [{ type: 'text', text }] });
    // clientId не прислан вовсе: по тексту
    assert.equal(runner.claimUser(um('i1', undefined, 'b')), 'u2');
    assert.equal(runner.userUuidOf('i1'), 'u2');
    // наш clientId: он и есть
    assert.equal(runner.claimUser(um('i2', 'u3', 'другой текст')), 'u3');
    // чужой строковый clientId по тексту не ищется (текст совпадает с ожидающим 'a')
    assert.equal(runner.claimUser(um('i3', 'чужой', 'a')), undefined);
    assert.equal(runner.userUuidOf('i3'), undefined);
    // повтор того же элемента — тот же ответ, даже когда inflight уже опустел
    runner.state.inflight = [];
    assert.equal(runner.claimUser(um('i1', null, 'b')), 'u2');
    assert.equal(runner.claimUser(um('i9', null, 'b')), undefined);
  } finally {
    done();
  }
});

test('codex runner: stream deltas are flushed before the state that follows them', async () => {
  const { runner, events, done } = await setup([]);
  try {
    note(runner, 'item/started', { turnId: 't1', item: { type: 'agentMessage', id: 'a1', text: '' } });
    note(runner, 'item/agentMessage/delta', { turnId: 't1', itemId: 'a1', delta: 'часть' });
    const before = events.length;
    await runner.setEffort('low');
    const fresh = events.slice(before).map((e) => e.type);
    assert.deepEqual(fresh, ['stream', 'runner']);
  } finally {
    done();
  }
});

test('codex runner: interrupt holds the queue at once, not after the chain settles', async () => {
  const { runner, done } = await setup([
    { expect: { method: 'turn/start' }, reply: { result: { turn: turn('t1') } }, emit: [started('t1')] },
    { expect: { method: 'turn/interrupt' }, reply: { result: {} } },
  ]);
  try {
    runner.send('x');
    const stopping = runner.interrupt();
    assert.equal((runner as any).queueHeld, true);
    await stopping;
    // свободный чат паузу не ставит
    const idle = await setup([]);
    try {
      await idle.runner.interrupt();
      assert.equal((idle.runner as any).queueHeld, false);
    } finally {
      idle.done();
    }
  } finally {
    done();
  }
});

test('codex runner: two failed sends come back in the order they were sent', async () => {
  const { runner, done } = await setup([
    { expect: { method: 'turn/start' }, reply: { error: { code: -1, message: 'раз' } } },
    { expect: { method: 'turn/start' }, reply: { error: { code: -1, message: 'два' } } },
  ]);
  try {
    runner.send('первое', 'u1');
    runner.send('второе', 'u2');
    await waitFor(() => runner.state.queued.length === 2, 'both back in the queue');
    assert.deepEqual(runner.state.queued.map((m) => m.uuid), ['u1', 'u2']);
  } finally {
    done();
  }
});

test('codex runner: failed sends go before ordinary queued messages', async () => {
  const { runner, done } = await setup([
    startedTurn('t1', 'u0'),
    { expect: { method: 'turn/steer' }, reply: { error: { code: -1, message: 'нет' } } },
  ]);
  try {
    runner.send('раз', 'u0');
    await up(runner, 'u0');
    runner.enqueue('в очереди', 'q1');
    runner.send('два', 'u2');
    await waitFor(() => runner.state.error, 'error shown');
    assert.deepEqual(runner.state.queued.map((m) => m.uuid), ['u2', 'q1']);
  } finally {
    done();
  }
});

test('codex runner: close and server exit unsubscribe from the app-server', async () => {
  const a = await setup([]);
  try {
    const before = (a.server as any).exitHandlers.length;
    a.runner.close();
    assert.equal((a.server as any).exitHandlers.length, before - 1);
  } finally {
    a.done();
  }
  const b = await setup([]);
  try {
    const before = (b.server as any).exitHandlers.length;
    (b.runner as any).onServerExit();
    assert.equal((b.server as any).exitHandlers.length, before - 1);
  } finally {
    b.done();
  }
});

test('codex runner: close during a failing steer does not start a new turn', async () => {
  const { runner, sent, done } = await setup([
    startedTurn('t1', 'u1'),
    { expect: { method: 'turn/steer' }, reply: { error: { code: -1, message: 'нет хода' } }, replyDelayMs: 200 },
  ]);
  try {
    runner.send('раз', 'u1');
    await up(runner, 'u1');
    runner.send('два', 'u2');
    await waitFor(() => sent('turn/steer').length, 'steer sent');
    note(runner, 'turn/completed', { turn: turn('t1') }); // ход кончился: после ошибки steer пошёл бы turn/start
    runner.close();
    await (runner as any).chain;
    assert.equal(sent('turn/start').length, 1);
    assert.equal(runner.state.queued.length, 0);
  } finally {
    done();
  }
});

// ---- запросы разрешений и вопросы ----

const srvReq = (method: string, params: object, extra: object = {}) => ({ serverRequest: { method, params: { threadId: TH, turnId: 't1', itemId: 'i1', ...params } }, ...extra });
const response = (sent: () => any[], id: string) => sent().find((m) => m.method === undefined && m.id === id);
const lastEnd = [{ emit: [completed('t1')] }];

test('codex runner: command approval becomes a Bash pending request and accept answers the server', async () => {
  const { runner, sent, turnEnds, done } = await setup(
    [startedTurn('t1'), srvReq('item/commandExecution/requestApproval', { command: 'ls -la', reason: 'нужен список', cwd: '/x', networkApprovalContext: { host: 'example.com', protocol: 'https' } }), ...lastEnd],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'запрос разрешения');
    const [req] = runner.state.pending;
    assert.equal(req.toolName, 'Bash');
    assert.deepEqual(req.input, { command: 'ls -la', description: 'нужен список' });
    assert.equal(req.toolUseId, 'i1');
    assert.equal(req.canAlwaysAllow, false); // сетевое одобрение: «всегда» не предлагается
    assert.match(req.decisionReason ?? '', /example\.com/);
    assert.equal(runner.state.status, 'requires_action');
    assert.equal(await runner.respond('нет-такого', { decision: 'allow' }), false);
    assert.equal(await runner.respond(req.id, { decision: 'allow' }), true);
    assert.equal(runner.state.pending.length, 0);
    assert.equal(runner.state.status, 'running');
    await waitFor(() => turnEnds().length, 'конец хода');
    assert.deepEqual(response(sent, 'srv-1').result, { decision: 'accept' });
    assert.equal(runner.state.error, undefined);
  } finally {
    done();
  }
});

test('codex runner: allow_always answers acceptForSession, deny answers decline', async () => {
  const { runner, sent, turnEnds, done } = await setup(
    [
      startedTurn('t1'),
      { emit: [ev('item/started', { turnId: 't1', item: { type: 'fileChange', id: 'f1', status: 'inProgress', changes: [{ path: '/a.txt', kind: { type: 'add' }, diff: '+hi' }, { path: '/b.txt', kind: { type: 'update', move_path: null }, diff: '-a\n+b' }] } })] },
      srvReq('item/fileChange/requestApproval', { itemId: 'f1', reason: 'запись' }),
      srvReq('item/commandExecution/requestApproval', { itemId: 'c1', command: 'rm x' }),
      srvReq('item/commandExecution/requestApproval', { itemId: 'c2', command: 'ls' }),
      ...lastEnd,
    ],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'запрос на правку');
    const [edit] = runner.state.pending;
    assert.equal(edit.toolName, 'Edit');
    assert.equal(edit.toolUseId, 'f1');
    assert.equal(edit.canAlwaysAllow, true);
    assert.deepEqual(edit.input, { file_path: '/a.txt', old_string: 'a', new_string: '+hi\nb', files: [{ path: '/a.txt', kind: 'add', move_path: undefined, old: '', new: '+hi' }, { path: '/b.txt', kind: 'update', move_path: undefined, old: 'a', new: 'b' }] });
    await runner.respond(edit.id, { decision: 'allow_always' });
    await waitFor(() => runner.state.pending.length, 'второй запрос');
    await runner.respond(runner.state.pending[0].id, { decision: 'deny', message: 'нет' });
    await waitFor(() => runner.state.pending.length, 'третий запрос');
    await runner.respond(runner.state.pending[0].id, { decision: 'allow_always' });
    await waitFor(() => turnEnds().length, 'конец хода');
    assert.deepEqual(response(sent, 'srv-1').result, { decision: 'acceptForSession' });
    assert.deepEqual(response(sent, 'srv-2').result, { decision: 'decline' });
    assert.deepEqual(response(sent, 'srv-3').result, { decision: 'acceptForSession' });
  } finally {
    done();
  }
});

test('codex runner: permissions request grants the asked profile for the turn, deny grants nothing', async () => {
  const want = { network: { enabled: true }, fileSystem: { read: null, write: ['/data'] } };
  const { runner, sent, turnEnds, done } = await setup(
    [startedTurn('t1'), srvReq('item/permissions/requestApproval', { cwd: '/w', reason: 'сеть', permissions: want }), srvReq('item/permissions/requestApproval', { cwd: '/w', reason: 'ещё', permissions: want }), ...lastEnd],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'запрос прав');
    const [req] = runner.state.pending;
    assert.equal(req.toolName, 'Permissions');
    assert.equal(req.decisionReason, 'сеть');
    assert.deepEqual(req.input, { network: want.network, fileSystem: want.fileSystem, cwd: '/w' });
    assert.equal(req.canAlwaysAllow, false);
    await runner.respond(req.id, { decision: 'allow_always' }); // «всегда» для прав не предлагается: только на ход
    await waitFor(() => runner.state.pending.length, 'второй запрос прав');
    await runner.respond(runner.state.pending[0].id, { decision: 'deny' });
    await waitFor(() => turnEnds().length, 'конец хода');
    assert.deepEqual(response(sent, 'srv-1').result, { permissions: want, scope: 'turn' });
    assert.deepEqual(response(sent, 'srv-2').result, { permissions: {}, scope: 'turn' });
  } finally {
    done();
  }
});

test('codex runner: user input answers map back to question ids', async () => {
  const questions = [
    { id: 'q-db', header: 'БД', question: 'Какую базу?', isOther: true, isSecret: false, options: [{ label: 'sqlite', description: 'файл' }, { label: 'pg', description: 'сервер' }] },
    { id: 'q-name', header: 'Имя', question: 'Как назвать?', isOther: true, isSecret: false, options: null },
  ];
  const { runner, sent, turnEnds, done } = await setup(
    [startedTurn('t1'), srvReq('item/tool/requestUserInput', { questions, isBlocking: true, autoResolutionMs: null }), srvReq('item/tool/requestUserInput', { questions, isBlocking: true, autoResolutionMs: null }), ...lastEnd],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'вопрос');
    const [req] = runner.state.pending;
    assert.equal(req.toolName, 'AskUserQuestion');
    assert.equal(req.canAlwaysAllow, false);
    assert.deepEqual((req.input as any).questions, [
      { header: 'БД', question: 'Какую базу?', options: questions[0].options, multiSelect: false },
      { header: 'Имя', question: 'Как назвать?', options: [], multiSelect: false },
    ]);
    // ответы — по тексту вопроса; неизвестный текст отбрасывается
    await runner.respond(req.id, { decision: 'allow', answers: { 'Какую базу?': 'pg', 'Как назвать?': 'мой', 'лишний': 'x' } });
    await waitFor(() => runner.state.pending.length, 'второй вопрос');
    await runner.respond(runner.state.pending[0].id, { decision: 'deny' });
    await waitFor(() => turnEnds().length, 'конец хода');
    assert.deepEqual(response(sent, 'srv-1').result, { answers: { 'q-db': { answers: ['pg'] }, 'q-name': { answers: ['мой'] } } });
    assert.deepEqual(response(sent, 'srv-2').result, { answers: {} });
  } finally {
    done();
  }
});

test('codex runner: MCP elicitation form becomes a question, other modes are declined', async () => {
  const form = {
    serverName: 'srv',
    mode: 'form',
    _meta: null,
    message: 'Настройка',
    requestedSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', title: 'Среда', oneOf: [{ const: 'prod', title: 'Боевая' }, { const: 'dev', title: 'Тест' }] },
        dry: { type: 'boolean', title: 'Пробный запуск' },
        n: { type: 'integer', title: 'Сколько' },
      },
    },
  };
  const { runner, sent, turnEnds, done } = await setup(
    [
      startedTurn('t1'),
      srvReq('mcpServer/elicitation/request', form),
      srvReq('mcpServer/elicitation/request', { serverName: 'srv', mode: 'url', _meta: null, message: 'открой', url: 'http://x', elicitationId: 'e' }),
      srvReq('mcpServer/elicitation/request', { ...form, requestedSchema: { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } } } }),
      ...lastEnd,
    ],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'вопрос MCP');
    const [req] = runner.state.pending;
    assert.equal(req.toolName, 'AskUserQuestion');
    const qs = (req.input as any).questions;
    assert.deepEqual(qs.map((q: any) => q.question), ['Настройка\nСреда', 'Пробный запуск', 'Сколько']);
    assert.deepEqual(qs[0].options.map((o: any) => o.label), ['Боевая', 'Тест']);
    await runner.respond(req.id, { decision: 'allow', answers: { 'Настройка\nСреда': 'Тест', 'Пробный запуск': 'Нет', 'Сколько': '3' } });
    await waitFor(() => turnEnds().length, 'конец хода'); // url и массив отклонены без карточки
    assert.deepEqual(response(sent, 'srv-1').result, { action: 'accept', content: { env: 'dev', dry: false, n: 3 }, _meta: null });
    assert.equal(response(sent, 'srv-2').result.action, 'decline');
    assert.equal(response(sent, 'srv-3').result.action, 'decline');
  } finally {
    done();
  }
});

test('codex runner: interrupt cancels open approvals', async () => {
  const { runner, sent, done } = await setup([
    startedTurn('t1'),
    srvReq('item/commandExecution/requestApproval', { command: 'sleep 9' }),
    { expect: { method: 'turn/interrupt' }, reply: { result: {} }, async: true }, // порядок «ответ / interrupt» не важен
  ], { route: true });
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'запрос разрешения');
    await runner.interrupt();
    await waitFor(() => response(sent, 'srv-1'), 'ответ серверу');
    assert.deepEqual(response(sent, 'srv-1').result, { decision: 'cancel' });
    assert.equal(runner.state.pending.length, 0);
    assert.equal(runner.state.status, 'running'); // ход закончится уведомлением Codex
    assert.equal(sent('turn/interrupt').length, 1);
  } finally {
    done();
  }
});

test('codex runner: a turn that ends cancels open approvals', async () => {
  const { runner, sent, turnEnds, done } = await setup(
    [startedTurn('t1'), srvReq('item/commandExecution/requestApproval', { command: 'x' })],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'запрос разрешения');
    note(runner, 'turn/completed', { turn: turn('t1', 'interrupted') }); // Codex закрыл ход, не дожидаясь ответа
    await waitFor(() => response(sent, 'srv-1'), 'ответ серверу');
    assert.deepEqual(response(sent, 'srv-1').result, { decision: 'cancel' });
    assert.equal(runner.state.pending.length, 0);
    assert.equal(runner.state.status, 'idle');
    assert.equal(turnEnds().length, 1);
  } finally {
    done();
  }
});

test('codex runner: requests for another thread, outside a turn or after close are not shown', async () => {
  const { runner, done } = await setup([]);
  try {
    const p = { threadId: TH, turnId: 't1', itemId: 'i1', command: 'x' };
    // без отказа запрос повис бы карточкой: тогда тест падает, а не ждёт ответа вечно
    const req = (m: string, params: object) => Promise.race([runner.onServerRequest(m, params), new Promise((_, no) => setTimeout(() => no(new Error('запрос повис')), 1500).unref())]);
    assert.deepEqual(await req('item/commandExecution/requestApproval', p), { decision: 'cancel' }); // чат свободен
    runner.send('x'); // статус running (turn/start уйдёт в пустой сценарий и вернёт ошибку, но статус уже занят)
    // чужой тред: обычный отказ, `cancel` прервал бы там ход
    const other = { ...p, threadId: 'другой' };
    assert.deepEqual(await req('item/commandExecution/requestApproval', other), { decision: 'decline' });
    assert.deepEqual(await req('item/fileChange/requestApproval', other), { decision: 'decline' });
    assert.deepEqual(await req('item/permissions/requestApproval', other), { permissions: {}, scope: 'turn' });
    assert.deepEqual(await req('mcpServer/elicitation/request', other), { action: 'decline', content: null, _meta: null });
    assert.equal(runner.state.pending.length, 0);
    // закрытый раннер не показывает запросы, даже если статус остался «занят»
    (runner as any).closed = true;
    assert.deepEqual(await req('item/commandExecution/requestApproval', p), { decision: 'cancel' });
    (runner as any).closed = false;
    runner.close();
    assert.deepEqual(await req('item/tool/requestUserInput', p), { answers: {} });
    assert.equal(runner.state.pending.length, 0);
    await assert.rejects(runner.onServerRequest('что/то', p), /Неизвестный запрос/);
  } finally {
    done();
  }
});

const fcItem = (id: string, changes: object[]) => ({ emit: [ev('item/started', { turnId: 't1', item: { type: 'fileChange', id, status: 'inProgress', changes } })] });

test('codex runner: file change card shows moves and deletions, unknown changes are marked', async () => {
  const { runner, sent, turnEnds, done } = await setup(
    [
      startedTurn('t1'),
      fcItem('f1', [{ path: '/a.txt', kind: { type: 'update', move_path: '/b.txt' }, diff: '+x' }, { path: '/old.txt', kind: { type: 'delete' }, diff: 'СОДЕРЖИМОЕ' }]),
      srvReq('item/fileChange/requestApproval', { itemId: 'f1' }),
      srvReq('item/fileChange/requestApproval', { itemId: 'нет-такого', reason: 'причина' }),
      srvReq('item/fileChange/requestApproval', { itemId: 'нет-такого', reason: 'причина', grantRoot: '/root' }),
      fcItem('f2', [{ path: '/c.txt', kind: { type: 'add' }, diff: '+c' }]),
      srvReq('item/fileChange/requestApproval', { itemId: 'f2', grantRoot: '/root' }),
      ...lastEnd,
    ],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'запрос на правку');
    let [req] = runner.state.pending;
    const input = req.input as any;
    assert.equal(input.file_path, '/a.txt');
    assert.equal(input.old_string, 'СОДЕРЖИМОЕ', 'содержимое удаляемого файла — «было», а не добавление');
    assert.equal(input.new_string, 'x');
    assert.deepEqual(input.files, [{ path: '/a.txt', kind: 'update', move_path: '/b.txt', old: '', new: 'x' }, { path: '/old.txt', kind: 'delete', move_path: undefined, old: 'СОДЕРЖИМОЕ', new: '' }]);
    assert.match(req.description ?? '', /Перенос: \/a\.txt → \/b\.txt/);
    assert.match(req.description ?? '', /Удаление файла: \/old\.txt/);
    assert.equal(req.canAlwaysAllow, true);
    await runner.respond(req.id, { decision: 'allow' });
    await waitFor(() => runner.state.pending.length, 'запрос без списка изменений');
    [req] = runner.state.pending;
    assert.equal((req.input as any).unknown, true);
    assert.notEqual((req.input as any).file_path, '');
    assert.match(req.title ?? '', /Изменения неизвестны/);
    assert.match(req.description ?? '', /Изменения неизвестны/);
    assert.match(req.description ?? '', /причина/);
    assert.equal(req.canAlwaysAllow, false);
    await runner.respond(req.id, { decision: 'allow_always' }); // кнопки нет: даже если пришло, это обычное «разрешить»
    await waitFor(() => runner.state.pending.length, 'неизвестные изменения с grantRoot');
    await runner.respond(runner.state.pending[0].id, { decision: 'allow' });
    await waitFor(() => runner.state.pending.length, 'запись в корень');
    [req] = runner.state.pending;
    assert.equal(req.canAlwaysAllow, false, 'запись в корень «до конца сессии» одной кнопкой «всегда» не даётся');
    assert.match(req.decisionReason ?? '', /\/root/);
    await runner.respond(req.id, { decision: 'allow_always' });
    await waitFor(() => turnEnds().length, 'конец хода');
    assert.deepEqual(response(sent, 'srv-1').result, { decision: 'accept' });
    assert.deepEqual(response(sent, 'srv-2').result, { decision: 'accept' });
    assert.deepEqual(response(sent, 'srv-4').result, { decision: 'accept' });
  } finally {
    done();
  }
});

test('codex runner: writeStdin and network approvals have no always button', async () => {
  const { runner, sent, turnEnds, done } = await setup(
    [
      startedTurn('t1'),
      srvReq('item/commandExecution/requestApproval', { kind: 'writeStdin', command: null }),
      srvReq('item/commandExecution/requestApproval', { command: 'curl x', networkApprovalContext: { host: 'x.org', protocol: 'https' } }),
      ...lastEnd,
    ],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'ввод в терминал');
    let [req] = runner.state.pending;
    assert.equal(req.canAlwaysAllow, false);
    assert.match(req.title ?? '', /ввод/i);
    await runner.respond(req.id, { decision: 'allow_always' });
    await waitFor(() => runner.state.pending.length, 'сетевой запрос');
    [req] = runner.state.pending;
    assert.equal(req.canAlwaysAllow, false);
    await runner.respond(req.id, { decision: 'allow_always' });
    await waitFor(() => turnEnds().length, 'конец хода');
    assert.deepEqual(response(sent, 'srv-1').result, { decision: 'accept' });
    assert.deepEqual(response(sent, 'srv-2').result, { decision: 'accept' });
  } finally {
    done();
  }
});

test('codex runner: after interrupt() new requests get no card, the flag clears when the turn ends', async () => {
  const { runner, sent, done } = await setup([startedTurn('t1'), { expect: { method: 'turn/interrupt' }, reply: { result: {} } }]);
  try {
    runner.send('x');
    await waitFor(() => runner.state.stream, 'ход начался');
    const stop = runner.interrupt(); // синхронно: до await chain
    assert.deepEqual(await Promise.race([runner.onServerRequest('item/commandExecution/requestApproval', { threadId: TH, itemId: 'i', command: 'x' }), sleep(1500).then(() => 'повис')]), { decision: 'cancel' });
    assert.equal(runner.state.pending.length, 0);
    await stop;
    assert.equal(sent('turn/interrupt').length, 1);
    note(runner, 'turn/completed', { turn: turn('t1', 'interrupted') });
    assert.equal((runner as any).interrupting, false);
  } finally {
    done();
  }
});

test('codex runner: interrupt on a chat without a turn does not leave the flag set', async () => {
  const { runner, done } = await setup([]);
  try {
    runner.state.status = 'running'; // идёт что-то без хода (например, /compact)
    await runner.interrupt();
    assert.equal((runner as any).interrupting, false);
  } finally {
    done();
  }
});

test('codex runner: respond twice, or after interrupt, returns false', async () => {
  const { runner, sent, done } = await setup([
    startedTurn('t1'),
    srvReq('item/commandExecution/requestApproval', { command: 'a' }),
    srvReq('item/commandExecution/requestApproval', { command: 'b' }),
    { expect: { method: 'turn/interrupt' }, reply: { result: {} }, async: true },
  ], { route: true });
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'первый запрос');
    const first = runner.state.pending[0].id;
    assert.equal(await runner.respond(first, { decision: 'allow' }), true);
    assert.equal(await runner.respond(first, { decision: 'deny' }), false);
    await waitFor(() => runner.state.pending.length, 'второй запрос');
    const second = runner.state.pending[0].id;
    await runner.interrupt();
    assert.equal(await runner.respond(second, { decision: 'allow' }), false);
    await waitFor(() => response(sent, 'srv-2'), 'ответ серверу');
    assert.deepEqual(response(sent, 'srv-1').result, { decision: 'accept' }, 'повторный ответ ничего не меняет');
    assert.deepEqual(response(sent, 'srv-2').result, { decision: 'cancel' });
  } finally {
    done();
  }
});

test('codex runner: close and server exit answer a waiting request with cancel', async () => {
  for (const how of ['close', 'exit'] as const) {
    const { runner, sent, done } = await setup([startedTurn('t1'), srvReq('item/commandExecution/requestApproval', { command: 'a' }), { expect: { method: 'turn/interrupt' }, reply: { result: {} }, async: true }], { route: true });
    try {
      runner.send('x');
      await waitFor(() => runner.state.pending.length, 'запрос разрешения');
      if (how === 'close') runner.close();
      else (runner as any).onServerExit();
      await waitFor(() => response(sent, 'srv-1'), `ответ серверу (${how})`);
      assert.deepEqual(response(sent, 'srv-1').result, { decision: 'cancel' });
      assert.equal(runner.state.pending.length, 0);
    } finally {
      done();
    }
  }
});

test('codex runner: empty answers are skipped, questions with the same text stay distinct', async () => {
  const q = (id: string, question: string) => ({ id, header: 'h', question, isOther: true, isSecret: false, options: null });
  const { runner, sent, turnEnds, done } = await setup(
    [startedTurn('t1'), srvReq('item/tool/requestUserInput', { questions: [q('a', 'Q?'), q('b', 'Q?'), q('c', 'Другой?')], isBlocking: true, autoResolutionMs: null }), ...lastEnd],
    { route: true },
  );
  try {
    runner.send('x');
    await waitFor(() => runner.state.pending.length, 'вопрос');
    const [req] = runner.state.pending;
    assert.deepEqual((req.input as any).questions.map((x: any) => x.question), ['Q?', 'Q? ', 'Другой?']);
    await runner.respond(req.id, { decision: 'allow', answers: { 'Q?': 'один', 'Q? ': 'два', 'Другой?': '' } });
    await waitFor(() => turnEnds().length, 'конец хода');
    assert.deepEqual(response(sent, 'srv-1').result, { answers: { a: { answers: ['один'] }, b: { answers: ['два'] } } });
  } finally {
    done();
  }
});
