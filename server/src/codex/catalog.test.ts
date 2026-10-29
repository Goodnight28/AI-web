import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppServer } from './appserver.ts';
import { CodexCatalog, mergeSessions } from './catalog.ts';
import { usageReport } from '../usage.ts';
import { CodexSubagentRollouts } from './subagent-rollouts.ts';

const FAKE = path.join(import.meta.dirname, 'fake-appserver.ts');

const thread = (id: string, o: Record<string, unknown> = {}) => ({
  id, forkedFromId: null, parentThreadId: null, preview: `prompt ${id}`, ephemeral: false, modelProvider: 'openai', model: 'gpt-5', reasoningEffort: null,
  createdAt: 1760000000, updatedAt: 1760000100, recencyAt: null, status: { type: 'idle' }, path: null, cwd: '/tmp/proj', cliVersion: '1', originator: null,
  source: 'appServer', threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: null, turns: [], ...o,
});
const page = (data: unknown[], nextCursor: string | null = null) => ({ data, nextCursor, backwardsCursor: null });
const usage = (threadId: string, total: number, last: number) => ({
  method: 'thread/tokenUsage/updated',
  params: {
    threadId, turnId: 't1',
    tokenUsage: {
      total: { totalTokens: total, inputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 5, outputTokens: 70, reasoningOutputTokens: 0 },
      last: { totalTokens: last, inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0 },
      modelContextWindow: 200000,
    },
  },
});

test('Codex expense report uses recorded activity instead of thread update date and current model', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-10-25T12:00:00Z'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-cat-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, [
    { type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
    ...['2026-09-01T12:00:00Z', '2026-10-24T12:00:00Z'].map((timestamp, i) => ({
      timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: (i + 1) * 1000, cached_input_tokens: (i + 1) * 400, output_tokens: (i + 1) * 70 },
      } },
    })),
  ].map((r) => JSON.stringify(r) + '\n').join(''));
  const st = stub(() => page([thread('a', { path: file, name: 'Dated chat', model: 'gpt-6-astra', updatedAt: Date.now() / 1000 })]));
  const cat = new CodexCatalog(() => st.server);
  t.after(() => cat.stop());
  await cat.refresh();
  const report = usageReport(cat, 7, 'UTC', null);
  assert.ok(Math.abs(report.total.cost - 0.00194) < 1e-10);
  assert.equal(report.total.input, 600);
  assert.equal(report.sessions[0].title, 'Dated chat');
  assert.equal(report.byModel[0].model, 'gpt-6.1-sol');
  assert.equal(report.byDay.find((d) => d.day === '2026-10-24')!.u.input, 600);
  await cat.refresh();
  assert.deepEqual(usageReport(cat, 7, 'UTC', null), report);
});

async function waitFor(cond: () => unknown, what: string, ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function setup(steps: unknown[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-cat-'));
  const scenario = path.join(dir, 's.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scenario, JSON.stringify(steps));
  fs.writeFileSync(log, '');
  const server = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [FAKE, scenario], env: { FAKE_APPSERVER_LOG: log }, requestTimeoutMs: 30_000 });
  await server.start();
  const cat = new CodexCatalog(() => server);
  return { cat, server, log, close: () => { cat.stop(); server.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

/** Заглушка AppServer: считает запросы и подписки, ответы — из очереди функций. */
function stub(handler: (method: string, params: any, n: number) => unknown) {
  const handlers = new Set<(m: string, p: any) => void>();
  const calls: Array<{ method: string; params: any }> = [];
  const s = {
    running: true,
    request: async (method: string, params: any) => {
      calls.push({ method, params });
      return handler(method, params, calls.length);
    },
    onNotification: (h: (m: string, p: any) => void) => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
  };
  return { server: s as unknown as AppServer, calls, handlers, emit: (m: string, p: unknown) => handlers.forEach((h) => h(m, p)) };
}

test('Codex chat and expense report include descendants once, with their own prices and dates', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-10-26T12:00:00Z'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-cat-children-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
  const [root, child, nested, orphan, cycleA, cycleB, other] = ids;
  const write = (id: string, parentId: string | null, model: string, archived = false) => {
    const dir = archived ? path.join(home, 'archived_sessions') : path.join(home, 'sessions', '2026', '10', '25');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-10-25T12-00-00-${id}.jsonl`);
    fs.writeFileSync(file, [
      { type: 'session_meta', payload: { id, source: parentId ? { subagent: { thread_spawn: { parent_thread_id: parentId } } } : 'vscode' } },
      { type: 'turn_context', payload: { model } },
      { timestamp: '2026-10-25T12:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 70 },
        last_token_usage: { total_tokens: 1070 }, model_context_window: 475000,
      } } },
    ].map((r) => JSON.stringify(r) + '\n').join(''));
    return file;
  };
  const rootPath = write(root, null, 'gpt-6.1-sol');
  const childPath = write(child, root, 'gpt-6-astra');
  write(nested, child, 'gpt-6-luna', true);
  write(orphan, 'missing', 'gpt-6-astra');
  write(cycleA, cycleB, 'gpt-6-astra');
  write(cycleB, cycleA, 'gpt-6-astra');
  const otherPath = write(other, null, 'gpt-6.1-sol');
  // The same child can temporarily exist in both locations during archival.
  write(child, root, 'gpt-6-astra', true);
  const st = stub(() => page([thread(root, { path: rootPath }), thread(other, { path: otherPath })]));
  const create = () => new CodexCatalog(() => st.server, 5000, 5000, new CodexSubagentRollouts(home, 0));
  const cat = create();
  t.after(() => cat.stop());
  await cat.refresh();
  const a = cat.get(root)!;
  assert.ok(Math.abs(a.cost - 0.011939) < 1e-10);
  assert.deepEqual(a.tokens, { cost: a.cost, input: 1800, cacheRead: 1200, cacheWrite: 0, output: 210 });
  assert.equal(a.contextTokens, 1070, 'descendants do not inflate the context meter');
  assert.equal(cat.list().length, 2, 'children remain hidden from the sidebar');
  assert.ok(Math.abs(cat.get(other)!.cost - 0.00194) < 1e-10);
  const report = usageReport(cat, 7, 'UTC', null);
  assert.ok(Math.abs(report.total.cost - 0.013879) < 1e-10);
  assert.equal(report.sessions.length, 2);
  assert.deepEqual(report.byModel.map((m) => m.model).sort(), ['gpt-6-astra', 'gpt-6-luna', 'gpt-6.1-sol'].sort());
  assert.equal(report.byDay.find((d) => d.day === '2026-10-25')!.u.output, 280);
  const live = usage(root, 1070, 900);
  live.params.tokenUsage.total.cacheWriteInputTokens = 0;
  st.emit(live.method, live.params);
  assert.equal(cat.get(root)!.tokens.input, 1800, 'live root usage must retain stored child usage');
  assert.equal(cat.get(root)!.contextTokens, 900);
  await cat.refresh();
  assert.equal(cat.get(root)!.cost, a.cost, 'refresh must not double count');
  fs.appendFileSync(childPath, JSON.stringify({ timestamp: '2026-10-26T11:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 2000, cached_input_tokens: 800, output_tokens: 140 },
  } } }) + '\n');
  await cat.refresh();
  assert.ok(Math.abs(cat.get(root)!.cost - 0.021839) < 1e-10);
  assert.equal(usageReport(cat, 7, 'UTC', null).byDay.find((d) => d.day === '2026-10-26')!.u.output, 70, 'new child work keeps its own timestamp');
  const restored = create();
  t.after(() => restored.stop());
  await restored.refresh();
  assert.deepEqual(restored.get(root)!.tokens, cat.get(root)!.tokens, 'accounting survives a new catalog');
});

test('thread/list: субагентский тред не попадает, engine, заголовок, время в мс, has/get', async () => {
  const s = await setup([
    { expect: { method: 'thread/list' }, reply: { result: page([
      thread('a', { name: 'Моё имя', preview: 'первый запрос' }),
      thread('sub', { parentThreadId: 'a' }),
      thread('b', { preview: '  много\n  пробелов  ', createdAt: 1760000050, updatedAt: 1760000060, name: null }),
      thread('c', { preview: '', name: null }),
    ]) } },
  ]);
  try {
    await s.cat.refresh();
    const list = s.cat.list();
    assert.deepEqual(list.map((x) => x.id).sort(), ['a', 'b', 'c']);
    assert.ok(list.every((x) => x.engine === 'codex' && x.cost === 0));
    assert.equal(s.cat.has('sub'), false);
    assert.equal(s.cat.get('sub'), undefined);
    const a = s.cat.get('a')!;
    assert.deepEqual([a.title, a.titleSource, a.cwd, a.createdAt, a.updatedAt, a.lastModel], ['Моё имя', 'custom', '/tmp/proj', 1760000000_000, 1760000100_000, 'gpt-5']);
    const b = s.cat.get('b')!;
    assert.deepEqual([b.title, b.titleSource, b.createdAt, b.updatedAt], ['много пробелов', 'prompt', 1760000050_000, 1760000060_000]);
    assert.deepEqual([s.cat.get('c')!.title, s.cat.get('c')!.titleSource], ['Без названия', 'none']);
    assert.equal(s.cat.has('a'), true);
    const req = fs.readFileSync(s.log, 'utf8').split('\n').filter((l) => l.includes('"thread/list"')).map((l) => JSON.parse(l).params);
    assert.equal(req[0].archived, undefined);
    assert.deepEqual(req[0].sourceKinds, ['cli', 'vscode']);
    assert.equal(req[0].useStateDbOnly, undefined); // первый обход полный
  } finally {
    s.close();
  }
});

test('пагинация: идём по nextCursor до конца', async () => {
  const st = stub((_m, p, n) => (n === 1 ? page([thread('a')], 'cur1') : page([thread('b')])));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  assert.deepEqual(cat.list().map((x) => x.id).sort(), ['a', 'b']);
  assert.equal(st.calls.length, 2);
  assert.equal(st.calls[0].params.cursor, undefined);
  assert.equal(st.calls[1].params.cursor, 'cur1');
  cat.stop();
});

test('переименование: thread/name/set и сразу новый заголовок', async () => {
  const s = await setup([
    { expect: { method: 'thread/list' }, reply: { result: page([thread('a')]) } },
    { expect: { method: 'thread/name/set', params: { threadId: 'a', name: 'Новое' } }, reply: { result: {} } },
  ]);
  try {
    await s.cat.refresh();
    await s.cat.rename('a', 'Новое');
    assert.deepEqual([s.cat.get('a')!.title, s.cat.get('a')!.titleSource], ['Новое', 'custom']);
  } finally {
    s.close();
  }
});

test('переименование: ошибка app-server пробрасывается, заголовок не меняется; без сервера — ошибка', async () => {
  const st = stub((m) => { if (m === 'thread/name/set') throw new Error('нет такого'); return page([thread('a')]); });
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  await assert.rejects(cat.rename('a', 'X'), /нет такого/);
  assert.equal(cat.get('a')!.title, 'prompt a');
  await assert.rejects(new CodexCatalog(() => null).rename('a', 'X'), /Codex не запущен/);
});

test('background and manual renames are serialized so the manual name survives either order', async () => {
  for (const manualFirst of [true, false]) {
    const names: string[] = [];
    const st = stub(async (method, params) => {
      if (method === 'thread/list') return page([thread('a')]);
      names.push(params.name);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {};
    });
    const cat = new CodexCatalog(() => st.server);
    await cat.refresh();
    const jobs = manualFirst
      ? [cat.rename('a', 'Моё название'), cat.renameIfUnnamed('a', 'Автоматическое')]
      : [cat.renameIfUnnamed('a', 'Автоматическое'), cat.rename('a', 'Моё название')];
    await Promise.all(jobs);
    assert.equal(cat.get('a')?.title, 'Моё название');
    assert.deepEqual(names, manualFirst ? ['Моё название'] : ['Автоматическое', 'Моё название']);
    cat.stop();
  }
});

test('токены и контекст — из thread/tokenUsage/updated; чужие и битые уведомления игнорируются', async () => {
  const st = stub(() => page([thread('a')]));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  assert.equal(cat.get('a')!.contextTokens, undefined);
  st.emit('thread/tokenUsage/updated', { threadId: 'a', tokenUsage: null });
  st.emit(usage('zzz', 1, 1).method, usage('zzz', 1, 1).params);
  assert.equal(cat.get('a')!.contextTokens, undefined);
  st.emit(usage('a', 1475, 900).method, usage('a', 1475, 900).params);
  const a = cat.get('a')!;
  assert.equal(a.contextTokens, 900);
  assert.equal(a.contextWindow, 200000);
  assert.deepEqual(a.tokens, { cost: 0, input: 600, output: 70, cacheRead: 400, cacheWrite: 5 });
  // следующее обновление списка токены не стирает
  await cat.refresh();
  assert.equal(cat.get('a')!.contextTokens, 900);
  assert.equal(cat.get('a')!.contextWindow, 200000);
  // окно неизвестно (null) или нулевое — поля нет, веб считает по имени модели
  for (const w of [null, 0]) {
    const u = usage('a', 1, 2);
    st.emit(u.method, { ...u.params, tokenUsage: { ...u.params.tokenUsage, modelContextWindow: w } });
    assert.equal(cat.get('a')!.contextWindow, undefined);
    assert.equal(cat.get('a')!.contextTokens, 2);
  }
  cat.stop();
});

test('стоимость из истории видна без уведомления, переживает обновления и новый каталог', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-cat-cost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl');
  const u = usage('a', 1070, 1070).params.tokenUsage;
  fs.writeFileSync(file, [
    { type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
    { type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 70 },
      last_token_usage: { total_tokens: 1070 }, model_context_window: 475000,
    } } },
  ].map((r) => JSON.stringify(r) + '\n').join(''));
  const st = stub(() => page([thread('a', { path: file, model: 'gpt-6.1-sol' })]));
  const cat = new CodexCatalog(() => st.server);
  t.after(() => cat.stop());
  await cat.refresh();
  const first = cat.get('a')!;
  assert.ok(Math.abs(first.cost - 0.00194) < 1e-10);
  assert.equal(first.tokens.cost, first.cost);
  assert.equal(first.tokens.input, 600);
  assert.equal(first.contextTokens, 1070);
  st.emit('thread/tokenUsage/updated', { threadId: 'a', tokenUsage: u });
  assert.equal(cat.get('a')!.cost, first.cost);
  assert.equal(cat.get('a')!.tokens.cost, first.cost);
  await cat.refresh();
  assert.equal(cat.get('a')!.cost, first.cost);
  const restored = new CodexCatalog(() => st.server);
  t.after(() => restored.stop());
  await restored.refresh();
  assert.equal(restored.get('a')!.cost, first.cost);
});

test('thread/started, name/updated, deleted', async () => {
  const st = stub(() => page([thread('a')]));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  st.emit('thread/started', { thread: thread('n', { name: 'Новый' }) });
  st.emit('thread/started', { thread: thread('sub', { parentThreadId: 'a' }) });
  assert.deepEqual(cat.list().map((x) => x.id).sort(), ['a', 'n']);
  st.emit('thread/name/updated', { threadId: 'a', threadName: 'Переименован' });
  assert.equal(cat.get('a')!.title, 'Переименован');
  st.emit('thread/name/updated', { threadId: 'a' });
  assert.equal(cat.get('a')!.title, 'prompt a');
  st.emit('thread/name/updated', { threadId: 'нет', threadName: 'x' });
  st.emit('thread/deleted', { threadId: 'a' });
  assert.equal(cat.has('a'), false);
  cat.stop();
});

test('ошибка thread/list: прежний список остаётся, сервер не падает, ошибка в логе', async () => {
  let fail = false;
  const st = stub(() => { if (fail) throw new Error('boom'); return page([thread('a')]); });
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  fail = true;
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(' '));
  try {
    await cat.refresh();
  } finally {
    console.error = orig;
  }
  assert.deepEqual(cat.list().map((x) => x.id), ['a']);
  assert.ok(logged.some((l) => l.includes('boom')));
  cat.stop();
});

test('ошибка на второй странице не оставляет половину списка', async () => {
  let round = 0;
  const st = stub((_m, p) => {
    if (round === 0) return p.cursor ? page([thread('b')]) : page([thread('a')], 'c');
    if (!p.cursor) return page([thread('x')], 'c');
    throw new Error('boom');
  });
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  round = 1;
  const orig = console.error;
  console.error = () => {};
  try {
    await cat.refresh();
  } finally {
    console.error = orig;
  }
  assert.deepEqual(cat.list().map((x) => x.id).sort(), ['a', 'b']);
  cat.stop();
});

test('без сервера каталог пуст и ничего не запрашивает; сервер пропал — список очищается', async () => {
  const st = stub(() => page([thread('a')]));
  let cur: AppServer | null = null;
  const cat = new CodexCatalog(() => cur);
  await cat.refresh();
  assert.deepEqual(cat.list(), []);
  assert.equal(st.calls.length, 0);
  cur = st.server;
  await cat.refresh();
  assert.equal(cat.list().length, 1);
  cur = null;
  await cat.refresh();
  assert.deepEqual(cat.list(), []);
  assert.equal(st.handlers.size, 0);
  cat.stop();
});

test('остановленный сервер (running=false) не опрашивается', async () => {
  const st = stub(() => page([thread('a')]));
  (st.server as any).running = false;
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  assert.equal(st.calls.length, 0);
});

test('параллельные refresh делят один запрос', async () => {
  const st = stub(async () => { await new Promise((r) => setTimeout(r, 30)); return page([thread('a')]); });
  const cat = new CodexCatalog(() => st.server);
  await Promise.all([cat.refresh(), cat.refresh(), cat.refresh()]);
  assert.equal(st.calls.length, 1);
  await cat.refresh();
  assert.equal(st.calls.length, 2);
  cat.stop();
});

test('таймер: периодически обновляет, нет параллельных запросов, stop() останавливает и отписывает', async () => {
  let active = 0;
  let maxActive = 0;
  const st = stub(async () => {
    maxActive = Math.max(maxActive, ++active);
    await new Promise((r) => setTimeout(r, 15));
    active--;
    return page([thread('a')]);
  });
  const cat = new CodexCatalog(() => st.server, 5);
  try {
    cat.start();
    cat.start(); // повторный старт не плодит таймеры
    await waitFor(() => st.calls.length >= 4, 'несколько обновлений');
    assert.equal(maxActive, 1);
    assert.equal(st.handlers.size, 1);
  } finally {
    cat.stop();
  }
  assert.equal(st.handlers.size, 0);
  await waitFor(() => active === 0, 'завершение запроса');
  const n = st.calls.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(st.calls.length, n);
  // refresh после stop() не подписывается заново
  await cat.refresh();
  assert.equal(st.handlers.size, 0);
});

test('stop() во время запроса: результат не применяется', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const st = stub(async () => { await gate; return page([thread('a')]); });
  const cat = new CodexCatalog(() => st.server);
  const p = cat.refresh();
  await waitFor(() => st.calls.length === 1, 'запрос ушёл');
  cat.stop();
  release();
  await p;
  assert.deepEqual(cat.list(), []);
});

test('замена сервера: подписка переезжает на новый, со старого снимается', async () => {
  const s1 = stub(() => page([thread('a')]));
  const s2 = stub(() => page([thread('b')]));
  let cur = s1;
  const cat = new CodexCatalog(() => cur.server);
  await cat.refresh();
  assert.deepEqual([s1.handlers.size, s2.handlers.size], [1, 0]);
  cur = s2;
  await cat.refresh();
  assert.deepEqual([s1.handlers.size, s2.handlers.size], [0, 1]);
  assert.deepEqual(cat.list().map((x) => x.id), ['b']);
  cat.stop();
  assert.equal(s2.handlers.size, 0);
});

test('mergeSessions: общий список по updatedAt от новых к старым', () => {
  const merged = mergeSessions([{ id: 'c1', updatedAt: 5 }, { id: 'c2', updatedAt: 1 }], [{ id: 'x1', updatedAt: 3 }, { id: 'x2', updatedAt: 9 }]);
  assert.deepEqual(merged.map((x) => x.id), ['x2', 'c1', 'x1', 'c2']);
});

/** Заглушка, чей `thread/list` ждёт `release()`. */
function gated(pageFn: () => unknown) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const st = stub(async (m) => (m === 'thread/list' ? (await gate, pageFn()) : {}));
  return { ...st, release };
}

test('зависший thread/list: refresh() обрывается по своему таймауту, список прежний', async () => {
  const s = await setup([
    { expect: { method: 'thread/list' }, reply: { result: page([thread('a')]) } },
    { expect: { method: 'thread/list' }, replyDelayMs: 3000, reply: { result: page([]) } },
  ]);
  const cat = new CodexCatalog(() => s.server, 5000, 100);
  try {
    await cat.refresh();
    const t0 = Date.now();
    const orig = console.error;
    console.error = () => {};
    try {
      await cat.refresh();
    } finally {
      console.error = orig;
    }
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual(cat.list().map((x) => x.id), ['a']);
  } finally {
    cat.stop();
    s.close();
  }
});

test('refreshWithin: не ждёт зависший запрос дольше срока, список прежний', { timeout: 5000 }, async () => {
  const g = gated(() => page([thread('b')]));
  const cat = new CodexCatalog(() => g.server);
  const t0 = Date.now();
  await cat.refreshWithin(40);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(cat.list(), []);
  g.release();
  await cat.refresh();
  assert.deepEqual(cat.list().map((x) => x.id), ['b']);
  cat.stop();
});

test('thread/started во время thread/list: новый чат не теряется', async () => {
  const g = gated(() => page([thread('a')]));
  const cat = new CodexCatalog(() => g.server);
  const p = cat.refresh();
  await waitFor(() => g.calls.length === 1, 'запрос ушёл');
  g.emit('thread/started', { thread: thread('n') });
  g.release();
  await p;
  assert.deepEqual(cat.list().map((x) => x.id).sort(), ['a', 'n']);
  cat.stop();
});

test('имя (уведомление и rename) во время thread/list переживает его результат', async () => {
  const g = gated(() => page([thread('a'), thread('b')]));
  const cat = new CodexCatalog(() => g.server);
  const p = cat.refresh();
  await waitFor(() => g.calls.length === 1, 'запрос ушёл');
  g.emit('thread/name/updated', { threadId: 'a', threadName: 'Из уведомления' });
  g.release();
  await p;
  assert.equal(cat.get('a')!.title, 'Из уведомления');
  cat.stop();
});

test('rename во время thread/list: имя не откатывается', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let listCalls = 0;
  const st = stub(async (m) => {
    if (m !== 'thread/list') return {};
    if (++listCalls === 1) return page([thread('a')]);
    await gate;
    return page([thread('a')]); // старое имя
  });
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  const p = cat.refresh();
  await waitFor(() => listCalls === 2, 'второй запрос ушёл');
  await cat.rename('a', 'Новое имя');
  release();
  await p;
  assert.equal(cat.get('a')!.title, 'Новое имя');
  cat.stop();
});

test('удалённый и архивированный во время thread/list не воскресают', async () => {
  const g = gated(() => page([thread('a'), thread('b'), thread('c')]));
  const cat = new CodexCatalog(() => g.server);
  const p = cat.refresh();
  await waitFor(() => g.calls.length === 1, 'запрос ушёл');
  g.emit('thread/deleted', { threadId: 'a' });
  g.emit('thread/archived', { threadId: 'b' });
  g.release();
  await p;
  assert.deepEqual(cat.list().map((x) => x.id), ['c']);
  cat.stop();
});

test('thread/archived убирает из списка сразу; thread/unarchived запрашивает список заново', async () => {
  const st = stub(() => page([thread('a')]));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  st.emit('thread/archived', { threadId: 'a' });
  assert.equal(cat.has('a'), false);
  st.emit('thread/unarchived', { threadId: 'a' });
  await waitFor(() => cat.has('a'), 'тред вернулся');
  assert.equal(st.calls.length, 2);
  cat.stop();
});

test('thread/started: ephemeral и субагентские не добавляются', async () => {
  const st = stub(() => page([]));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  st.emit('thread/started', { thread: thread('e', { ephemeral: true }) });
  st.emit('thread/started', { thread: thread('s', { parentThreadId: 'x' }) });
  assert.deepEqual(cat.list(), []);
  cat.stop();
});

test('повторяющийся курсор: стоп, лог, известные чаты остаются', async () => {
  let round = 0;
  const st = stub((_m, p, n) => (round === 0 ? page([thread('old')]) : page([thread('n' + n)], 'same')));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  round = 1;
  const before = st.calls.length;
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(' '));
  try {
    await cat.refresh();
  } finally {
    console.error = orig;
  }
  assert.equal(st.calls.length - before, 2);
  assert.ok(logged.some((l) => l.includes('курсор повторился')));
  const ids = cat.list().map((x) => x.id);
  assert.ok(ids.includes('old') && ids.length === 3, ids.join());
  cat.stop();
});

test('упор в MAX_PAGES: лог, известные чаты остаются, новые добавлены', async () => {
  let round = 0;
  const st = stub((_m, p, n) => (round === 0 ? page([thread('old')]) : page([thread('n' + n)], 'cur' + n)));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  round = 1;
  const before = st.calls.length;
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(' '));
  try {
    await cat.refresh();
  } finally {
    console.error = orig;
  }
  assert.equal(st.calls.length - before, 50);
  assert.ok(logged.some((l) => l.includes('страниц')));
  assert.equal(cat.has('old'), true);
  assert.equal(cat.list().length, 51);
  cat.stop();
});

test('исчезновение сервера чистит треды, но не токены', async () => {
  const st = stub(() => page([thread('a')]));
  let cur: AppServer | null = st.server;
  const cat = new CodexCatalog(() => cur);
  await cat.refresh();
  st.emit(usage('a', 10, 7).method, usage('a', 10, 7).params);
  cur = null;
  await cat.refresh();
  assert.deepEqual(cat.list(), []);
  cur = st.server;
  await cat.refresh();
  assert.equal(cat.get('a')!.contextTokens, 7);
  cat.stop();
});

test('токены забываются, когда тред пропал из списка или удалён', async () => {
  let present = true;
  const st = stub(() => page(present ? [thread('a')] : []));
  const cat = new CodexCatalog(() => st.server);
  await cat.refresh();
  st.emit(usage('a', 10, 7).method, usage('a', 10, 7).params);
  present = false;
  await cat.refresh();
  present = true;
  await cat.refresh();
  assert.equal(cat.get('a')!.contextTokens, undefined);
  // удаление уведомлением
  st.emit(usage('a', 10, 7).method, usage('a', 10, 7).params);
  st.emit('thread/deleted', { threadId: 'a' });
  st.emit('thread/started', { thread: thread('a') });
  assert.equal(cat.get('a')!.contextTokens, undefined);
  cat.stop();
});

test('заголовок из preview усекается как у Claude, firstPrompt — до 200', () => {
  const long = 'слово '.repeat(100);
  const st = stub(() => page([thread('a', { preview: long })]));
  const cat = new CodexCatalog(() => st.server);
  return cat.refresh().then(() => {
    const a = cat.get('a')!;
    assert.equal(a.title.length, 90);
    assert.ok(a.title.endsWith('…'));
    assert.equal(a.firstPrompt!.length, 200);
    cat.stop();
  });
});

test('sync(): подписка на новый сервер сразу, токены в окне не теряются', async () => {
  const s1 = stub(() => page([thread('a')]));
  const s2 = stub(() => page([thread('a')]));
  let cur = s1;
  const cat = new CodexCatalog(() => cur.server);
  await cat.refresh();
  cur = s2;
  cat.sync();
  assert.deepEqual([s1.handlers.size, s2.handlers.size], [0, 1]);
  s2.emit(usage('a', 10, 5).method, usage('a', 10, 5).params);
  await cat.refresh();
  assert.equal(cat.get('a')!.contextTokens, 5);
  cat.stop();
});

test('start() после stop() оживляет каталог', async () => {
  const st = stub(() => page([thread('a')]));
  const cat = new CodexCatalog(() => st.server, 5);
  cat.start();
  await waitFor(() => st.calls.length >= 2, 'работает');
  cat.stop();
  await new Promise((r) => setTimeout(r, 30));
  const n = st.calls.length;
  cat.start();
  try {
    await waitFor(() => st.calls.length >= n + 3, 'ожил');
    assert.equal(st.handlers.size, 1);
    st.emit(usage('a', 10, 5).method, usage('a', 10, 5).params);
    assert.equal(cat.get('a')!.contextTokens, 5);
  } finally {
    cat.stop();
  }
});

test('thread/list: полный обход повторяется через минуту и находит внешний тред вне базы состояния', async (t) => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  let external = false;
  const st = stub((_method, params) => page([thread('a'), ...(!params.useStateDbOnly && external ? [thread('external')] : [])]));
  const cat = new CodexCatalog(() => st.server);
  try {
    await cat.refresh();
    external = true;
    now += 59_999;
    await cat.refresh();
    assert.equal(cat.has('external'), false);
    now += 1;
    await cat.refresh();
    assert.equal(cat.has('external'), true);
    assert.deepEqual(st.calls.map((c) => c.params.useStateDbOnly), [undefined, true, undefined]);
  } finally {
    cat.stop();
  }
});
