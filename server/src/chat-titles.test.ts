import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeTitles, GeminiTitles, parseGeneratedTitle } from './chat-titles.ts';
import type { SessionSummary } from './transcripts.ts';

function fakeSummary(id: string, titleSource: SessionSummary['titleSource'], title: string, firstPrompt = title): SessionSummary {
  return {
    id,
    cwd: '/tmp/project',
    projectDir: '/tmp/project',
    title,
    titleSource,
    firstPrompt,
    createdAt: 1,
    updatedAt: 1,
    prompts: 1,
    cost: 0,
    tokens: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    size: 10,
  };
}

test('parseGeneratedTitle accepts raw and fenced JSON and rejects invalid titles', () => {
  assert.equal(parseGeneratedTitle('{"title":"Индикаторы статуса чатов"}'), 'Индикаторы статуса чатов');
  assert.equal(parseGeneratedTitle('```json\n{"title": "  Fix   sidebar   icons  "}\n```'), 'Fix sidebar icons');
  assert.equal(parseGeneratedTitle('Here is JSON: {"title":"Настройка CI пайплайна"}'), 'Настройка CI пайплайна');
  for (const bad of [null, undefined, '', 'plain text', '{"title":""}', '{"title":"a\\nb"}', JSON.stringify({ title: 'x'.repeat(91) })]) {
    assert.equal(parseGeneratedTitle(bad), null);
  }
});

test('ClaudeTitles writes ai-title JSONL entry, retries transient failures, and never overwrites custom titles', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-titles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'chat-1.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Сделай фичу' } })}\n`);

  let current = fakeSummary('chat-1', 'prompt', 'Сделай фичу');
  let calls = 0;
  const named: Array<[string, string]> = [];
  const catalog = {
    get: (id: string) => (id === 'chat-1' ? current : undefined),
    locate: async (id: string) => (id === 'chat-1' ? file : undefined),
    refresh: async () => {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const custom = [...lines].reverse().find((e) => e.type === 'custom-title');
      const ai = [...lines].reverse().find((e) => e.type === 'ai-title');
      if (custom) current = fakeSummary('chat-1', 'custom', custom.customTitle, current.firstPrompt);
      else if (ai) current = fakeSummary('chat-1', 'ai', ai.aiTitle, current.firstPrompt);
      return true;
    },
  };

  const titles = new ClaudeTitles({
    catalog,
    retryDelaysMs: [0, 5],
    generate: async () => {
      calls++;
      if (calls === 1) return 'not json';
      return '{"title":"Автогенерация заголовков чатов"}';
    },
    onNamed: (id, title) => named.push([id, title]),
  });
  t.after(() => titles.stop());

  await titles.maybeName('chat-1', 'Сделай фичу');
  assert.equal(calls, 2);
  assert.equal(current.title, 'Автогенерация заголовков чатов');
  assert.equal(current.titleSource, 'ai');
  assert.deepEqual(named, [['chat-1', 'Автогенерация заголовков чатов']]);

  // Manual rename during generation wins and does not get overwritten.
  const file2 = path.join(dir, 'chat-2.jsonl');
  fs.writeFileSync(file2, `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Тест' } })}\n`);
  let current2 = fakeSummary('chat-2', 'prompt', 'Тест');
  const named2: Array<[string, string]> = [];
  const titles2 = new ClaudeTitles({
    catalog: {
      get: (id) => (id === 'chat-2' ? current2 : undefined),
      locate: async (id) => (id === 'chat-2' ? file2 : undefined),
      refresh: async () => true,
    },
    retryDelaysMs: [0],
    generate: async () => {
      current2 = fakeSummary('chat-2', 'custom', 'Имя от пользователя', 'Тест');
      return '{"title":"Сгенерированное имя"}';
    },
    onNamed: (id, title) => named2.push([id, title]),
  });
  t.after(() => titles2.stop());

  await titles2.maybeName('chat-2', 'Тест');
  assert.equal(current2.title, 'Имя от пользователя');
  assert.deepEqual(named2, []);
  assert.doesNotMatch(fs.readFileSync(file2, 'utf8'), /ai-title/);
});

test('GeminiTitles renames unnamed chats and skips chats already named natively or manually', async (t) => {
  const chats = new Map<string, { title?: string; titleSource?: 'ai' | 'custom'; firstPrompt?: string }>([
    ['g1', { firstPrompt: 'Помоги настроить кэширование Redis' }],
    ['g2', { title: 'Уже назван агентом', titleSource: 'ai', firstPrompt: 'Другой запрос' }],
  ]);
  const named: Array<[string, string]> = [];
  let calls = 0;

  const titles = new GeminiTitles({
    find: (id) => chats.get(id),
    renameIfUnnamed: (id, title, source = 'ai') => {
      const c = chats.get(id);
      if (!c || c.title) return false;
      c.title = title;
      c.titleSource = source;
      return true;
    },
    retryDelaysMs: [0],
    generate: async () => {
      calls++;
      return '{"title":"Настройка кэширования Redis"}';
    },
    onNamed: (id, title) => named.push([id, title]),
  });
  t.after(() => titles.stop());

  await titles.maybeName('g1', 'Помоги настроить кэширование Redis');
  await titles.maybeName('g2', 'Другой запрос');

  assert.equal(calls, 1);
  assert.equal(chats.get('g1')?.title, 'Настройка кэширования Redis');
  assert.equal(chats.get('g1')?.titleSource, 'ai');
  assert.equal(chats.get('g2')?.title, 'Уже назван агентом');
  assert.deepEqual(named, [['g1', 'Настройка кэширования Redis']]);
});
