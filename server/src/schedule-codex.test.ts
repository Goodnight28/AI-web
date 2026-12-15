import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { TeamMembers } from './team/members.ts';
import { generateCertificate } from './team/peers.ts';

const THREAD = '11111111-1111-4111-8111-111111111111';
const SERVER = path.join(import.meta.dirname, 'index.ts');
const FAKE = path.join(import.meta.dirname, 'codex/fake-appserver.ts');
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

async function rig(loggedIn: boolean, bot: boolean | 'group' | 'gemini' = false, restart = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-schedule-codex-'));
  if (bot === 'group') {
    const root = path.join(dir, 'team', 'data');
    fs.mkdirSync(root, { recursive: true });
    generateCertificate(root);
    const members = new TeamMembers(path.join(root, 'members.sqlite'));
    members.registerOwner(2);
    members.close();
    fs.writeFileSync(path.join(root, 'team.json'), JSON.stringify({
      role: 'host', botToken: '3:team', username: 'test_bot', telegramId: 2, offset: 0,
      groupId: -101, groupName: 'Test', engine: 'codex', since: Date.now() - 5000, enabledAt: Date.now(),
      destination: { teamKey: 'DEV', teamId: 'target', apiKey: 'test-key' },
    }));
  }
  const protocol = path.join(dir, 'protocol.jsonl');
  const inbox = path.join(dir, 'inbox.json');
  const telegram = path.join(dir, 'telegram.jsonl');
  fs.writeFileSync(inbox, '[]');
  fs.writeFileSync(telegram, '');
  const preload = path.join(dir, 'telegram.mjs');
  fs.writeFileSync(preload, String.raw`import fs from 'node:fs';
import path from 'node:path';
if (${bot === 'group'}) {
  const { TailscaleNetwork } = await import(${JSON.stringify(new URL('./team/network.ts', import.meta.url).href)});
  TailscaleNetwork.prototype.start = async () => '100.76.0.1';
  TailscaleNetwork.prototype.serve = async () => {};
  TailscaleNetwork.prototype.stop = async () => {};
}
const inbox = ${JSON.stringify(inbox)};
const log = ${JSON.stringify(telegram)};
let messageId = 100;
if (process.platform !== 'linux') {
  // The Linux host metrics module reads /proc at startup, before Telegram can poll.
  const read = fs.readFileSync;
  fs.readFileSync = (file, ...args) => file === '/proc/stat' ? 'cpu 1 0 0 9 0 0 0 0' :
    file === '/proc/meminfo' ? 'MemTotal: 1024' : read(file, ...args);
}
if (${restart}) {
  const originalInterval = globalThis.setInterval;
  let capture = false;
  let restartTick;
  globalThis.setInterval = (fn, ms, ...args) => {
    if (capture && ms === 1000) { restartTick = fn; return {unref() {}}; }
    return originalInterval(fn, ms, ...args);
  };
  process.on('message', (message) => {
    if (message === 'armRestart') {
      capture = true;
      process.emit('SIGUSR2');
      capture = false;
      process.send('armed');
    }
    if (message === 'tickRestart') {
      for (let i = 0; i < 3; i++) restartTick();
      setImmediate(() => process.send('ticked'));
    }
  });
}
globalThis.fetch = async (url, options) => {
  if (url === 'https://api.linear.app/graphql' && options.headers.authorization === 'test-key') {
    fs.appendFileSync(log, JSON.stringify({method: 'Linear', body: JSON.parse(options.body)}) + '\n');
    return Response.json({data: {issueCreate: {success: true, issue: {identifier: 'DEV-1', url: 'https://linear.app/team/issue/DEV-1'}}}});
  }
  if (!String(url).startsWith('https://api.telegram.org/')) throw new Error('unexpected external request');
  const method = String(url).split('/').at(-1);
  const body = JSON.parse(options.body);
  fs.appendFileSync(log, JSON.stringify({method, body}) + '\n');
  if (method === 'getUpdates') {
    const updates = () => JSON.parse(fs.readFileSync(inbox, 'utf8')).filter((u) => u.update_id >= (body.offset || 0));
    if (!updates().length) await new Promise((resolve) => {
      const watcher = fs.watch(path.dirname(inbox), () => { if (updates().length) { watcher.close(); resolve(); } });
      if (updates().length) { watcher.close(); resolve(); }
    });
    return Response.json({ok: true, result: updates()});
  }
  return Response.json({ok: true, result: method === 'createForumTopic' ? {message_thread_id: 8} : {message_id: ++messageId}});
};
`);
  if (bot === true) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ defaults: { engine: 'codex', model: 'haiku', effort: 'max', permissionMode: 'auto' }, chatBot: { bot: '1', topics: {}, unlockedAt: Date.now(), offset: 0 } }));
  const geminiPath = path.join(dir, 'fake-agy');
  if (bot === 'gemini') {
    fs.mkdirSync(path.join(dir, 'gemini-chats'));
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      engines: { [THREAD]: 'gemini' },
      geminiChats: { [THREAD]: { cwd: dir, title: 'История Gemini', nativeId: 'native', prompts: 1, createdAt: Date.now(), updatedAt: Date.now() } },
      chatBot: { bot: '1', topics: { [THREAD]: 7 }, unlockedAt: Date.now(), offset: 0 },
    }));
    fs.writeFileSync(geminiPath, `#!${process.execPath}
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (method === 'session/resume' && params.sessionId === 'native' || method === 'session/set_mode') return send({ id, result: {} });
  if (method !== 'session/prompt' || params.sessionId !== 'native') throw Error(method);
  send({ method: 'session/update', params: { sessionId: 'native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Gemini — ' + params.prompt[0].text } } } });
  send({ id, result: { stopReason: 'end_turn' } });
});
`, { mode: 0o700 });
  }
  fs.writeFileSync(protocol, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ mode: 'byMethod', handlers: {
    'account/read': { ...(restart ? { delayMs: 60_000 } : {}), result: { account: loggedIn ? { type: 'chatgpt', planType: 'plus', email: 'fake@example.test' } : null } },
    'account/rateLimits/read': { result: { rateLimitsByLimitId: {} } },
    'model/list': { result: { data: [{ model: 'gpt-test', isDefault: true, supportedReasoningEfforts: [], serviceTiers: [], additionalSpeedTiers: [] }], nextCursor: null } },
    'thread/list': { result: { data: [], nextCursor: null } },
    'thread/start': { result: { thread: { id: THREAD, cwd: dir, turns: [] } } },
    'thread/read': { result: { thread: { id: THREAD, cwd: dir, turns: [] } } },
    'thread/name/set': { result: {} },
    'turn/start': { result: { turn: { id: 'turn', status: 'inProgress' } }, emit: [
      { method: 'turn/started', params: { threadId: THREAD, turn: { id: 'turn', status: 'inProgress' } } },
      { method: 'item/completed', params: { threadId: THREAD, turnId: 'turn', item: { type: 'agentMessage', id: 'answer', text: bot === 'group' ? JSON.stringify({ title: 'Экспорт', description: 'В CSV' }) : 'Готово' } } },
      { method: 'turn/completed', params: { threadId: THREAD, turn: { id: 'turn', status: 'completed', items: [] } } },
    ] },
  } }));
  const bin = path.join(dir, 'fake-codex');
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE)} ${quote(scenario)}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 0, host: '127.0.0.1', disableIpAllowlist: true, codexPath: bin, claudePath: '/nonexistent/fake-claude', publicOrigins: ['http://127.0.0.1'], geminiPath, chatBot: bot === true || bot === 'gemini' ? { botToken: '1:fake', chatId: '2' } : undefined }));
  const child = spawn(process.execPath, ['--import', preload, SERVER], { env: { ...process.env, CLAUDE_WEB_CONFIG_DIR: dir, CLAUDE_WEB_DATA_DIR: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), XDG_DATA_HOME: path.join(dir, 'xdg'), FAKE_APPSERVER_LOG: protocol }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let errors = '';
  child.stderr!.on('data', (chunk) => { errors += chunk; });
  const lines = createInterface({ input: child.stdout! });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`test server startup timed out: ${errors}`)), 12_000);
    lines.on('line', (line) => { if (line.startsWith('claude-web listening')) { clearTimeout(timer); resolve(); } });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`test server exited ${code}: ${errors}`)); });
  });
  const done = async () => {
    if (child.exitCode === null) { const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit; }
    lines.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try { await ready; } catch (err) { await done(); throw err; }
  const call = (method: string, url: string, body?: object): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'control.sock'), path: url, method, headers: body ? { 'content-type': 'application/json' } : {} }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const readLines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const messages = () => readLines(protocol);
  const telegramCalls = () => readLines(telegram);
  // File events are the synchronization point; timeout is only a failure guard.
  const waitMethod = (method: string) => new Promise<void>((resolve, reject) => {
    const watch = fs.watch(protocol, check);
    const timer = setTimeout(() => { watch.close(); reject(new Error(`missing protocol method ${method}`)); }, 8_000);
    function check() { if (messages().some((m) => m.method === method)) { watch.close(); clearTimeout(timer); resolve(); } }
    check();
  });
  const saved = await call('POST', '/api/schedules', { name: 'Codex задача', cwd: dir, prompt: 'Тест Codex', engine: 'codex', repeat: 'daily', time: '12:00', tz: 'UTC' });
  assert.equal(saved.status, 200);
  const waitTelegram = (predicate: (call: any) => boolean) => new Promise<any>((resolve, reject) => {
    const watch = fs.watch(telegram, check);
    const timer = setTimeout(() => { watch.close(); reject(new Error('missing Telegram message')); }, 8_000);
    function check() { const found = telegramCalls().find(predicate); if (found) { watch.close(); clearTimeout(timer); resolve(found); } }
    check();
  });
  let updateId = 0;
  const updates: any[] = [];
  const update = (fields: object) => { updates.push({ update_id: ++updateId, ...fields }); fs.writeFileSync(inbox + '.next', JSON.stringify(updates)); fs.renameSync(inbox + '.next', inbox); };
  const callback = (data: string) => update({ callback_query: { id: `cq${updateId}`, data, from: { id: 2 }, message: { message_id: 100, chat: { id: 2 } } } });
  const command = (message: string) => new Promise<string>((resolve, reject) => {
    const onExit = () => { child.off('message', onMessage); reject(new Error('test server exited before acknowledging restart tick')); };
    const onMessage = (reply: unknown) => { child.off('exit', onExit); resolve(String(reply)); };
    child.once('exit', onExit);
    child.once('message', onMessage);
    child.send(message);
  });
  return { dir, call, messages, waitMethod, waitTelegram, update, callback, command, id: saved.body.task.id, done };
}

test('scheduled Codex run uses app-server factory and thread id, saves engine and sets Codex title', { timeout: 20_000 }, async () => {
  const r = await rig(true);
  try {
    const response = await r.call('POST', `/api/schedules/${r.id}/run`, {});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.id, THREAD);
    await r.waitMethod('turn/start');
    await r.waitMethod('thread/name/set');
    const start = r.messages().find((m) => m.method === 'thread/start');
    assert.equal(start.params.cwd, r.dir);
    const turn = r.messages().find((m) => m.method === 'turn/start');
    assert.equal(turn.params.threadId, THREAD);
    assert.deepEqual(turn.params.input, [{ type: 'text', text: 'Тест Codex', text_elements: [] }]);
    const persisted = JSON.parse(fs.readFileSync(path.join(r.dir, 'state.json'), 'utf8'));
    assert.equal(persisted.engines[THREAD], 'codex');
    assert.equal(persisted.sessionSettings[THREAD].engine, 'codex');
    assert.equal(response.body.task.lastRun.chatId, THREAD);
  } finally { await r.done(); }
});

test('scheduled Codex run without login never starts a thread and persists lastRun.error', { timeout: 20_000 }, async () => {
  const r = await rig(false);
  try {
    const response = await r.call('POST', `/api/schedules/${r.id}/run`, {});
    assert.equal(response.status, 409);
    assert.match(response.body.error, /Нужен вход в Codex/);
    const tasks = await r.call('GET', '/api/schedules');
    assert.match(tasks.body.tasks[0].lastRun.error, /Нужен вход в Codex/);
    assert.equal(r.messages().some((m) => m.method === 'thread/start'), false);
  } finally { await r.done(); }
});


test('Telegram creates a Codex chat using Codex defaults and forwards final runner answer', { timeout: 20_000 }, async () => {
  const r = await rig(true, true);
  try {
    r.update({ message: { message_id: 1, from: { id: 2 }, chat: { id: 2 }, is_topic_message: true, message_thread_id: 8, text: 'Новый Codex чат' } });
    const folder = await r.waitTelegram((x) => x.method === 'sendMessage' && x.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('nc:'));
    r.callback(folder.body.reply_markup.inline_keyboard[0][0].callback_data);
    const engines = await r.waitTelegram((x) => x.body.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === 'Codex'));
    r.callback(engines.body.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Codex').callback_data);
    const final = await r.waitTelegram((x) => x.method === 'sendMessage' && x.body.text === 'Готово');
    assert.equal(final.body.message_thread_id, 8);
    const start = r.messages().find((x) => x.method === 'thread/start');
    assert.equal(start.params.model, undefined, 'must not pass the last Claude model to Codex');
    assert.equal(start.params.approvalPolicy, 'untrusted', 'unsupported Claude auto mode falls back to default');
    const turn = r.messages().find((x) => x.method === 'turn/start');
    assert.equal(turn.params.effort, undefined, 'must not pass the last Claude effort to Codex');
  } finally { await r.done(); }
});


test('Telegram resumes a Gemini chat and sends its answer and title to the original topic', { timeout: 20_000 }, async () => {
  const r = await rig(false, 'gemini');
  try {
    r.update({ message: { message_id: 1, from: { id: 2 }, chat: { id: 2 }, is_topic_message: true, message_thread_id: 7, text: 'Продолжим' } });
    const final = await r.waitTelegram(x => x.method === 'sendMessage');
    assert.equal(final.body.message_thread_id, 7);
    assert.equal(final.body.text, 'Gemini — Продолжим');
    const title = await r.waitTelegram(x => x.method === 'editForumTopic');
    assert.equal(title.body.message_thread_id, 7);
    assert.equal(title.body.name, 'История Gemini');
  } finally { await r.done(); }
});

test('graceful restart waits for scheduled Codex preparation before a runner exists', { timeout: 20_000 }, async () => {
  const r = await rig(true, false, true);
  const pending = r.call('POST', `/api/schedules/${r.id}/run`, {}).catch(() => undefined);
  try {
    await r.waitMethod('account/read');
    assert.equal(await r.command('armRestart'), 'armed');
    assert.equal(await r.command('tickRestart'), 'ticked');
    const tasks = await r.call('GET', '/api/schedules');
    assert.equal(tasks.status, 200);
    assert.equal(tasks.body.tasks[0].lastRun, undefined);
  } finally { await r.done(); await pending; }
});

test('Telegram group discussion reaches a fresh restricted Codex chat, then Linear, then the original group', { timeout: 20_000 }, async () => {
  const r = await rig(true, 'group');
  try {
    const chat = { type: 'supergroup', id: -101 };
    const date = Math.floor(Date.now() / 1000);
    r.update({ message: { message_id: 1, chat, date, from: { id: 3 }, text: 'Договорились об экспорте CSV' } });
    r.update({ message: { message_id: 2, chat, date, from: { id: 2 }, text: '/task@test_bot' } });
    const final = await r.waitTelegram(x => x.method === 'sendMessage');
    assert.equal(final.body.chat_id, -101);
    assert.equal(final.body.reply_parameters.message_id, 2);
    assert.match(final.body.text, /https:\/\/linear.app\/team\/issue\/DEV-1/);
    const linear = await r.waitTelegram(x => x.method === 'Linear');
    const { id, ...input } = linear.body.variables.input;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(input, { teamId: 'target', title: 'Экспорт', description: 'В CSV' });
    const turn = r.messages().find(x => x.method === 'turn/start');
    assert.match(turn.params.input[0].text, /Договорились об экспорте CSV/);
    assert.doesNotMatch(JSON.stringify(r.messages()), /test-key/);
    assert.equal(turn.params.sandboxPolicy.type, 'readOnly');
  } finally { await r.done(); }
});
