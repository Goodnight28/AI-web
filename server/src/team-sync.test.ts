import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IndexCache } from './transcripts.ts';
import { TeamSync } from './team/sync.ts';
import { TeamProject } from './team/project.ts';
import { forkPrompt, sharedText } from './team/project-types.ts';

test('local session links retry across restart, never share private chats and cannot restore a deleted chat', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sync-'));
  const project = new TeamProject(join(root, 'project.sqlite'));
  const file = join(root, 'links.json');
  let online = false;
  let value = 'Hello';
  let reads = 0;
  const start = () => new TeamSync(file, async id => {
    reads++;
    assert.equal(id, 'local');
    return { start: 0, items: [{ kind: 'user', uuid: 'x', seq: 0, text: value }] };
  }, async body => {
    if (!online) throw Error();
    assert.doesNotMatch(JSON.stringify(body), /private-folder/);
    return project.run(1, 2, body);
  });
  let sync = start();
  t.after(() => { sync.close(); project.close(); rmSync(root, { recursive: true, force: true }); });
  const key = sync.key;
  sync.changed('private');
  await sync.flush();
  assert.equal(reads, 0);
  const repo = String(project.run(1, 2, { action: 'addRepo', name: 'UI' }).repo!.id);
  assert.equal(project.repoName(repo), 'UI');
  assert.equal(project.repoName(randomUUID()), undefined);
  sync.bind(repo, '/private-folder');
  sync.rememberRepos([{ id: repo, name: 'UI' }]);
  sync.track('local', 'Chat', repo);
  await sync.flush();
  assert.equal(sync.delayed, 1);
  sync.close();
  online = true;
  sync = start();
  assert.equal(sync.key, key);
  assert.equal(sync.folder(repo), '/private-folder');
  assert.equal(sync.repoName(repo), 'UI');
  assert.equal(sync.repo('local'), repo);
  await sync.flush();
  const list = () => project.run(2, 2, { action: 'list' }).chats!;
  assert.equal(list().length, 1);
  const id = String(list()[0].id);
  assert.equal(sync.local(id), 'local');
  value = 'New text';
  sync.changed('local');
  await sync.flush();
  assert.equal(project.run(2, 2, { action: 'read', id }).chat!.messages[0].text, value);
  project.run(2, 2, { action: 'delete', id });
  value = 'No resurrection';
  sync.changed('local');
  await sync.flush();
  assert.equal(list().length, 0);
  assert.equal(sync.has('local'), false);
});

test('team continuations include history only once, without tools, intermediate output or reasoning', () => {
  const source = [{ role: 'user' as const, text: 'Question' }, { role: 'assistant' as const, text: 'Answer' }];
  const output = sharedText([
    { kind: 'user', text: forkPrompt(source, 'More') },
    { kind: 'assistant', provisional: true, blocks: [{ type: 'text', text: 'draft' }] },
    { kind: 'assistant', blocks: [{ type: 'thinking', text: 'private' }, { type: 'text', text: 'Done' }] },
  ]);
  assert.deepEqual(output, [...source, { role: 'user', text: 'More' }, { role: 'assistant', text: 'Done' }]);
});

test('legacy team chats remain unassigned and a chat cannot switch repositories during sync', t => {
  const root = mkdtempSync(join(tmpdir(), 'repos-'));
  const file = join(root, 'project.sqlite');
  const old = new DatabaseSync(file);
  const previous = randomUUID();
  old.exec('CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT, author INTEGER, updated INTEGER, count INTEGER, messages TEXT)');
  old.prepare('INSERT INTO chats VALUES (?, ?, 1, 1, 1, ?)').run(previous, 'Legacy', '[]');
  old.close();
  const project = new TeamProject(file);
  t.after(() => { project.close(); rmSync(root, { recursive: true, force: true }); });
  const register = (name: string) => project.run(1, 1, { action: 'addRepo', name }).repo!.id;
  assert.throws(() => register('/private/path'));
  const repo = register('API');
  assert.equal(register('api'), repo);
  const second = register('Web');
  assert.equal(project.run(1, 1, { action: 'list' }).repos!.length, 2);
  const sync = (id: string, value: unknown) => project.run(1, 1, { action: 'sync', id, repo: value,
    title: 'Topic', messages: [{ role: 'user', text: 'Question' }] });
  const read = (id: string) => project.run(1, 1, { action: 'read', id }).chat!.repo;
  sync(previous, repo);
  assert.equal(read(previous), null);
  const id = randomUUID();
  assert.throws(() => sync(id, randomUUID()));
  sync(id, repo);
  sync(id, second);
  assert.equal(read(id), repo);
});

test('team chats persist engine across sync, backfill legacy chats without bumping updated, and reject invalid engines', async t => {
  const root = mkdtempSync(join(tmpdir(), 'engines-'));
  const file = join(root, 'project.sqlite');
  const old = new DatabaseSync(file);
  const legacyId = randomUUID();
  old.exec('CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT, author INTEGER, updated INTEGER, count INTEGER, messages TEXT, repo TEXT)');
  old.prepare('INSERT INTO chats VALUES (?, ?, 1, 12345, 1, ?, NULL)').run(
    legacyId, 'Legacy', JSON.stringify([{ role: 'user', text: 'Hello' }]),
  );
  old.close();

  const project = new TeamProject(file);
  const linksFile = join(root, 'links.json');
  const sync = new TeamSync(
    linksFile,
    async id => ({
      start: 0,
      engine: id === 'legacy-local' ? 'gemini' : 'codex',
      items: [{ kind: 'user', uuid: 'u1', seq: 0, text: id === 'legacy-local' ? 'Hello' : 'Run tests' }],
    }),
    async body => project.run(1, 1, body),
  );
  t.after(() => { sync.close(); project.close(); rmSync(root, { recursive: true, force: true }); });

  const repo = String(project.run(1, 1, { action: 'addRepo', name: 'AI-web' }).repo!.id);

  // Invalid engine is rejected.
  assert.throws(() => project.run(1, 1, {
    action: 'sync', id: randomUUID(), repo, engine: 'unknown', title: 'Bad', messages: [{ role: 'user', text: 'Hi' }],
  }));

  // Backfilling engine on a legacy chat keeps its original `updated` timestamp and prevents switching later.
  project.run(1, 1, {
    action: 'sync', id: legacyId, engine: 'gemini', title: 'Legacy', messages: [{ role: 'user', text: 'Hello' }],
  });
  const legacyChat = project.run(1, 1, { action: 'read', id: legacyId }).chat!;
  assert.equal(legacyChat.engine, 'gemini');
  assert.equal(legacyChat.updated, 12345);
  project.run(1, 1, {
    action: 'sync', id: legacyId, engine: 'claude', title: 'Legacy renamed', messages: [{ role: 'user', text: 'Hello' }],
  });
  assert.equal(project.run(1, 1, { action: 'read', id: legacyId }).chat!.engine, 'gemini');

  // Tracked chats save engine immediately and expose it in list() and read().
  sync.track('codex-local', 'Codex task', repo, 'codex');
  assert.equal(sync.engine('codex-local'), 'codex');
  await sync.flush();

  const listed = project.run(1, 1, { action: 'list' }).chats!;
  const codexSummary = listed.find((c: any) => c.title === 'Codex task') as any;
  assert.equal(codexSummary?.engine, 'codex');
  assert.equal(codexSummary?.repo, repo);
  assert.equal(project.run(1, 1, { action: 'read', id: codexSummary.id }).chat!.engine, 'codex');

  // A tracked chat without explicit engine discovers it from history() and persists it.
  sync.track('legacy-local', 'Gemini task', repo);
  await sync.flush();
  assert.equal(sync.engine('legacy-local'), 'gemini');
  const geminiSummary = project.run(1, 1, { action: 'list' }).chats!.find((c: any) => c.title === 'Gemini task') as any;
  assert.equal(geminiSummary?.engine, 'gemini');

  // AI-generated titles rename unnamed team chats, while explicit/manual titles are preserved.
  assert.equal(sync.renameIfUnnamed('codex-local', 'Автоназвание для Codex'), true);
  await sync.flush();
  assert.equal(project.run(1, 1, { action: 'read', id: codexSummary.id }).chat!.title, 'Автоназвание для Codex');

  sync.changed('codex-local', 'Ручное название', true);
  await sync.flush();
  assert.equal(sync.renameIfUnnamed('codex-local', 'Позднее автоназвание'), false);
  await sync.flush();
  assert.equal(project.run(1, 1, { action: 'read', id: codexSummary.id }).chat!.title, 'Ручное название');
});

test('TeamSync uploads chats read through IndexCache.window() with engine metadata', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sync-index-'));
  const project = new TeamProject(join(root, 'project.sqlite'));
  const transcript = join(root, 'chat.jsonl');
  writeFileSync(transcript, [
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-15T14:00:00.000Z', message: { role: 'user', content: 'Выбор ветки для worktree' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-15T14:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Сделаем выбор базовой ветки.' }] } }),
  ].join('\n') + '\n');

  const indexes = new IndexCache();
  const sync = new TeamSync(
    join(root, 'links.json'),
    async id => {
      assert.equal(id, 'local-gemini');
      const idx = await indexes.get(transcript);
      const win = await idx.window({ tail: 2000 });
      return { items: win.items, start: win.start, engine: 'gemini' };
    },
    async body => project.run(1, 1, body),
  );
  t.after(() => { sync.close(); project.close(); rmSync(root, { recursive: true, force: true }); });

  const repo = String(project.run(1, 1, { action: 'addRepo', name: 'AI-web' }).repo!.id);
  sync.track('local-gemini', 'Git Worktree Branch Selection', repo, 'gemini');
  await sync.flush();

  assert.equal(sync.delayed, 0);
  const chats = project.run(1, 1, { action: 'list' }).chats!;
  assert.equal(chats.length, 1);
  assert.equal(chats[0].title, 'Git Worktree Branch Selection');
  assert.equal(chats[0].repo, repo);
  assert.equal(chats[0].engine, 'gemini');
  assert.equal(chats[0].count, 2);
});
