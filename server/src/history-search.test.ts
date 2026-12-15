import assert from 'node:assert/strict';
import { appendFile, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { searchLocal } from './history-worker.ts';
import type { HistoryIndex } from './transcripts.ts';
import { TeamProject } from './team/project.ts';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { HistorySearchCursors, legacyEntry, searchHistory, type HistorySource } from './history-search.ts';

const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row) + '\n').join('');

test('searches past human and assistant messages and returns navigable ids across both engines', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cw-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const claude: HistorySource = { sessionId: 'claude', file: path.join(dir, 'claude.jsonl'), engine: 'claude' };
  const codex: HistorySource = { sessionId: 'codex', file: path.join(dir, 'codex.jsonl'), engine: 'codex' };
  await writeFile(claude.file, jsonl(
    { type: 'user', uuid: 'earlier', message: { content: 'Проверим узор' } },
    { type: 'assistant', uuid: 'visible', message: { content: [{ type: 'text', text: 'Основа\n узор готов' }] } },
    { type: 'assistant', uuid: 'side', isSidechain: true, message: { content: [{ type: 'text', text: 'Основа узор скрыт' }] } },
    { type: 'user', uuid: 'tool', message: { content: [{ type: 'tool_result', content: 'Основа узор скрыт' }] } },
    // A long unrelated record may span read chunks.
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x'.repeat(300_000) }] } },
  ) + JSON.stringify({ type: 'user', uuid: 'partial', message: { content: 'Основа узор незаписан' } }));
  await writeFile(codex.file, jsonl(
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Старая запись' }] } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'raw', client_id: 'client', content: [{ type: 'text', text: 'Основа узор найден' }] } } },
    { type: 'response_item', payload: {
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Основа узор окружения' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['environments.environment_context'] },
    } },
  ));
  const signal = new AbortController().signal;
  const { matches, truncated } = await searchHistory([claude, codex], ' ОСНОВА  узор ', signal);
  assert.deepEqual(matches.map((m) => [m.sessionId, m.messageId, m.snippet]), [
    ['claude', 'visible', 'Основа узор готов'],
    ['codex', 'client', 'Основа узор найден'],
  ]);
  assert.equal(truncated, false);
  assert.equal((await searchHistory([codex], 'старая запись', signal)).matches[0]?.snippet, 'Старая запись');
});

test('search handles a match across chunk boundaries and cancels before opening more files', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cw-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source: HistorySource = { sessionId: 'session', file: path.join(dir, 'session.jsonl'), engine: 'codex' };
  await writeFile(source.file, jsonl(
    { type: 'event_msg', payload: {
      type: 'item_completed', item: { type: 'AgentMessage', id: 'reply', content: [{ type: 'Text', text: 'x'.repeat(300_000) + 'ключевой запрос' }] },
    } },
  ));
  const signal = new AbortController();
  const result = await searchHistory([source], 'ключевой запрос', signal.signal);
  assert.equal(result.matches[0]?.messageId, 'reply');
  assert.match(result.matches[0]?.snippet ?? '', /^…x{50}ключевой запрос$/);
  signal.abort();
  assert.deepEqual(await searchHistory([source], 'запрос', signal.signal), { matches: [], truncated: true, next: { index: 0, end: undefined } });
});

test('worker finds the earliest message beyond the old 128 MiB scan limit on the first page', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cw-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source: HistorySource = { sessionId: 'large', file: path.join(dir, 'large.jsonl'), engine: 'claude' };
  const firstRow = jsonl({ type: 'user', uuid: 'first', message: { content: 'early message needle' } });
  const handle = await open(source.file, 'w');
  try {
    await handle.write(firstRow);
    // Sparse filler records span more than one byte-budget page.
    const newline = Buffer.from('\n');
    for (let i = 1; i <= 129; i++) await handle.write(newline, 0, 1, i * 1024 * 1024);
  } finally {
    await handle.close();
  }

  const signal = new AbortController().signal;
  const first = await searchLocal([source], 'needle', signal, { index: 0 }, false);
  assert.equal(first?.matches[0]?.messageId, 'first');
  assert.equal(first?.truncated, false);
  assert.equal(first?.next, undefined);
});

test('a search cursor belongs to the original query and web session', () => {
  const cursors = new HistorySearchCursors();
  const token = cursors.add('owner', 'needle', { sources: [], position: { index: 1, end: 100 }, incomplete: false });
  assert.equal(cursors.get(token, 'owner', 'needle')?.page?.position.end, 100);
  assert.equal(cursors.get(token, 'other', 'needle'), undefined);
  assert.equal(cursors.get(token, 'owner', 'other query'), undefined);
});

test('pages within a chat, includes partial words and invalidates rewritten and appended history', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cw-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.jsonl');
  const source: HistorySource = { sessionId: 'session', file, engine: 'gemini' };
  const signal = new AbortController().signal;
  const row = (uuid: string, content: string) => jsonl({ type: 'user', uuid, message: { content } });
  await writeFile(file, Array.from({ length: 105 }, (_, i) => row(String(i), 'Тестовый пример')).join(''));
  const first = searchHistory([source], 'ЕсТ', signal);
  assert.equal(first.matches.length, 100);
  assert.equal(first.matches[0].messageId, '104');
  assert.ok(first.next);
  await appendFile(file, row('new', 'Тестовый тест. C++'));
  const rest = searchHistory([source], 'ЕсТ', signal, first.next);
  assert.deepEqual(rest.matches.map(m => m.messageId), ['4', '3', '2', '1', '0']);
  const exact = searchHistory([source], 'тест', signal, undefined, true);
  assert.deepEqual(exact.matches.map(m => [m.messageId, m.highlight]), [['new', 9]]);
  assert.equal(searchHistory([source], 'C++', signal, undefined, true).matches.length, 1);
  await writeFile(file, row('other', 'Дополнение'));
  assert.equal(searchHistory([source], 'тест', signal).matches.length, 0);
});

test('team search pages public snapshots with line numbers, including archive and subsequent edits', t => {
  const project = new TeamProject(':memory:');
  t.after(() => project.close());
  const id = randomUUID();
  const sync = (texts: string[]) => project.run(1, 1, { action: 'sync', title: 'Team', id,
    messages: texts.map(text => ({ role: 'user', text })) });
  const search = (whole = false, cursor?: string) => project.run(2, 1, { action: 'search', q: 'КЛЮЧ', whole, cursor });
  sync(['Ключ!', ...Array(63).fill('Ключевой ответ')]);
  project.run(1, 1, { action: 'archive', id });
  const page = search();
  assert.equal(page.matches?.length, 60);
  assert.equal(page.matches?.[0].messageId, '63');
  assert.deepEqual(search(false, page.nextCursor).matches?.map(m => m.messageId), ['3', '2', '1', '0']);
  assert.deepEqual(search(true).matches?.map(m => m.messageId), ['0']);
  sync(['Обновлено']);
  assert.deepEqual(search().matches, []);
  sync(['Ключ']);
  assert.equal(search().matches?.length, 1);
  project.run(1, 1, { action: 'delete', id });
  assert.deepEqual(search().matches, []);
});

test('Codex prefers completed IDs, preserves identical replies and locates legacy messages', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cw-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl');
  const source: HistorySource = { sessionId: 'session', file, engine: 'codex' };
  const raw = { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'same answer' }] } };
  const completed = (id: string) => ({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id, text: 'same answer' } } });
  await writeFile(file, jsonl(raw, completed('a'), raw, completed('b'),
    { type: 'event_msg', payload: { type: 'user_message', message: 'same answer' } }));
  const { matches } = searchHistory([source], 'same', new AbortController().signal);
  assert.deepEqual(matches.slice(1).map(m => m.messageId), ['b', 'a']);
  const idx = { total: 1, window: async () => ({ items: [{ kind: 'user', text: 'same answer', uuid: 'from-api' }] }) } as unknown as HistoryIndex;
  assert.equal((await legacyEntry(idx, matches[0].messageId!))?.uuid, 'from-api');
});
