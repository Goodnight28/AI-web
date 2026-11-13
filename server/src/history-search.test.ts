import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HistorySearchCursors, searchHistory, type HistorySource } from './history-search.ts';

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

test('search cursor resumes inside a single large transcript and finds its earliest message', async (t) => {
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
  const first = await searchHistory([source], 'needle', signal);
  assert.deepEqual(first.matches, []);
  assert.equal(first.truncated, true);
  assert.equal(first.next?.index, 0);
  assert.ok(first.next?.end && first.next.end <= 2 * 1024 * 1024 + 1);
  const second = await searchHistory([source], 'needle', signal, first.next);
  assert.equal(second.matches[0]?.messageId, 'first');
  assert.equal(second.truncated, false);
  assert.equal(second.next, undefined);
});

test('a search cursor belongs to the original query and web session', () => {
  const cursors = new HistorySearchCursors();
  const token = cursors.add('owner', 'needle', { sources: [], position: { index: 1, end: 100 }, incomplete: false });
  assert.equal(cursors.get(token, 'owner', 'needle')?.page?.position.end, 100);
  assert.equal(cursors.get(token, 'other', 'needle'), undefined);
  assert.equal(cursors.get(token, 'owner', 'other query'), undefined);
});
