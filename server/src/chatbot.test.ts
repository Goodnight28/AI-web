import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { ChatBotDeps } from './chatbot.ts';
import { Telegram } from './telegram.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-chatbot-'));
process.env.CLAUDE_WEB_CONFIG_DIR = dir;
process.env.CLAUDE_WEB_DATA_DIR = dir;
const { ChatBot } = await import('./chatbot.ts');
const { state } = await import('./state.ts');
const { DEFAULT_CONFIG } = await import('./config.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => { state.data.chatBot = { bot: '1', topics: { codex: 7 }, unlockedAt: Date.now(), offset: 0 }; });

function setup(t: any, configured = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: { method: string; body: any }[] = [];
  const creations: any[] = [];
  const decisions: any[] = [];
  let messageId = 100;
  t.mock.method(globalThis, 'fetch', async (url: string, options: any) => {
    const method = String(url).split('/').at(-1)!;
    const body = JSON.parse(options.body);
    calls.push({ method, body });
    return Response.json({ ok: true, result: method === 'createForumTopic' ? { message_thread_id: 7 } : { message_id: ++messageId } });
  });
  const runner = { engine: 'codex', state: { error: 'Причина из состояния' }, respond: async (...args: any[]) => { decisions.push(args); return true; } };
  const deps: ChatBotDeps = {
    getConfig: () => ({ ...DEFAULT_CONFIG, chatBot: { botToken: '1:fake', chatId: '2' } }),
    auth: { revokedBefore: () => 0, getLock: () => false } as any,
    alert: () => {}, runners: () => ({ get: () => runner, all: () => [] }) as any,
    chat: () => ({ title: 'Codex', cwd: dir }), folders: () => [{ cwd: dir, label: 'Тестовая папка' }],
    send: async () => 'ok', create: async (...args: any[]) => { creations.push(args); return 'created'; },
    rename: async () => {}, webUrl: () => undefined,
    codexConfigured: () => configured,
  };
  const bot = new ChatBot(deps);
  const handle = (data: any) => (bot as any).session.handle(data);
  const callback = (data: string) => handle({ callback_query: { id: 'cq', data, from: { id: 2 }, message: { message_id: 100, chat: { id: 2 } } } });
  const drain = () => (bot as any).session.queue;
  return { bot, deps, calls, creations, decisions, handle, callback, drain };
}

async function begin(s: ReturnType<typeof setup>) {
  await s.handle({ message: { message_id: 1, from: { id: 2 }, chat: { id: 2 }, is_topic_message: true, message_thread_id: 8, text: 'Новый запрос' } });
  const folder = s.calls.find((x) => x.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('nc:'))!;
  await s.callback(folder.body.reply_markup.inline_keyboard[0][0].callback_data);
}

test('new Telegram topic offers Claude/Codex only when configured and passes chosen engine to creation', async (t) => {
  const s = setup(t);
  await begin(s);
  const choice = s.calls.find((x) => x.body.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === 'Codex'));
  assert.ok(choice, 'engine choice should appear after choosing folder');
  assert.equal(s.creations.length, 0);
  const button = choice.body.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Codex');
  await s.callback(button.callback_data);
  assert.equal(s.creations[0]?.[3], 'codex');
  assert.equal(state.data.chatBot.topics.created, 8);
});

test('without configured Codex folder selection creates Claude immediately', async (t) => {
  const s = setup(t, false);
  await begin(s);
  assert.equal(s.creations[0]?.[3], 'claude');
  assert.ok(!s.calls.some((x) => x.body.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === 'Codex')));
});

test('Codex creation failure stays understandable and engine selection can be retried', async (t) => {
  const s = setup(t);
  s.deps.create = async () => { throw new Error('Нужен вход в Codex'); };
  await begin(s);
  const choice = s.calls.find((x) => x.body.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === 'Codex'));
  assert.ok(choice);
  const button = choice.body.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Codex');
  await s.callback(button.callback_data);
  assert.ok(s.calls.some((x) => x.method === 'answerCallbackQuery' && /Нужен вход в Codex/.test(x.body.text)));
  s.deps.create = async () => 'retry';
  await s.callback(button.callback_data);
  assert.equal(state.data.chatBot.topics.retry, 8);
});

test('Codex turn_end forwards final text and errors fall back to result errors then runner state', async (t) => {
  const s = setup(t);
  for (const [result, text] of [[{ isError: false }, 'Готово из Codex'], [{ isError: true, errors: ['Ошибка Codex'] }, ''], [{ isError: true, errors: [] }, '']] as const) {
    s.bot.onEvent('codex', { type: 'turn_end', result, text });
  }
  await s.drain();
  const text = s.calls.filter((x) => x.method === 'sendMessage').map((x) => x.body.text).join('\n');
  assert.match(text, /Готово из Codex/);
  assert.match(text, /Ошибка Codex/);
  assert.match(text, /Причина из состояния/);
});

test('Codex command, file changes, questions and permissions use tool cards and deliver decisions', async (t) => {
  const s = setup(t);
  const requests = [
    { id: 'command', toolName: 'Bash', input: { command: 'echo hello' } },
    { id: 'edit', toolName: 'Edit', input: { files: [{ path: '/project/old.ts', move_path: '/project/new.ts' }], new_string: 'patch' } },
    { id: 'question', toolName: 'AskUserQuestion', input: { questions: [{ question: 'Как?', options: [{ label: 'Так' }] }] } },
    { id: 'permissions', toolName: 'Permissions', input: { permissions: { network: { enabled: true } } } },
  ];
  s.bot.onEvent('codex', { type: 'runner', state: { status: 'requires_action', pending: requests } });
  await s.drain();
  const cards = s.calls.filter((x) => x.method === 'sendMessage');
  const text = cards.map((x) => x.body.text).join('\n');
  for (const expected of ['echo hello', '/project/old.ts', '/project/new.ts', 'Как?', 'network']) assert.ok(text.includes(expected), expected);
  for (const card of cards) await s.callback(card.body.reply_markup.inline_keyboard[0][0].callback_data);
  assert.deepEqual(s.decisions, [
    ['command', { decision: 'allow' }], ['edit', { decision: 'allow' }],
    ['question', { decision: 'allow', answers: { 'Как?': 'Так' } }], ['permissions', { decision: 'allow' }],
  ]);
});

test('a chat bot replacement drops queued messages, pending actions, topics, offset and write access', async (t) => {
  const s = setup(t);
  const original = s.deps.getConfig();
  state.data.chatBot.offset = 42;
  await begin(s);
  const choice = s.calls.find((x) => x.body.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === 'Codex'));
  const callback = choice!.body.reply_markup.inline_keyboard[0][1].callback_data;
  s.bot.onEvent('codex', { type: 'turn_end', result: { isError: false }, text: 'Из старой очереди' });
  const queued = s.drain();

  s.deps.getConfig = () => ({ ...original, chatBot: { ...original.chatBot, chatId: '3' } });
  s.bot.syncConfig();
  await queued;
  const fresh = state.data.chatBot;
  assert.deepEqual(fresh.topics, {});
  assert.equal(fresh.unlockedAt, 0);
  assert.equal(fresh.offset, 0);
  assert.ok(!s.calls.some((x) => x.body.text === 'Из старой очереди'));
  fresh.unlockedAt = Date.now();
  await s.handle({ callback_query: { id: 'old', data: callback, from: { id: 3 }, message: { chat: { id: 3 } } } });
  assert.deepEqual(s.creations, []);

  fresh.offset = 21;
  fresh.topics = { codex: 15 };
  new ChatBot(s.deps); // restarting on the same pair restores its state
  assert.equal(state.data.chatBot, fresh);
  s.deps.getConfig = () => ({ ...original, chatBot: { ...original.chatBot, chatId: '4' } });
  new ChatBot(s.deps); // a CLI re-pair while the server is off also starts locked
  assert.equal(state.data.chatBot.unlockedAt, 0);
  assert.equal(state.data.chatBot.offset, 0);
  assert.deepEqual(state.data.chatBot.topics, {});
});

test('the replacement security bot starts polling immediately and ignores late updates from the old token', async (t) => {
  let cfg = { ...DEFAULT_CONFIG, telegram: { botToken: '1:old', chatId: '2' } };
  let finishOld!: (res: Response) => void;
  const old = new Promise<Response>((resolve) => { finishOld = resolve; });
  const polled: { url: string; offset: number; signal: AbortSignal }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, options: RequestInit) => {
    polled.push({ url, offset: JSON.parse(String(options.body)).offset, signal: options.signal! });
    return url.includes('1:old') ? old : new Promise(() => {});
  });
  const actions: string[] = [];
  const security = new Telegram(() => cfg, async (action) => { actions.push(action); return 'OK'; });
  security.start();
  cfg = { ...cfg, telegram: { botToken: '3:new', chatId: '2' } };
  security.syncConfig();
  assert.ok(polled[0].signal.aborted);
  assert.match(polled[1].url, /3:new\/getUpdates$/);
  assert.equal(polled[1].offset, 0);
  finishOld(Response.json({ ok: true, result: [{ update_id: 987, message: { chat: { id: 2 }, text: '/lock' } }] }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(actions, []);
  cfg = { ...cfg, telegram: { botToken: '', chatId: '' } };
  security.syncConfig();
  assert.ok(polled[1].signal.aborted);
  assert.equal(security.enabled, false);
});

test('personal chat bot ignores group messages and never advertises Linear in private help', async t => {
  const s = setup(t);
  s.deps.alert = () => assert.fail('group messages must not trigger a private security alert');
  for (const type of ['group', 'supergroup']) {
    for (const text of ['/groupid@MyBot', '/task export', '@MyBot заведи задачу', 'обсуждение']) {
      await s.handle({ message: { from: { id: 2 }, chat: { type, id: -10 }, text } });
    }
  }
  assert.equal(s.calls.length, 0);
  assert.deepEqual(s.creations, []);
  await s.handle({ message: { from: { id: 2 }, chat: { type: 'private', id: 2 }, text: '/help' } });
  assert.match(s.calls[0].body.text, /status/);
  assert.doesNotMatch(s.calls[0].body.text, /groupid|Linear|\/task/);
});
