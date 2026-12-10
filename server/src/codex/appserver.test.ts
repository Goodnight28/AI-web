import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { AppServer } from './appserver.ts';

const FAKE = path.join(import.meta.dirname, 'fake-appserver.ts');

function setup(steps: unknown[] | { mode: 'byMethod'; handlers: Record<string, unknown> }, requestTimeoutMs?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-as-'));
  const scenario = path.join(dir, 's.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scenario, JSON.stringify(steps));
  const srv = new AppServer({
    codexPath: process.execPath,
    codexHome: dir,
    args: [FAKE, scenario],
    env: { FAKE_APPSERVER_LOG: log },
    requestTimeoutMs,
  });
  const sent = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const done = () => {
    srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { srv, sent, done };
}

test('initialize один раз с clientInfo и experimentalApi, затем initialized', async () => {
  const { srv, sent, done } = setup([]);
  try {
    await srv.start();
    for (let i = 0; i < 50 && sent().length < 2; i++) await new Promise((r) => setTimeout(r, 20)); // initialized пишется после ответа
    const msgs = sent();
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].method, 'initialize');
    assert.equal(msgs[0].params.clientInfo.name, 'claude-web');
    assert.equal(msgs[0].params.capabilities.experimentalApi, true);
    assert.equal('jsonrpc' in msgs[0], false);
    assert.deepEqual(msgs[1], { method: 'initialized' });
    assert.equal(msgs.filter((m) => m.method === 'initialize').length, 1);
  } finally {
    done();
  }
});

test('request получает результат по id; ошибка reject', async () => {
  const { srv, done } = setup([
    { expect: { method: 'a', params: { x: 1 } }, reply: { result: { ok: 1 } } },
    { expect: { method: 'b' }, reply: { error: { code: -1, message: 'плохо' } } },
  ]);
  try {
    await srv.start();
    assert.deepEqual(await srv.request('a', { x: 1, y: 2 }), { ok: 1 });
    await assert.rejects(srv.request('b'), /плохо/);
  } finally {
    done();
  }
});

test('Mac: запросы идут через Unix-сокет, при обрыве незавершённые запросы отклоняются', { timeout: 10_000 }, async (t) => {
  const dir = fs.mkdtempSync('/tmp/cw-mac-test-');
  const socketPath = path.join(dir, 'mac.sock');
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const srv = new AppServer({ socketPath, codexPath: '/missing-codex', codexHome: dir });
  t.after(() => {
    srv.stop();
    for (const client of ws.clients) client.terminate();
    ws.close();
    http.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ws.on('connection', (client) => client.on('message', (raw) => {
    const { id, method, params } = JSON.parse(raw.toString());
    if (method === 'initialize') client.send(JSON.stringify({ id, result: { platformOs: 'macos' } }));
    if (method === 'fs/getMetadata') client.send(JSON.stringify({ id, result: { path: params.path, isDirectory: true } }));
    if (method === 'disconnect') client.terminate();
  }));
  http.listen(socketPath);
  await once(http, 'listening');
  await srv.start();
  assert.equal(srv.isMac, true);
  assert.deepEqual(await srv.request('fs/getMetadata', { path: '/Users/example/project' }), { path: '/Users/example/project', isDirectory: true });
  await assert.rejects(srv.request('disconnect'), /app-server завершился/);
  assert.equal(srv.running, false);
  await srv.start();
  assert.equal(srv.running, true);
});

test('уведомление доходит до подписчика; отписка работает', async () => {
  const { srv, done } = setup([
    { expect: { method: 'go' }, reply: { result: {} }, emit: [{ method: 'n1', params: { v: 1 } }, { method: 'n2', delayMs: 20 }] },
  ]);
  try {
    await srv.start();
    const got: string[] = [];
    const off = srv.onNotification((m, p) => {
      got.push(m + ':' + JSON.stringify(p));
      if (m === 'n1') off();
    });
    await srv.request('go');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(got, ['n1:{"v":1}']);
  } finally {
    done();
  }
});

test('запрос сервера: результат обработчика уходит как {id, result}; ошибка обработчика как error', async () => {
  const { srv, sent, done } = setup([
    {
      expect: { method: 'go' },
      reply: { result: {} },
      serverRequest: { method: 'item/commandExecution/requestApproval', params: { command: 'ls' }, id: 7 },
      expectResponse: { id: 7, result: { decision: 'accept' } },
    },
    { serverRequest: { method: 'boom', id: 8 }, expectResponse: { id: 8, error: { code: -32603, message: 'нельзя' } } },
    { expect: { method: 'end' }, reply: { result: 'fin' } },
  ]);
  try {
    await srv.start();
    const calls: any[] = [];
    srv.onServerRequest(async (m, p) => {
      calls.push([m, p]);
      if (m === 'boom') throw new Error('нельзя');
      return { decision: 'accept' };
    });
    await srv.request('go');
    // следующий запрос — только после обоих ответов клиента: фейк последователен
    await waitFor(() => sent().some((m) => m.id === 7 && m.result) && sent().some((m) => m.id === 8 && m.error));
    assert.equal(await srv.request('end'), 'fin');
    assert.deepEqual(calls[0], ['item/commandExecution/requestApproval', { command: 'ls' }]);
    assert.equal(sent().some((m) => m.id === 7 && m.result?.decision === 'accept'), true);
  } finally {
    done();
  }
});

test('несовпадение сценария роняет фейк, request отклоняется', async () => {
  const { srv, done } = setup([{ expect: { method: 'a', params: { x: 1 } }, reply: { result: {} } }]);
  try {
    await srv.start();
    const exited = new Promise<number | null>((r) => srv.onExit(r));
    const p = srv.request('a', { x: 2 }).catch((e) => e);
    assert.equal(await exited, 3);
    assert.match(String(await p), /завершился/);
  } finally {
    done();
  }
});

test('выход процесса: running=false, onExit вызван, висящие request отклонены, новые тоже', async () => {
  const { srv, done } = setup([{ expect: { method: 'die' }, exit: 5 }]);
  try {
    await srv.start();
    assert.equal(srv.running, true);
    const exited = new Promise<number | null>((r) => srv.onExit(r));
    const p = srv.request('die');
    const code = await exited;
    assert.equal(code, 5);
    assert.equal(srv.running, false);
    await assert.rejects(p, /завершился/);
    await assert.rejects(srv.request('x'), /не запущен/);
  } finally {
    done();
  }
});

test('таймаут request', async () => {
  const { srv, done } = setup([{ expect: { method: 'slow' }, emit: [{ method: 'x', delayMs: 2000 }] }]);
  try {
    await srv.start();
    await assert.rejects(srv.request('slow', undefined, 100), /Таймаут/);
    assert.equal(srv.running, true);
  } finally {
    done();
  }
});

test('start: процесс умер до initialize — start отклоняется', async () => {
  const srv = new AppServer({ codexPath: process.execPath, codexHome: os.tmpdir(), args: ['-e', 'process.exit(2)'] });
  await assert.rejects(srv.start(), /завершился/);
  assert.equal(srv.running, false);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 3000) {
  for (let t = 0; !cond() && t < ms; t += 20) await sleep(20);
  assert.equal(cond(), true, 'условие не выполнилось вовремя');
}

// Скрипт-сервер: отвечает на initialize, затем отдаёт заданные куски stdout с паузами; extra — код после рукопожатия.
function inlineServer(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inline-as-'));
  const file = path.join(dir, 's.cjs');
  fs.writeFileSync(
    file,
    `const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (l) => { const m = JSON.parse(l); if (m.method === 'initialize') { process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n'); ${body} } });`,
  );
  return { file, dir };
}

/** Настоящий потомок удерживает pipe после выхода родителя; никаких Codex/аккаунтов. */
async function inheritedPipe(hold: 'both' | 'stderr') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-inherited-pipe-'));
  const file = path.join(dir, 'server.cjs');
  fs.writeFileSync(file, `
    const { spawn } = require('node:child_process');
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') {
        const child = spawn(process.execPath, ['-e', "process.send('ready'); setInterval(() => {}, 60000)"],
          { stdio: ['ignore', ${hold === 'both' ? '1' : "'ignore'"}, 2, 'ipc'] });
        child.once('message', () => {
          process.stdout.write(JSON.stringify({ method: 'holder', params: { pid: child.pid } }) + '\\n');
          process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n');
        });
      } else if (m.method === 'die') {
        const last = JSON.stringify({ method: 'last', params: { text: 'last '.repeat(12000) } });
        process.stdout.write(last + '\\n' + JSON.stringify({ id: m.id, result: 'final reply' }) + '\\n', () => process.exit(7));
      }
    });
  `);
  const srv = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [file] });
  let holder = 0;
  const ready = new Promise<void>((resolve) => srv.onNotification((method, params) => {
    if (method === 'holder') { holder = params.pid; resolve(); }
  }));
  await srv.start();
  await ready;
  const proc = (srv as any).proc;
  const exited = once(proc, 'exit');
  const closed = once(proc, 'close');
  return { srv, proc, exited, closed, holder, async done() {
    srv.stop();
    proc.stdout.resume();
    try { process.kill(holder, 'SIGTERM'); } catch (e: any) { if (e.code !== 'ESRCH') throw e; }
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  } };
}

test('exit с унаследованными pipes: bounded drain отклоняет запросы, освобождает потоки и разрешает новый start', { timeout: 10_000 }, async (t) => {
  const s = await inheritedPipe('both');
  const exits: (number | null)[] = [];
  s.srv.onExit((code) => exits.push(code));
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = s.srv.request('hang').catch((e) => e);
    assert.equal(await s.srv.request('die'), 'final reply');
    await s.exited;
    assert.equal(s.proc.stdout.readableEnded, false, 'потомок действительно держит stdout открытым');
    process.kill(s.holder, 0); // потомок ещё жив, close сам по себе не придёт
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(s.srv.running, false, 'смерть обнаружена до освобождения pipe потомком');
    assert.match(String(await pending), /завершился/);
    await s.closed;
    assert.deepEqual(exits, [7]);
    assert.equal(s.proc.stdout.destroyed && s.proc.stderr.destroyed && s.proc.stdin.destroyed, true);
    t.mock.timers.reset();
    const scenario = path.join(s.proc.spawnargs[1], '..', 'fresh.json');
    fs.writeFileSync(scenario, '[]');
    (s.srv as any).opts.args = [FAKE, scenario];
    await s.srv.start();
    assert.equal(s.srv.running, true);
    await assert.rejects(s.srv.request('unknown'), /Нет шага/);
    assert.deepEqual(exits, [7], 'завершение старых pipes не завершает новый процесс');
  } finally {
    t.mock.timers.reset();
    await s.done();
  }
});

test('exit при удержанном stderr: последние stdout-сообщения дочитываются до onExit с ограничением ожидания', { timeout: 10_000 }, async (t) => {
  const s = await inheritedPipe('stderr');
  const order: string[] = [];
  s.srv.onNotification((method, params) => {
    if (method === 'last') { assert.equal(params.text, 'last '.repeat(12000)); order.push('last'); }
  });
  s.srv.onExit(() => order.push('exit'));
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    s.proc.stdout.pause(); // финальные байты уже в pipe, но ещё не разобраны клиентом
    const outputEnded = once(s.proc.stdout, 'end');
    const reply = s.srv.request('die').catch((e) => e);
    await s.exited;
    assert.equal(s.srv.running, true);
    s.proc.stdout.resume();
    assert.equal(await reply, 'final reply');
    await outputEnded;
    assert.deepEqual(order, ['last'], 'exit не обрывает разбор последних сообщений');
    t.mock.timers.tick(1000);
    assert.equal(s.srv.running, false, 'дочитан stdout; ожидание чужого stderr ограничено');
    assert.deepEqual(order, ['last', 'exit']);
    process.kill(s.holder, 0);
    await s.closed;
  } finally {
    t.mock.timers.reset();
    await s.done();
  }
});

test('разбор stdout: JSON разорван по data-событиям (в т.ч. посреди кириллицы), пустые строки и мусор пропускаются', async () => {
  const { file, dir } = inlineServer(`
    const full = Buffer.from('{"method":"n","params":{"t":"привет"}}\\n');
    const cut = full.indexOf(0xd0) + 1; // посреди двухбайтовой буквы
    const chunks = [full.subarray(0, 12), full.subarray(12, cut), full.subarray(cut), Buffer.from('\\n  \\nмусор не json\\nnull\\n42\\n{"method":"m"}\\n')];
    chunks.forEach((c, i) => setTimeout(() => process.stdout.write(c), 40 * (i + 1)));`);
  const err = mock.method(console, 'error', () => {});
  const srv = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [file] });
  try {
    const got: any[] = [];
    srv.onNotification((m, p) => got.push([m, p]));
    await srv.start();
    await waitFor(() => got.length >= 2);
    await sleep(100);
    assert.deepEqual(got, [['n', { t: 'привет' }], ['m', undefined]]);
  } finally {
    err.mock.restore();
    srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('onExit вызывается ровно один раз, в том числе при ENOENT (error и close); start отклоняется с путём', async () => {
  const bin = '/нет/такого/codex';
  const srv = new AppServer({ codexPath: bin, codexHome: os.tmpdir() });
  const err = mock.method(console, 'error', () => {});
  try {
    let exits = 0;
    srv.onExit(() => exits++);
    await assert.rejects(srv.start(), (e: Error) => e.message.includes(bin) && /Не удалось запустить/.test(e.message));
    await sleep(200); // дать прийти close после error
    assert.equal(exits, 1);
  } finally {
    err.mock.restore();
  }
});

test('onExit: исключение обработчика не мешает остальным; обычный выход — один вызов', async () => {
  const { srv, done } = setup([{ expect: { method: 'die' }, exit: 0 }]);
  const err = mock.method(console, 'error', () => {});
  try {
    await srv.start();
    const calls: string[] = [];
    srv.onExit(() => {
      calls.push('a');
      throw new Error('boom');
    });
    srv.onExit(() => calls.push('b'));
    void srv.request('die').catch(() => {});
    await waitFor(() => calls.length >= 2);
    await sleep(100);
    assert.deepEqual(calls, ['a', 'b']);
  } finally {
    err.mock.restore();
    done();
  }
});

test('onExit возвращает функцию отписки', async () => {
  const { srv, done } = setup([{ expect: { method: 'die' }, exit: 0 }]);
  try {
    await srv.start();
    const calls: string[] = [];
    const off = srv.onExit(() => calls.push('off'));
    srv.onExit(() => calls.push('on'));
    off();
    void srv.request('die').catch(() => {});
    await waitFor(() => calls.length >= 1);
    await sleep(100);
    assert.deepEqual(calls, ['on']);
  } finally {
    done();
  }
});

test('после неудачного start повторный start работает', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-as-'));
  const scenario = path.join(dir, 's.json');
  fs.writeFileSync(scenario, '[]');
  const err = mock.method(console, 'error', () => {});
  const srv = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [FAKE, scenario] });
  try {
    // первый запуск: процесс сразу умирает
    (srv as any).opts.args = ['-e', 'process.exit(2)'];
    await assert.rejects(srv.start(), /завершился/);
    assert.equal(srv.running, false);
    (srv as any).opts.args = [FAKE, scenario];
    await srv.start();
    assert.equal(srv.running, true);
    assert.deepEqual(await srv.request('nope').catch((e) => e.code), -32601);
  } finally {
    err.mock.restore();
    srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('несериализуемые params: reject без записи в pending и таймера', async () => {
  const { srv, done } = setup([]);
  try {
    await srv.start();
    const cyc: any = {};
    cyc.self = cyc;
    await assert.rejects(srv.request('x', cyc), /сериализовать/);
    assert.equal((srv as any).pending.size, 0);
    const big = { n: 1n };
    await assert.rejects(srv.request('x', big), /сериализовать/);
    assert.equal((srv as any).pending.size, 0);
  } finally {
    done();
  }
});

test('ошибка сервера сохраняет code и data', async () => {
  const { srv, done } = setup([{ expect: { method: 'a' }, reply: { error: { code: -32000, message: 'нет', data: { why: 1 } } } }]);
  try {
    await srv.start();
    const e: any = await srv.request('a').catch((x) => x);
    assert.equal(e.code, -32000);
    assert.deepEqual(e.data, { why: 1 });
    assert.match(e.message, /нет/);
  } finally {
    done();
  }
});

test('stderr процесса идёт в console.error с префиксом [codex]', async () => {
  const { srv, done } = setup([{ expect: { method: 'go' }, reply: { result: {} }, stderr: 'привет из stderr' }]);
  const err = mock.method(console, 'error', () => {});
  try {
    await srv.start();
    await srv.request('go');
    await waitFor(() => err.mock.calls.some((c) => c.arguments[0] === '[codex]' && c.arguments[1] === 'привет из stderr'));
  } finally {
    err.mock.restore();
    done();
  }
});

test('stderr: URL с токеном скрыт даже при разрыве строки между data-событиями', async () => {
  const { srv, done } = setup([]);
  const err = mock.method(console, 'error', () => {});
  try {
    await srv.start();
    const stderr = (srv as any).proc.stderr;
    stderr.emit('data', 'failed https://user:pass@h.test/mcp?token=partial');
    assert.equal(err.mock.calls.length, 0, 'незавершённая строка не логируется');
    stderr.emit('data', '-secret&next=other#fragment at retry\n');
    const lines = err.mock.calls.map((c) => c.arguments.join(' '));
    assert.deepEqual(lines, ['[codex] failed https://***@h.test/mcp?*** at retry']);
    stderr.emit('data', 'last https://h.test/mcp?token=unterminated');
    stderr.emit('end');
    assert.equal(err.mock.calls.at(-1)?.arguments.join(' '), '[codex] last https://h.test/mcp?***');
  } finally {
    done();
    err.mock.restore();
  }
});

test('таймаут request по умолчанию 60 с (на поддельных таймерах)', { timeout: 10_000 }, async () => {
  const { srv, done } = setup([{ expect: { method: 'slow' } }]);
  try {
    await srv.start();
    mock.timers.enable({ apis: ['setTimeout'] });
    let rejected = false;
    const p = srv.request('slow').catch((e) => ((rejected = true), e));
    mock.timers.tick(59_999);
    await Promise.resolve();
    assert.equal(rejected, false);
    mock.timers.tick(1);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(rejected, true); // без этой проверки мутант с большим таймаутом завис бы на await p
    assert.match(String(await p), /Таймаут/);
  } finally {
    mock.timers.reset();
    done();
  }
});

test('серверный запрос без обработчика получает ошибку -32601', async () => {
  const { srv, sent, done } = setup([
    { expect: { method: 'go' }, reply: { result: {} }, serverRequest: { method: 'foo', id: 1 }, expectResponse: { id: 1, error: { code: -32601 } } },
    { expect: { method: 'end' }, reply: { result: 'ok' } },
  ]);
  try {
    await srv.start();
    await srv.request('go');
    await waitFor(() => sent().some((m) => m.id === 1 && m.error?.code === -32601)); // фейк последователен
    assert.equal(await srv.request('end'), 'ok'); // фейк жив => ответ -32601 совпал
  } finally {
    done();
  }
});

test('stop: SIGTERM, а если процесс не вышел — SIGKILL', async () => {
  const { file, dir } = inlineServer(`process.on('SIGTERM', () => {}); process.stdout.write(JSON.stringify({ method: 'ready' }) + '\\n');`);
  // обработчик SIGTERM должен встать до сигнала: ставим его в начале скрипта
  fs.writeFileSync(file, `process.on('SIGTERM', () => {});\n` + fs.readFileSync(file, 'utf8'));
  const srv = new AppServer({ codexPath: process.execPath, codexHome: dir, args: [file], killTimeoutMs: 300 });
  try {
    let code: number | null | undefined;
    srv.onExit((c) => (code = c));
    const ready = new Promise<void>((r) => srv.onNotification((m) => m === 'ready' && r()));
    await srv.start();
    await ready;
    const t0 = Date.now();
    srv.stop();
    await sleep(150);
    assert.equal(srv.running, true); // SIGTERM проигнорирован
    await waitFor(() => !srv.running);
    assert.equal(Date.now() - t0 >= 250, true);
    assert.equal(code, null); // убит сигналом
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('фейк: async-шаг срабатывает, пока ждёт ответ на serverRequest; emit/serverRequest без expect; replyDelayMs', async () => {
  const { srv, sent, done } = setup([
    { expect: { method: 'go' }, reply: { result: {} } },
    { emit: [{ method: 'tick' }] }, // без expect
    { serverRequest: { method: 'ask', id: 'q' }, expectResponse: { id: 'q', result: { ok: 1 } } }, // без expect
    { expect: { method: 'turn/interrupt' }, async: true, reply: { result: 'int' }, replyDelayMs: 50 },
    { expect: { method: 'end' }, reply: { result: 'fin' } },
  ]);
  try {
    await srv.start();
    const ticks: string[] = [];
    srv.onNotification((m) => ticks.push(m));
    let release!: (v: unknown) => void;
    srv.onServerRequest(() => new Promise((r) => (release = r)));
    await srv.request('go');
    await waitFor(() => typeof release === 'function');
    const t0 = Date.now();
    const int = await srv.request('turn/interrupt'); // пока сервер ждёт ответ на ask
    assert.equal(int, 'int');
    assert.equal(Date.now() - t0 >= 45, true);
    release({ ok: 1 });
    await waitFor(() => sent().some((m) => m.id === 'q' && m.result)); // ответ клиента — раньше следующего запроса
    assert.equal(await srv.request('end'), 'fin');
    assert.deepEqual(ticks, ['tick']);
  } finally {
    done();
  }
});

test('фейк: постороннее сообщение при ожидании ответа без подходящего async-шага роняет фейк', async () => {
  const { srv, done } = setup([{ serverRequest: { method: 'ask', id: 1 } }]);
  const err = mock.method(console, 'error', () => {});
  try {
    srv.onServerRequest(() => new Promise(() => {})); // ответа не будет
    await srv.start();
    const exited = new Promise<number | null>((r) => srv.onExit(r));
    void srv.request('stranger').catch(() => {});
    assert.equal(await exited, 3);
  } finally {
    err.mock.restore();
    done();
  }
});

test('фейк byMethod: порядок и число запросов не важны, emit и serverRequest после ответа, неизвестный метод — ошибка', async () => {
  const { srv, done } = setup({
    mode: 'byMethod',
    handlers: {
      'thread/read': { result: { n: 1 } },
      'account/read': { error: { code: -5, message: 'нет' } },
      seq: [{ result: 'a' }, { result: 'b' }],
      go: { result: {}, emit: [{ method: 'tick', params: { v: 1 } }], serverRequest: { method: 'ask', id: 'q' } },
    },
  });
  try {
    const got: string[] = [];
    srv.onNotification((m) => got.push(m));
    let asked = '';
    srv.onServerRequest(async (m) => {
      asked = m;
      return { ok: 1 };
    });
    await srv.start();
    assert.deepEqual(await srv.request('thread/read'), { n: 1 });
    await assert.rejects(srv.request('account/read'), /нет/);
    assert.deepEqual(await srv.request('thread/read'), { n: 1 }); // повторно и в другом порядке
    await assert.rejects(srv.request('constructor'), /Нет обработчика/);
    assert.deepEqual([await srv.request('seq'), await srv.request('seq'), await srv.request('seq')], ['a', 'b', 'b']);
    await srv.request('go');
    await waitFor(() => asked === 'ask' && got.includes('tick'));
    assert.deepEqual(await srv.request('thread/read'), { n: 1 }); // ответ клиента на serverRequest не ломает фейк
  } finally {
    done();
  }
});
