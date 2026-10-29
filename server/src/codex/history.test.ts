import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppServer } from './appserver.ts';
import { CodexHistory } from './history.ts';
import { LIMITS, windowRange } from '../transcripts.ts';
import { CodexRunner } from './runner.ts';
import { threadRead } from './fixtures/thread-read.ts';

const FAKE = path.join(import.meta.dirname, 'fake-appserver.ts');
const FIXTURE = threadRead;
const TH = 'th1';
const GENERATED_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1kAAAAASUVORK5CYII=';

const read = (result: unknown) => ({ expect: { method: 'thread/read', params: { threadId: TH, includeTurns: true } }, reply: { result } });
const fixtureWith = (turns: unknown[]) => ({ thread: { ...FIXTURE.thread, turns } });
const agent = (id: string, text: string) => ({ type: 'agentMessage', id, text, phase: null, memoryCitation: null, delivery: null, questions: null });
const cmd = (id: string, output: string | null, exitCode: number | null = 0, status = 'completed') => ({
  type: 'commandExecution', id, pluginId: null, scriptPath: null, command: 'cmd', cwd: '/tmp', processId: null, source: 'agent', status, commandActions: [], aggregatedOutput: output, exitCode, durationMs: 1,
});
const turn = (id: string, items: unknown[]) => ({ id, rootTurnId: null, items, itemsView: 'full', status: 'completed', error: null, startedAt: 1760000000, completedAt: 1760000001, durationMs: 1000 });
const done = (turnId: string, item: unknown, threadId = TH) => ({ method: 'item/completed', params: { threadId, turnId, item } });

test('capacity service input is hidden in cold and live history while ordinary messages remain visible', async () => {
  const service = '[Автоматическое продолжение после перегрузки модели] Продолжи выполнение текущей задачи с места остановки, учитывая уже выполненные действия и их результаты.';
  const user = (id: string, text: string, extra: unknown[] = []) => ({ type: 'userMessage', id, clientId: null, content: [{ type: 'text', text, text_elements: [] }, ...extra] });
  const items = [user('service', service), user('ordinary', 'Продолжи'), user('similar', service + ' Мой комментарий'), user('with-image', service, [{ type: 'image', url: 'data:image/png;base64,' + GENERATED_PNG }]), agent('answer', 'Работа продолжается')];
  for (const live of [true, false]) {
    const s = await setup([read(fixtureWith(live ? [] : [turn('t1', items)]))]);
    try {
      await s.hist.update();
      if (live) for (const item of items) await s.hist.push(done('t1', item));
      const w = await s.hist.window({ tail: 20 });
      assert.deepEqual(w.items.map((i) => i.uuid), ['ordinary', 'similar', 'with-image', 'answer']);
      assert.deepEqual(w.items.map((i) => i.seq), [0, 1, 2, 3], 'hidden input must not leave pagination gaps');
      assert.equal(s.hist.total, 4);
    } finally { s.close(); }
  }
});

test('capacity errors have their own banner subtype after loading and live completion', async () => {
  const failed = { ...turn('failed', []), status: 'failed', error: { message: 'Selected model is at capacity. Please try a different model.', codexErrorInfo: 'serverOverloaded' } };
  for (const live of [true, false]) {
    const s = await setup([read(fixtureWith(live ? [] : [failed]))]);
    try {
      await s.hist.update();
      if (live) await s.hist.push({ method: 'turn/completed', params: { threadId: TH, turn: failed } });
      assert.equal((await s.hist.window({ tail: 10 })).items[0].subtype, 'capacity_error');
    } finally { s.close(); }
  }
});

test('локальные макеты: картинки видны в потоке и после чтения истории без дубликатов', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-view-image-'));
  const file = path.join(dir, 'mockup.png');
  fs.writeFileSync(file, Buffer.from(GENERATED_PNG, 'base64'));
  const images = ['view-a', 'view-b'].map((id) => ({ type: 'imageView', id, path: file }));
  const answer = agent('answer', 'Два варианта');
  try {
    for (const live of [true, false]) {
      const s = await setup([read(fixtureWith(live ? [] : [turn('t1', [...images, answer])]))]);
      try {
        await s.hist.update();
        if (live) {
          for (const image of images) {
            await s.hist.push({ method: 'item/started', params: { threadId: TH, turnId: 't1', item: image } });
            await s.hist.push(done('t1', image));
          }
          await s.hist.push(done('t1', answer));
        }
        await s.hist.push({ method: 'turn/completed', params: { threadId: TH, turn: turn('t1', [...images, answer]) } });
        const w = await s.hist.window({ tail: 10 });
        assert.deepEqual(w.items.map((i) => [i.uuid, i.blocks?.[0].type, i.blockIndex]), [['view-a', 'image', 0], ['view-b', 'image', 1], ['answer', 'text', 2]]);
        for (const id of ['view-a', 'view-b']) {
          assert.deepEqual(w.toolResults[id].imageRefs, [{ ref: `${id}:0`, mediaType: 'image/png' }]);
          assert.deepEqual(await s.hist.image(id, 0), { mediaType: 'image/png', data: Buffer.from(GENERATED_PNG, 'base64') });
        }
        assert.equal(await s.hist.image('unlisted', 0), null);
        assert.equal(JSON.stringify(w).includes(GENERATED_PNG), false);
      } finally { s.close(); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('просмотр картинки не отдаёт отсутствующий файл или обычный текст вместо изображения', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-view-image-'));
  const file = path.join(dir, 'not-an-image.png');
  fs.writeFileSync(file, 'private text');
  const s = await setup([read(fixtureWith([turn('t1', [
    { type: 'imageView', id: 'missing', path: path.join(dir, 'missing.png') },
    { type: 'imageView', id: 'text', path: file },
  ])]))]);
  try {
    await s.hist.update();
    assert.deepEqual((await s.hist.window({ tail: 10 })).items.map((i) => i.blocks?.[0].type), ['image', 'image']);
    assert.equal(await s.hist.image('missing', 0), null);
    assert.equal(await s.hist.image('text', 0), null);
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('генерация: картинка появляется после завершения и восстанавливается при чтении истории', async () => {
  const image = { type: 'imageGeneration', id: 'ig1', status: 'completed', revisedPrompt: 'A tree', result: GENERATED_PNG, failure: null };
  for (const live of [true, false]) {
    const s = await setup([read(fixtureWith(live ? [] : [turn('t1', [image, agent('a1', 'Готово')])]))]);
    try {
      await s.hist.update();
      if (live) {
        await s.hist.push({ method: 'item/started', params: { threadId: TH, turnId: 't1', item: { ...image, status: 'in_progress', result: '' } } });
        await s.hist.push(done('t1', image));
        await s.hist.push(done('t1', agent('a1', 'Готово')));
      }
      const w = await s.hist.window({ tail: 10 });
      assert.deepEqual(w.items.map((i) => [i.blocks?.[0].type, i.blockIndex]), [['image', 0], ['text', 1]]);
      assert.deepEqual(w.toolResults.ig1.imageRefs, [{ ref: 'ig1:0', mediaType: 'image/png' }]);
      assert.equal(w.toolResults.ig1.isError, false);
      assert.equal(JSON.stringify(w).includes(GENERATED_PNG), false);
      assert.deepEqual(await s.hist.image('ig1', 0), { mediaType: 'image/png', data: Buffer.from(GENERATED_PNG, 'base64') });
    } finally { s.close(); }
  }
});

test('генерация: открытый незавершённый элемент получает результат, ошибка не выдаёт картинку', async () => {
  const pending = { type: 'imageGeneration', id: 'ig1', status: 'in_progress', revisedPrompt: null, result: '', failure: null };
  const s = await setup([read(fixtureWith([turn('t1', [pending])]))]);
  try {
    await s.hist.update();
    assert.equal((await s.hist.window({ tail: 10 })).toolResults.ig1, undefined);
    await s.hist.push(done('t1', { ...pending, status: 'failed', failure: { type: 'usageLimitExceeded', limitId: 'image_gen', resetsAt: null } }));
    const w = await s.hist.window({ tail: 10 });
    assert.equal(w.items.length, 1);
    assert.equal(w.toolResults.ig1.isError, true);
    assert.match(w.toolResults.ig1.text, /лимит/i);
    assert.equal(await s.hist.image('ig1', 0), null);
  } finally { s.close(); }
});

test('генерация инструментом: картинка отдельной строкой вне свёрнутых шагов работы', async () => {
  const call = { type: 'dynamicToolCall', id: 'gen-tool', tool: 'image_gen', arguments: {}, status: 'completed', success: true, contentItems: [{ type: 'inputText', text: 'Готово' }, { type: 'inputImage', imageUrl: `data:image/png;base64,${GENERATED_PNG}` }] };
  const s = await setup([read(fixtureWith([turn('t1', [call])]))]);
  try {
    await s.hist.update();
    const w = await s.hist.window({ tail: 10 });
    assert.deepEqual(w.items.map((i) => i.blocks?.[0].type), ['tool_use', 'image']);
    assert.equal(w.items[1].blockIndex, undefined);
    assert.deepEqual(w.toolResults['gen-tool'].imageRefs, [{ ref: 'gen-tool:0', mediaType: 'image/png' }]);
    assert.equal((await s.hist.image('gen-tool', 0))?.data.equals(Buffer.from(GENERATED_PNG, 'base64')), true);
  } finally { s.close(); }
});

test('генерация: сохранённый файл и картинки MCP отдаются без base64 в ленте', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-generated-'));
  const file = path.join(dir, 'image.png');
  fs.writeFileSync(file, Buffer.from(GENERATED_PNG, 'base64'));
  const native = { type: 'imageGeneration', id: 'ig-file', status: 'completed', revisedPrompt: null, fileId: 'file-generated', savedPath: file, failure: null };
  const mcp = { type: 'mcpToolCall', id: 'mcp-image', server: 'images', tool: 'draw', arguments: {}, status: 'completed', error: null, result: { content: [{ type: 'image', mimeType: 'image/png', data: GENERATED_PNG }], structuredContent: null, _meta: null } };
  const s = await setup([read(fixtureWith([turn('t1', [native, mcp])]))]);
  try {
    await s.hist.update();
    const w = await s.hist.window({ tail: 10 });
    assert.equal(w.toolResults['ig-file'].images, 1);
    assert.equal(w.toolResults['mcp-image'].images, 1);
    assert.equal(JSON.stringify(w).includes(GENERATED_PNG), false);
    for (const id of ['ig-file', 'mcp-image']) assert.equal((await s.hist.image(id, 0))?.data.equals(Buffer.from(GENERATED_PNG, 'base64')), true);
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

async function setup(steps: unknown[], retryMs?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-hist-'));
  const scenario = path.join(dir, 's.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scenario, JSON.stringify(steps));
  fs.writeFileSync(log, '');
  const server = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [FAKE, scenario], env: { FAKE_APPSERVER_LOG: log }, requestTimeoutMs: 30_000 });
  await server.start();
  const hist = new CodexHistory(server, TH, retryMs);
  const reads = () => fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"thread/read"')).length;
  return { hist, reads, close: () => { server.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('thread/read: порядок, seq, ходы и индексы блоков как в потоке раннера', async () => {
  const s = await setup([read(FIXTURE)]);
  try {
    await s.hist.update();
    const w = await s.hist.window({ tail: 100 });
    // Картинки занимают свою строку и номер блока, как в потоке раннера.
    assert.deepEqual(w.items.map((i) => [i.seq, i.uuid, i.kind]), [
      [0, 'c1', 'user'], [1, 'r1', 'assistant'], [2, 'cmd1', 'assistant'], [3, 'cmd2', 'assistant'], [4, 'am1', 'assistant'],
      [5, 'um2', 'user'], [6, 'fc1', 'assistant'], [7, 'fc2', 'assistant'], [8, 'mcp1', 'assistant'], [9, 'ws1', 'assistant'],
      [10, 'pl1', 'assistant'], [11, 'co1', 'assistant'], [12, 'iv1', 'assistant'], [13, 'cc1', 'compact'], [14, 'am2', 'assistant'],
    ]);
    assert.equal(w.total, 15);
    assert.equal(w.items[0].text, 'покажи файлы');
    // msgId = id хода, blockIndex считается внутри хода и только у блоков (пользователь и сжатие не считаются)
    assert.deepEqual(w.items.filter((i) => i.msgId === 't1').map((i) => i.blockIndex), [0, 1, 2, 3]);
    assert.deepEqual(w.items.filter((i) => i.msgId === 't2').map((i) => i.blockIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(w.items[0].msgId, undefined);
    assert.equal(w.items[13].blockIndex, undefined);
  } finally {
    s.close();
  }
});

test('история Codex показывает модель и effort каждого хода, включая новые сообщения', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-turn-meta-'));
  const rollout = path.join(dir, 'rollout.jsonl');
  const context = (id: string, model: string, effort: string) => JSON.stringify({ type: 'turn_context', payload: { turn_id: id, model, effort } }) + '\n';
  fs.writeFileSync(rollout, context('t1', 'gpt-6-sol', 'high') + context('t2', 'gpt-6-astra', 'medium'));
  const snapshot = { thread: { ...FIXTURE.thread, path: rollout, turns: [turn('t1', [agent('a1', 'Первый')]), turn('t2', [agent('a2', 'Второй')])] } };
  const s = await setup([read(snapshot)]);
  try {
    await s.hist.update();
    assert.deepEqual((await s.hist.window({ tail: 10 })).items.map((i) => [i.model, i.effort]), [
      ['gpt-6-sol', 'high'], ['gpt-6-astra', 'medium'],
    ]);
    fs.appendFileSync(rollout, context('t3', 'gpt-6.1-sol', 'xhigh'));
    await s.hist.push(done('t3', agent('a3', 'Третий')));
    assert.deepEqual((await s.hist.window({ tail: 1 })).items.map((i) => [i.model, i.effort]), [['gpt-6.1-sol', 'xhigh']]);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('новый чат получает подпись, когда запись Codex появилась после первого чтения', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-late-meta-'));
  const rollout = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(rollout, JSON.stringify({ type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-6-sol', effort: 'high' } }) + '\n');
  const initial = { thread: { ...FIXTURE.thread, path: null, turns: [] } };
  const materialized = { thread: { ...FIXTURE.thread, path: rollout, turns: [] } };
  const s = await setup([read(initial), { expect: { method: 'thread/read', params: { threadId: TH, includeTurns: false } }, reply: { result: materialized } }]);
  try {
    await s.hist.update();
    await s.hist.push(done('t1', agent('a1', 'Готово')));
    await s.hist.push({ method: 'turn/completed', params: { threadId: TH, turn: turn('t1', [agent('a1', 'Готово')]) } });
    assert.deepEqual((await s.hist.window({ tail: 1 })).items.map((i) => [i.model, i.effort]), [['gpt-6-sol', 'high']]);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('имена инструментов и входные поля как у рендереров веба', async () => {
  const s = await setup([read(FIXTURE)]);
  try {
    await s.hist.update();
    const w = await s.hist.window({ tail: 100 });
    const b = (uuid: string) => w.items.find((i) => i.uuid === uuid)!.blocks![0];
    assert.deepEqual([b('r1').type, b('r1').text], ['thinking', 'Смотрю каталог']);
    assert.deepEqual([b('am1').type, b('am1').text], ['text', 'Готово']);
    assert.deepEqual([b('cmd1').name, b('cmd1').input], ['Bash', { command: 'ls' }]);
    assert.equal(b('fc1').name, 'Edit');
    assert.deepEqual(b('fc1').input, { file_path: '/tmp/p/a.txt', old_string: 'a', new_string: 'b', files: [{ path: '/tmp/p/a.txt', kind: 'update' }] });
    assert.deepEqual([b('fc2').name, b('fc2').input], ['Write', { file_path: '/tmp/p/new.txt', content: 'hello\n' }]);
    assert.deepEqual([b('mcp1').name, b('mcp1').input], ['mcp__docs__search', { q: 'x' }]);
    assert.deepEqual([b('ws1').name, b('ws1').input], ['WebSearch', { query: 'node 24' }]);
    assert.equal(b('pl1').name, 'TodoWrite');
    assert.deepEqual((b('pl1').input as any).todos.map((t: any) => t.content), ['Прочитать', 'Починить']);
    assert.deepEqual([b('co1').name, b('co1').input], ['Task', { description: 'spawnAgent', prompt: 'найди баг' }]);
    assert.equal(w.items[13].text, '');
  } finally {
    s.close();
  }
});

test('результаты привязаны к tool_use по id, ошибка — по коду выхода и статусу', async () => {
  const s = await setup([read(FIXTURE)]);
  try {
    await s.hist.update();
    const w = await s.hist.window({ tail: 100 });
    assert.deepEqual(Object.keys(w.toolResults).sort(), ['cmd1', 'cmd2', 'co1', 'fc1', 'fc2', 'iv1', 'mcp1', 'pl1', 'ws1']);
    assert.equal(w.toolResults.cmd1.text, 'a.txt\nb.txt\n');
    assert.equal(w.toolResults.cmd1.isError, false);
    assert.equal(w.toolResults.cmd2.isError, true);
    assert.match(w.toolResults.cmd2.text, /No such file/);
    assert.equal(w.toolResults.mcp1.text, 'найдено 3');
    assert.equal(w.toolResults.co1.text, 'th2: completed — нашёл');
    // окно видит результаты только своих блоков
    const part = await s.hist.window({ tail: 2 });
    assert.deepEqual(Object.keys(part.toolResults), []);
    const mid = await s.hist.window({ after: 2, limit: 2 });
    assert.deepEqual(Object.keys(mid.toolResults).sort(), ['cmd1', 'cmd2']);
    assert.equal(s.hist.resultCount, 9);
    assert.deepEqual(s.hist.resultIdsFrom(6), ['pl1', 'co1', 'iv1']);
  } finally {
    s.close();
  }
});

test('window: tail, before, after и itemsFrom', async () => {
  const s = await setup([read(FIXTURE)]);
  try {
    await s.hist.update();
    const seqs = (w: { items: { seq: number }[] }) => w.items.map((i) => i.seq);
    const tail = await s.hist.window({ tail: 3 });
    assert.deepEqual([tail.start, seqs(tail)], [12, [12, 13, 14]]);
    const before = await s.hist.window({ before: 5, limit: 2 });
    assert.deepEqual([before.start, seqs(before)], [3, [3, 4]]);
    const after = await s.hist.window({ after: 12, limit: 50 });
    assert.deepEqual(seqs(after), [12, 13, 14]);
    assert.deepEqual(seqs(await s.hist.itemsFrom(13)), [13, 14]);
    assert.deepEqual(seqs(await s.hist.itemsFrom(14)), [14]);
    assert.deepEqual(seqs(await s.hist.itemsFrom(15)), []);
    assert.deepEqual(seqs(await s.hist.window({ before: 0 })), []);
  } finally {
    s.close();
  }
});

test('огромный вывод команды обрезается тем же лимитом и флагом truncated', async () => {
  const big = 'x'.repeat(5 * 1024 * 1024);
  const s = await setup([read(fixtureWith([turn('t1', [cmd('big', big)])]))]);
  try {
    await s.hist.update();
    const w = await s.hist.window({ tail: 10 });
    const r = w.toolResults.big;
    assert.equal(r.text.length, LIMITS.toolResultPreview);
    assert.equal(r.truncated, true);
    assert.equal(r.length, big.length);
    const full = (await s.hist.readToolResults(['big'], LIMITS.fullResult)).big;
    assert.equal(full.text.length, LIMITS.fullResult);
    assert.equal(full.truncated, true);
    // граница: вывод ровно в лимит не помечается обрезанным
    const exact = (await s.hist.readToolResults(['big'], big.length)).big;
    assert.deepEqual([exact.truncated, exact.text.length], [false, big.length]);
  } finally {
    s.close();
  }
});

test('длинные входные данные обрезаются в окне, полные — в fullEntry', async () => {
  const long = 'y'.repeat(LIMITS.inputString + 100);
  const item = { type: 'mcpToolCall', id: 'm', server: 's', tool: 't', status: 'completed', arguments: { text: long }, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: 1 };
  const s = await setup([read(fixtureWith([turn('t1', [item])]))]);
  try {
    await s.hist.update();
    const b = (await s.hist.window({ tail: 1 })).items[0].blocks![0];
    assert.equal((b.input as any).text.length, LIMITS.inputString);
    assert.equal(b.truncated, true);
    const full = (await s.hist.fullEntry('m'))!.blocks![0];
    assert.equal((full.input as any).text.length, long.length);
    assert.equal(await s.hist.fullEntry('нет'), null);
  } finally {
    s.close();
  }
});

test('push добавляет элемент без перечитывания треда', async () => {
  const s = await setup([read(fixtureWith([turn('t1', [agent('a1', 'один')])]))]);
  try {
    await s.hist.update();
    assert.equal(s.hist.total, 1);
    await s.hist.push(done('t1', cmd('c2', 'out')));
    await s.hist.push(done('t2', agent('a3', 'три')));
    assert.equal(s.hist.total, 3);
    const w = await s.hist.itemsFrom(1);
    assert.deepEqual(w.items.map((i) => [i.seq, i.uuid, i.msgId, i.blockIndex]), [[1, 'c2', 't1', 1], [2, 'a3', 't2', 0]]);
    assert.equal(w.toolResults.c2.text, 'out');
    assert.deepEqual(s.hist.resultIdsFrom(0), ['c2']);
    const u = await s.hist.update();
    assert.deepEqual([u.reset, u.appendedFrom, u.newToolResults], [false, 3, []]);
    assert.equal(s.reads(), 1);
  } finally {
    s.close();
  }
});

test('push: дубль, чужой тред и посторонние уведомления игнорируются', async () => {
  const s = await setup([read(fixtureWith([turn('t1', [agent('a1', 'один')])]))]);
  try {
    await s.hist.update();
    await s.hist.push(done('t1', agent('a1', 'один')));
    await s.hist.push(done('t1', agent('x', 'чужой'), 'other'));
    await s.hist.push({ method: 'item/started', params: { threadId: TH, turnId: 't1', item: agent('y', 'z') } });
    await s.hist.push(done('t1', { type: 'enteredReviewMode', id: 'review1', review: 'review' }));
    assert.equal(s.hist.total, 1);
  } finally {
    s.close();
  }
});

test('push до чтения ждёт чтение: элемент из ответа не дублируется', async () => {
  const s = await setup([read(fixtureWith([turn('t1', [agent('a1', 'один'), agent('a2', 'два')])]))]);
  try {
    await s.hist.push(done('t1', agent('a2', 'два')));
    await s.hist.push(done('t1', agent('a3', 'три')));
    assert.deepEqual((await s.hist.window({ tail: 10 })).items.map((i) => [i.uuid, i.blockIndex]), [['a1', 0], ['a2', 1], ['a3', 2]]);
    assert.equal(s.reads(), 1);
  } finally {
    s.close();
  }
});

test('незавершённый элемент из чтения получает результат по item/completed', async () => {
  const s = await setup([read(fixtureWith([turn('t1', [cmd('c1', null, null, 'inProgress')])]))]);
  try {
    await s.hist.update();
    assert.equal(s.hist.resultCount, 0);
    assert.deepEqual((await s.hist.window({ tail: 1 })).toolResults, {});
    await s.hist.push(done('t1', cmd('c1', 'ok')));
    assert.equal(s.hist.total, 1);
    assert.deepEqual(s.hist.resultIdsFrom(0), ['c1']);
    assert.equal((await s.hist.window({ tail: 1 })).toolResults.c1.text, 'ok');
  } finally {
    s.close();
  }
});

test('turn/completed подбирает элементы, которых не было', async () => {
  const s = await setup([read(fixtureWith([]))]);
  try {
    await s.hist.update();
    await s.hist.push({ method: 'turn/completed', params: { threadId: TH, turn: turn('t9', [agent('a', 'итог')]) } });
    assert.deepEqual((await s.hist.window({ tail: 5 })).items.map((i) => i.uuid), ['a']);
  } finally {
    s.close();
  }
});

test('тред без записи на диске — пустая история, push работает', async () => {
  const s = await setup([{ expect: { method: 'thread/read' }, reply: { error: { code: -32600, message: 'thread th1 is not materialized yet' } } }]);
  try {
    const u = await s.hist.update();
    assert.deepEqual([u.reset, u.appendedFrom, s.hist.total], [false, 0, 0]);
    await s.hist.push(done('t1', agent('a1', 'первое')));
    assert.equal(s.hist.total, 1);
    assert.equal(s.reads(), 1);
  } finally {
    s.close();
  }
});

test('другая ошибка чтения не маскируется, следующий update повторяет запрос', async () => {
  const s = await setup([
    { expect: { method: 'thread/read' }, reply: { error: { code: -32000, message: 'boom' } } },
    read(fixtureWith([turn('t1', [agent('a1', 'один')])])),
  ], 0);
  try {
    await assert.rejects(s.hist.update(), /boom/);
    await s.hist.update();
    assert.equal(s.hist.total, 1);
    assert.equal(s.reads(), 2);
  } finally {
    s.close();
  }
});

test('одновременные update делят одно чтение', async () => {
  const s = await setup([{ ...read(FIXTURE), replyDelayMs: 100 }]);
  try {
    await Promise.all([s.hist.update(), s.hist.update(), s.hist.push(done('t2', agent('am2', 'Сделано')))]);
    assert.equal(s.hist.total, 15);
    assert.equal(s.reads(), 1);
  } finally {
    s.close();
  }
});

test('ненулевой код выхода — ошибка, даже если Codex пометил команду выполненной', async () => {
  const s = await setup([read(fixtureWith([turn('t1', [cmd('ok', 'a', 0), cmd('bad', 'b', 2), cmd('none', null, null)])]))]);
  try {
    await s.hist.update();
    const r = (await s.hist.window({ tail: 5 })).toolResults;
    assert.deepEqual([r.ok.isError, r.bad.isError, r.none.isError, r.none.text], [false, true, false, '']);
  } finally {
    s.close();
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => unknown, what: string, ms = 4000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`не дождались: ${what}`);
    await sleep(10);
  }
}

const mcp = (id: string, extra: object = {}) => ({
  type: 'mcpToolCall', id, server: 'docs', tool: 'search', status: 'completed', arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: 1, ...extra,
});
const fc = (id: string, changes: unknown[], status = 'completed') => ({ type: 'fileChange', id, status, changes });
const upd = (p: string, diff: string) => ({ path: p, kind: { type: 'update', move_path: null }, diff });

test('fileChange: Edit получает «было/стало» из diff, несколько файлов — первый путь в file_path, остальные в files', async () => {
  const items = [
    fc('f1', [upd('/a.ts', '@@ -1,2 +1,2 @@\n x\n-y\n+z\n'), { path: '/b.ts', kind: { type: 'delete' }, diff: 'gone\n' }, { path: '/c.ts', kind: { type: 'add' }, diff: 'new\n' }]),
    fc('f2', [{ path: '/n.ts', kind: { type: 'delete' }, diff: 'gone\n' }]),
  ];
  const s = await setup([read(fixtureWith([turn('t1', items)]))]);
  try {
    await s.hist.update();
    const [a, b] = (await s.hist.window({ tail: 5 })).items.map((i) => i.blocks![0]);
    assert.equal(a.name, 'Edit');
    assert.deepEqual(a.input, {
      file_path: '/a.ts', old_string: 'x\ny\ngone\n', new_string: 'x\nz\nnew\n',
      files: [{ path: '/a.ts', kind: 'update' }, { path: '/b.ts', kind: 'delete' }, { path: '/c.ts', kind: 'add' }],
    });
    assert.deepEqual([b.name, (b.input as any).old_string, (b.input as any).new_string], ['Edit', 'gone\n', '']);
  } finally {
    s.close();
  }
});

test('failed и declined fileChange, ошибка mcpToolCall — результат с isError', async () => {
  const items = [
    fc('f1', [upd('/a', '-a\n+b')], 'failed'),
    fc('f2', [upd('/a', '-a\n+b')], 'declined'),
    fc('f3', [upd('/a', '-a\n+b')], 'completed'),
    mcp('m1', { status: 'failed', error: { message: 'сервер упал' } }),
    mcp('m2', { result: { content: [], structuredContent: { n: 1 }, _meta: null } }),
  ];
  const s = await setup([read(fixtureWith([turn('t1', items)]))]);
  try {
    await s.hist.update();
    const r = (await s.hist.window({ tail: 9 })).toolResults;
    assert.deepEqual([r.f1.isError, r.f1.text], [true, 'Правка не применена']);
    assert.deepEqual([r.f2.isError, r.f2.text], [true, 'Правка отклонена']);
    assert.deepEqual([r.f3.isError, r.f3.text], [false, '']);
    assert.deepEqual([r.m1.isError, r.m1.text], [true, 'сервер упал']);
    assert.deepEqual([r.m2.isError, r.m2.text], [false, '{"n":1}']);
  } finally {
    s.close();
  }
});

test('dynamicToolCall и subAgentActivity', async () => {
  const items = [
    { type: 'dynamicToolCall', id: 'd1', namespace: null, tool: 'lookup', arguments: { k: 1 }, status: 'completed', contentItems: [{ type: 'inputText', text: 'ответ' }], success: true, durationMs: 1 },
    { type: 'dynamicToolCall', id: 'd2', namespace: null, tool: 'lookup', arguments: 'строка', status: 'failed', contentItems: null, success: false, durationMs: 1 },
    { type: 'subAgentActivity', id: 's1', model: null, reasoningEffort: null, kind: 'started', agentThreadId: 'th2', agentPath: 'root/worker' },
  ];
  const s = await setup([read(fixtureWith([turn('t1', items)]))]);
  try {
    await s.hist.update();
    const w = await s.hist.window({ tail: 9 });
    const b = w.items.map((i) => i.blocks![0]);
    assert.deepEqual([b[0].name, b[0].input], ['lookup', { k: 1 }]);
    assert.deepEqual(b[1].input, { value: 'строка' });
    assert.deepEqual([b[2].name, b[2].input], ['Task', { description: 'started: root/worker', prompt: '' }]);
    assert.deepEqual([w.toolResults.d1.text, w.toolResults.d1.isError, w.toolResults.d2.isError], ['ответ', false, true]);
  } finally {
    s.close();
  }
});

test('картинки получают ссылки и отдаются отдельно от текста ленты', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-image-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1kAAAAASUVORK5CYII=', 'base64');
  const file = path.join(dir, 'image.png');
  fs.writeFileSync(file, png);
  const um = (id: string, content: unknown[]) => ({ type: 'userMessage', id, clientId: null, content });
  const items = [um('u1', [{ type: 'localImage', path: file }, { type: 'image', url: `data:image/png;base64,${png.toString('base64')}` }]), um('u2', [{ type: 'text', text: 'с текстом', text_elements: [] }, { type: 'localImage', path: file }])];
  const s = await setup([read(fixtureWith([turn('t1', items)]))]);
  try {
    await s.hist.update();
    const rows = (await s.hist.window({ tail: 5 })).items;
    assert.deepEqual(rows.map((i) => i.text), ['', 'с текстом']);
    assert.deepEqual(rows.map((i) => i.images), [
      [{ ref: 'u1:0', mediaType: 'image/png' }, { ref: 'u1:1', mediaType: 'image/png' }],
      [{ ref: 'u2:1', mediaType: 'image/png' }],
    ]);
    assert.equal(JSON.stringify(rows).includes(png.toString('base64')), false);
    for (const [uuid, block] of [['u1', 0], ['u1', 1], ['u2', 1]] as const) assert.deepEqual(await s.hist.image(uuid, block), { mediaType: 'image/png', data: png });
    assert.equal(await s.hist.image('u2', 0), null);
    assert.equal(await s.hist.image('unknown', 0), null);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('картинка после удаления временного файла восстанавливается из записи Codex', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-image-rollout-'));
  const file = path.join(dir, 'rollout.jsonl');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1kAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(file, [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` }] } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u1' } } },
  ].map((r) => JSON.stringify(r)).join('\n'));
  const user = { type: 'userMessage', id: 'u1', clientId: 'client1', content: [{ type: 'localImage', path: path.join(dir, 'deleted.png') }] };
  const s = await setup([read({ thread: { ...FIXTURE.thread, path: file, turns: [turn('t1', [user])] } })]);
  try {
    await s.hist.update();
    assert.deepEqual(await s.hist.image('client1', 0), { mediaType: 'image/png', data: png });
    assert.equal(await s.hist.image('u1', 0), null);
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ошибка и прерывание хода — системная строка после элементов хода: при чтении и по turn/completed', async () => {
  const failed = { ...turn('t1', [agent('a1', 'x')]), status: 'failed', error: { message: 'лимит исчерпан', codexErrorInfo: null, additionalDetails: null, misalignment: null } };
  const cut = { ...turn('t2', [agent('a2', 'y')]), status: 'interrupted' };
  const s = await setup([read(fixtureWith([failed, cut]))]);
  try {
    await s.hist.update();
    const items = (await s.hist.window({ tail: 9 })).items;
    assert.deepEqual(items.map((i) => [i.uuid, i.kind, i.subtype, i.level, i.text]), [
      ['a1', 'assistant', undefined, undefined, undefined],
      ['t1:end', 'system', 'turn_error', 'error', 'лимит исчерпан'],
      ['a2', 'assistant', undefined, undefined, undefined],
      ['t2:end', 'system', 'turn_interrupted', 'info', 'Ход прерван'],
    ]);
    const live = { ...turn('t3', [agent('a3', 'z')]), status: 'failed', error: null };
    await s.hist.push({ method: 'turn/completed', params: { threadId: TH, turn: live } });
    await s.hist.push({ method: 'turn/completed', params: { threadId: TH, turn: live } });
    const tail = (await s.hist.itemsFrom(4)).items;
    assert.deepEqual(tail.map((i) => [i.uuid, i.text]), [['a3', undefined], ['t3:end', 'Ход завершился ошибкой']]);
    // успешный ход строки не добавляет
    await s.hist.push({ method: 'turn/completed', params: { threadId: TH, turn: turn('t4', []) } });
    assert.equal(s.hist.total, 6);
  } finally {
    s.close();
  }
});

test('windowRange: limit зажимается в 1..300, границы не выходят за total', () => {
  assert.deepEqual(windowRange(1000, { limit: 0 }), { start: 999, end: 1000 });
  assert.deepEqual(windowRange(1000, { limit: 5000 }), { start: 700, end: 1000 });
  assert.deepEqual(windowRange(1000, { after: 10, limit: 5000 }), { start: 10, end: 310 });
  assert.deepEqual(windowRange(10, { after: 99 }), { start: 10, end: 10 });
  assert.deepEqual(windowRange(10, { before: -5 }), { start: 0, end: 0 });
  assert.deepEqual(windowRange(10, { tail: 99 }), { start: 0, end: 10 });
});

test('только not materialized / no rollout found — пустая история; прочие ошибки пробрасываются и повтор не чаще retryMs', async () => {
  for (const message of ['thread th1 is not materialized yet', 'No rollout found for thread th1', 'thread/read: list_turns is not supported yet']) {
    const s = await setup([{ expect: { method: 'thread/read' }, reply: { error: { code: -32600, message } } }]);
    try {
      assert.equal((await s.hist.update()).appendedFrom, 0);
      await s.hist.update();
      assert.equal(s.reads(), 1, 'пустая история — не ошибка, повторного чтения нет');
    } finally {
      s.close();
    }
  }
  const s = await setup([{ expect: { method: 'thread/read' }, reply: { error: { code: -32600, message: 'thread th1 not found' } } }]);
  try {
    await assert.rejects(s.hist.update(), /not found/);
    // в окне ожидания чтение не повторяется ни по update, ни по push (и они не бросают)
    await s.hist.update();
    await s.hist.push(done('t1', agent('a1', 'x')));
    assert.equal(s.reads(), 1);
    assert.equal(s.hist.total, 0);
  } finally {
    s.close();
  }
});

test('ошибка разбора записи не залипает: следующее чтение (после паузы) загружает историю', async () => {
  const broken = { thread: { ...FIXTURE.thread, turns: [{ id: 't1', items: 5 }] } };
  const s = await setup([read(broken), read(fixtureWith([turn('t1', [agent('a1', 'один')])]))], 0);
  try {
    await assert.rejects(s.hist.update(), TypeError);
    await s.hist.update();
    assert.equal(s.hist.total, 1);
    assert.equal(s.reads(), 2);
  } finally {
    s.close();
  }
});

test('push после упавшего чтения: ничего не добавляет, следующий update читает и находит элемент', async () => {
  const s = await setup([
    { expect: { method: 'thread/read' }, reply: { error: { code: -32000, message: 'boom' } } },
    read(fixtureWith([turn('t1', [agent('a1', 'один')])])),
  ], 0);
  try {
    await s.hist.push(done('t1', agent('a1', 'один')));
    assert.equal(s.hist.total, 0);
    await s.hist.update();
    assert.deepEqual((await s.hist.window({ tail: 5 })).items.map((i) => i.uuid), ['a1']);
  } finally {
    s.close();
  }
});

test('индексы блоков истории совпадают с потоком раннера, в том числе при параллельных элементах', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-hist-par-'));
  const scenario = path.join(dir, 's.json');
  fs.writeFileSync(scenario, JSON.stringify([read(fixtureWith([]))]));
  const server = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [FAKE, scenario], requestTimeoutMs: 30_000 });
  await server.start();
  const hist = new CodexHistory(server, TH);
  const blocks: { i: number; type: string; name?: string }[] = [];
  const runner = new CodexRunner({
    sessionId: TH, cwd: dir, settings: {}, config: {} as any, server, threadLoaded: true, tmpDir: path.join(dir, 'tmp'),
    emit: (_id, e: any) => { if (e.type === 'stream') for (const x of e.events) if (x.k === 'block') blocks.push({ i: x.i, type: x.type, name: x.name }); },
    onExit: () => {},
  });
  try {
    const T = 't1';
    const um = { type: 'userMessage', id: 'um', clientId: 'c', content: [] };
    const A = cmd('A', null, null, 'inProgress');
    const B = { type: 'reasoning', id: 'B', summary: ['r'], content: [] };
    const C = fc('C', [{ path: '/n', kind: { type: 'add' }, diff: 'x' }], 'inProgress');
    const D = mcp('D');
    const E = agent('E', 'готово');
    const extra = [
      { type: 'dynamicToolCall', id: 'F', tool: 'lookup', arguments: {}, status: 'completed', contentItems: [], success: true },
      { type: 'webSearch', id: 'G', query: 'test', status: 'completed' },
      { type: 'plan', id: 'H', text: '- проверить' },
      { type: 'collabAgentToolCall', id: 'I', tool: 'spawnAgent', status: 'completed', receiverThreadIds: [], agentsStates: {} },
      { type: 'subAgentActivity', id: 'J', kind: 'started', agentPath: 'root/worker' },
    ];
    const seq: [string, object][] = [
      ['turn/started', { turn: turn(T, []) }],
      ['item/started', { turnId: T, item: um }],
      ['item/started', { turnId: T, item: A }],
      ['item/started', { turnId: T, item: B }],
      ['item/started', { turnId: T, item: C }],
      ['item/completed', { turnId: T, item: B }],
      ['item/completed', { turnId: T, item: { ...C, status: 'completed' } }],
      ['item/started', { turnId: T, item: D }],
      ['item/completed', { turnId: T, item: D }],
      ['item/completed', { turnId: T, item: { ...A, status: 'completed', aggregatedOutput: 'o', exitCode: 0 } }],
      ['item/started', { turnId: T, item: E }],
      ['item/completed', { turnId: T, item: E }],
      ...extra.flatMap((item): [string, object][] => [
        ['item/started', { turnId: T, item }],
        ['item/completed', { turnId: T, item }],
      ]),
    ];
    for (const [method, params] of seq) {
      (runner as any).onNotification(method, { threadId: TH, ...params });
      await hist.push({ method, params: { threadId: TH, ...params } });
    }
    await waitFor(() => blocks.length === 10, 'блоки потока');
    const items = (await hist.window({ tail: 20 })).items.filter((i) => i.blocks);
    // порядок элементов — порядок завершения (B, C, D, A, E), а номера блоков — порядок старта (A, B, C, D, E), как в потоке
    assert.deepEqual(items.map((i) => i.uuid), ['B', 'C', 'D', 'A', 'E', 'F', 'G', 'H', 'I', 'J']);
    assert.deepEqual(
      items.map((i) => ({ i: i.blockIndex, type: i.blocks![0].type, name: i.blocks![0].name })).sort((x, y) => x.i! - y.i!),
      blocks,
    );
    assert.ok(items.every((i) => i.msgId === T));
    assert.equal(blocks[2].name, 'Write');
    assert.deepEqual(blocks.slice(5).map((b) => b.name), ['lookup', 'WebSearch', 'TodoWrite', 'Task', 'Task']);
  } finally {
    runner.close();
    server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('сообщение пользователя: uuid = clientId (при чтении и по уведомлению), без clientId — id элемента; повтор не дублирует', async () => {
  const um = (id: string, clientId: string | null, text: string) => ({ type: 'userMessage', id, clientId, content: [{ type: 'text', text, text_elements: [] }] });
  const s = await setup([read(fixtureWith([turn('t1', [um('i1', 'c1', 'раз'), um('i2', null, 'два')])]))]);
  try {
    await s.hist.update();
    // то же сообщение приходит ещё и живым уведомлением (с clientId и без) — второй строки быть не должно
    await s.hist.push({ method: 'item/completed', params: { threadId: TH, turnId: 't1', item: um('i1', 'c1', 'раз') } });
    await s.hist.push({ method: 'item/completed', params: { threadId: TH, turnId: 't1', item: um('i2', null, 'два') } });
    await s.hist.push({ method: 'item/completed', params: { threadId: TH, turnId: 't1', item: um('i3', 'c3', 'три') } });
    const items = (await s.hist.window({ tail: 9 })).items;
    assert.deepEqual(items.map((i) => [i.uuid, i.text]), [['c1', 'раз'], ['i2', 'два'], ['c3', 'три']]);
  } finally {
    s.close();
  }
});

test('сообщение пользователя: uuid берётся у раннера по id элемента (clientId не нужен и не мешает)', async () => {
  const um = (id: string, clientId: string | null, text: string) => ({ type: 'userMessage', id, clientId, content: [{ type: 'text', text, text_elements: [] }] });
  const known: Record<string, string> = { i1: 'ours-1', i2: 'ours-2' };
  const s = await setup([read(fixtureWith([turn('t1', [um('i1', null, 'раз'), um('i2', 'чужой', 'два'), um('i3', 'c3', 'три')])]))]);
  try {
    (s.hist as any).userUuidOf = (id: string) => known[id];
    await s.hist.update();
    await s.hist.push({ method: 'item/started', params: { threadId: TH, turnId: 't1', item: um('i1', null, 'раз') } });
    const items = (await s.hist.window({ tail: 9 })).items;
    assert.deepEqual(items.map((i) => [i.uuid, i.text]), [['ours-1', 'раз'], ['ours-2', 'два'], ['c3', 'три']]);
  } finally {
    s.close();
  }
});

for (const completeVia of ['item/completed', 'turn/completed']) {
  test(`growing thread/read text and reasoning are finalized in place by ${completeVia} and change epoch once`, async () => {
    const reasoning = (text: string) => ({ type: 'reasoning', id: 'r-growing', summary: [text], content: [] });
    const s = await setup([read(fixtureWith([{ ...turn('t-growing', [reasoning('first thought'), agent('a-growing', 'first ')]), status: 'inProgress' }]))]);
    try {
      await s.hist.update();
      const initial = await s.hist.window({ tail: 10 });
      assert.deepEqual(initial.items.map((i) => (i as any).provisional), [true, true]);
      const finals = [reasoning('first thought, final reasoning'), agent('a-growing', 'first final answer')];
      const finish = async () => {
        if (completeVia === 'turn/completed') await s.hist.push({ method: completeVia, params: { threadId: TH, turn: turn('t-growing', finals) } });
        else for (const item of finals) await s.hist.push(done('t-growing', item));
      };
      await finish();
      const final = await s.hist.window({ tail: 10 });
      assert.deepEqual(final.items.map((i) => [i.seq, i.uuid, i.msgId, i.blockIndex]), [[0, 'r-growing', 't-growing', 0], [1, 'a-growing', 't-growing', 1]]);
      assert.deepEqual(final.items.map((i) => i.blocks![0].text), ['first thought, final reasoning', 'first final answer']);
      assert.ok(final.items.every((i) => !(i as any).provisional));
      assert.ok(final.epoch > initial.epoch, 'already subscribed clients need an epoch change, not just a newer HTTP window');
      await finish();
      assert.equal(s.hist.total, 2);
      assert.equal(s.hist.epoch, final.epoch, 'duplicate completions must not invalidate the feed again');
    } finally { s.close(); }
  });
}
