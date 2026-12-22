import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';

// Bundle the actual web modules for Node; their TS/Vite extension resolution stays the same as in the app.
const web = path.resolve(import.meta.dirname, '../../web');
const requireWeb = createRequire(path.join(web, 'package.json'));
const { build } = await import(pathToFileURL(requireWeb.resolve('rolldown')).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-web-regressions-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const modules = new Map<string, Promise<any>>();
function moduleOf(name: string) {
  if (!modules.has(name)) modules.set(name, (async () => {
    const outfile = path.join(dir, `${name}.mjs`);
    await build({ input: path.join(web, `src/lib/${name}.ts`), platform: 'node', output: { file: outfile, format: 'esm' }, logLevel: 'silent' });
    return import(pathToFileURL(outfile).href);
  })());
  return modules.get(name)!;
}
const partial = (seq: number, blockIndex: number, type: string, text: string) => ({ seq, uuid: `item-${seq}`, kind: 'assistant', msgId: 'turn', blockIndex, provisional: true, blocks: [{ type, text }] });

test('empty reasoning creates no activity row and does not hide the next assistant heading', async () => {
  const { buildRows } = await moduleOf('chatRows');
  const user = { seq: 0, uuid: 'question', kind: 'user', text: 'question' };
  const answer = partial(3, 2, 'text', 'answer');
  for (const text of [undefined, '', ' \n\t ']) {
    const empty = { ...partial(1, 0, 'thinking', ''), blocks: [{ type: 'thinking', text }, { type: 'thinking', text: '' }] };
    const rows = buildRows([user, empty, answer]);
    assert.deepEqual(rows.map((row: any) => row.kind), ['item', 'item']);
    assert.equal(rows[1].item, answer);
    assert.equal(rows[1].prev, user, 'the answer still gets its assistant heading');
    assert.deepEqual(buildRows([empty]), [], 'empty reasoning alone takes no space');
  }
  const thought = partial(2, 1, 'thinking', 'readable thought');
  const tool = { ...partial(4, 3, 'thinking', ''), blocks: [{ type: 'thinking', text: '' }, { type: 'tool_use', id: 'read', name: 'Read' }] };
  const rows = buildRows([user, thought, partial(5, 4, 'thinking', ''), tool, answer]);
  assert.deepEqual(rows.map((row: any) => row.kind), ['item', 'group', 'item']);
  assert.deepEqual(rows[1].items, [thought, tool], 'real reasoning and tools remain grouped');
});

test('a provisional history snapshot cannot hide a growing live block and does not duplicate it', async () => {
  const { historyForStream, persistedBlockIndices } = await moduleOf('chatDisplay');
  const items = [partial(0, 0, 'thinking', 'first thought'), partial(1, 1, 'text', 'first ')];
  const stream = { msgId: 'turn', blocks: [{ i: 0, type: 'thinking', text: 'first thought, more' }, { i: 1, type: 'text', text: 'first final answer' }] };
  assert.deepEqual(historyForStream(items, null).map((i: any) => i.blocks[0].text), ['first thought', 'first '], 'show the snapshot if no live copy exists');
  assert.deepEqual(historyForStream(items, stream), [], 'live copies replace preliminary rows');
  assert.deepEqual([...persistedBlockIndices(items, stream)], [], 'live copies must remain visible');
  const completed = items.map((i, n) => ({ ...i, provisional: undefined, blocks: [{ ...i.blocks[0], text: n ? 'first final answer' : 'first thought, final reasoning' }] }));
  assert.equal(historyForStream(completed, stream).length, 2);
  assert.deepEqual([...persistedBlockIndices(completed, stream)].sort((a, b) => a - b), [0, 1], 'only finalized blocks suppress the matching stream');
  assert.equal(historyForStream(completed, null).filter((i: any) => i.blocks[0].type === 'text').map((i: any) => i.blocks[0].text).join(''), 'first final answer');
  assert.equal(historyForStream(items, { ...stream, msgId: 'other-turn' }).length, 2);
});

test('an independent dispatch error is visible despite previous successful, interrupted, or failed turns and deduplicates the same error', async () => {
  const { visibleRunnerError } = await moduleOf('chatDisplay');
  for (const lastResult of [undefined, { isError: false }, { isError: false, interrupted: true }, { isError: true, errors: ['old error'] }]) {
    const runner = { status: 'running', error: 'steer failed', lastResult, stream: { msgId: 'current', blocks: [] } };
    assert.equal(visibleRunnerError(runner, { msgId: 'old', text: 'old error' }), 'steer failed');
    assert.equal(visibleRunnerError(runner, { msgId: 'old', text: 'steer failed' }), 'steer failed', 'the same error text from an older turn must not hide a new send failure');
    assert.equal(visibleRunnerError(runner, { msgId: 'current', text: 'steer failed' }), undefined);
  }
  assert.equal(visibleRunnerError({ status: 'idle', error: 'send failed', queued: [{ uuid: 'failed-send' }], lastResult: { isError: true, errors: ['send failed'] } }, { msgId: 'old', text: 'send failed' }), 'send failed');
  assert.equal(visibleRunnerError({ status: 'idle', error: 'turn failed', lastResult: { isError: true, errors: ['turn failed'] } }, { msgId: 'finished', text: 'turn failed' }), undefined);
  assert.equal(visibleRunnerError({ status: 'idle', lastResult: { interrupted: true, isError: true } }), undefined, 'stopping is not an error');
  assert.equal(visibleRunnerError({ status: 'error', error: 'process failed' }), undefined, 'fatal errors have their own UI');
});

test('picking a Codex model with an empty effort list clears effort and unsupported fast mode', async () => {
  const { settingsForModel } = await moduleOf('engine');
  const models = [{ value: 'with-effort', supportedEffortLevels: ['none', 'minimal', 'high'], supportsFastMode: true }, { value: 'no-effort', supportedEffortLevels: [], supportsFastMode: false }];
  assert.deepEqual(settingsForModel(models, 'no-effort', { effort: 'high', fast: true }), { model: 'no-effort', effort: undefined, fast: false });
  assert.deepEqual(settingsForModel(models, 'with-effort', { effort: 'minimal', fast: true }), { model: 'with-effort', effort: 'minimal', fast: true });
  assert.deepEqual(settingsForModel(models, 'with-effort', { effort: 'max', fast: false }), { model: 'with-effort', effort: undefined, fast: false });
});

test('local effort validation uses the selected/current/default Codex model, including none and minimal', async () => {
  const { effortLevelsFor } = await moduleOf('engine');
  const models = [{ value: 'default', isDefault: true, supportedEffortLevels: ['none', 'minimal', 'low'] }, { value: 'chosen', supportedEffortLevels: ['medium', 'high'] }, { value: 'empty', supportedEffortLevels: [] }];
  assert.deepEqual(effortLevelsFor('codex', models, undefined, undefined, ['low', 'medium', 'high']), ['none', 'minimal', 'low']);
  assert.deepEqual(effortLevelsFor('codex', models, 'chosen', 'default', ['max']), ['medium', 'high']);
  assert.deepEqual(effortLevelsFor('codex', models, undefined, 'chosen', ['max']), ['medium', 'high']);
  assert.deepEqual(effortLevelsFor('codex', models, 'empty', undefined, ['max']), []);
  assert.deepEqual(effortLevelsFor('claude', models, 'chosen', undefined, ['low', 'medium', 'high', 'max']), ['low', 'medium', 'high', 'max']);
});

test('successful chat creation remembers local engine and cwd for both engines while preserving their own settings', async (t) => {
  (globalThis as any).document = { querySelector: () => null };
  t.after(() => { delete (globalThis as any).document; });
  const store = await moduleOf('store');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [{ value: 'haiku' }], activity: {}, defaults: {}, lastUsed: { engine: 'claude', cwd: '/old', model: 'haiku', effort: 'high' } }));
  await store.loadBootstrap();
  store.rememberNewChat('codex', '/codex-project', { model: 'gpt-test', effort: 'minimal', permissionMode: 'default', fast: false });
  let boot = store.getState().bootstrap;
  assert.equal(boot.lastUsed.engine, 'codex');
  assert.equal(boot.lastUsed.cwd, '/codex-project');
  assert.equal(boot.lastUsed.model, 'haiku', 'Codex settings must not contaminate Claude defaults');
  assert.equal(boot.codexLastUsed.model, 'gpt-test');
  assert.equal(boot.codexLastUsed.effort, 'minimal');
  store.rememberNewChat('claude', '/claude-project', { model: 'sonnet', effort: 'low', permissionMode: 'plan', fast: false });
  boot = store.getState().bootstrap;
  assert.equal(boot.lastUsed.engine, 'claude');
  assert.equal(boot.lastUsed.cwd, '/claude-project');
  assert.equal(boot.lastUsed.model, 'sonnet');
  assert.equal(boot.codexLastUsed.model, 'gpt-test');
});

test('live text and completed blocks keep their start order through finalization', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 0, type: 'text', text: 'earlier live' }, { i: 1, type: 'text', text: 'later complete' }] };
  const later = { ...partial(0, 1, 'text', 'later complete'), provisional: undefined };
  const live = displayItems([later], stream);
  assert.deepEqual(live.map((i: any) => i.blocks[0].text), ['earlier live', 'later complete']);
  assert.equal(live[0].streaming, true);
  const earlier = { ...partial(1, 0, 'text', 'earlier final'), provisional: undefined };
  const final = displayItems([later, earlier], stream);
  assert.deepEqual(final.map((i: any) => i.blocks[0].text), ['earlier final', 'later complete']);
  assert.ok(final.every((i: any) => !i.streaming));
  assert.deepEqual(displayItems([later, earlier], null).map((i: any) => i.blockIndex), [0, 1]);
  assert.deepEqual([later.seq, earlier.seq], [0, 1], 'sorting the display must not change history pagination');
});

test('Codex live answer carries the model and effort into its visible row', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', model: 'gpt-6.1-sol', effort: 'high', blocks: [{ i: 0, type: 'text', text: 'Ответ' }] };
  const [row] = displayItems([], stream);
  assert.equal(row.model, 'gpt-6.1-sol');
  assert.equal(row.effort, 'high');
});

test('completed text never reappears from the stream after more than forty blocks', async () => {
  const { displayItems, persistedBlockIndices } = await moduleOf('chatDisplay');
  const items = Array.from({ length: 65 }, (_, i) => ({ ...partial(i, i, 'text', 'text ' + i), provisional: undefined }));
  const stream = { msgId: 'turn', blocks: items.map((i) => ({ i: i.blockIndex, type: 'text', text: i.blocks[0].text })) };
  assert.equal(persistedBlockIndices(items, stream).size, 65);
  assert.equal(displayItems(items, stream).length, 65);
  assert.ok(displayItems(items, stream).every((i: any) => !i.streaming));
});

test('late completed blocks prepended by start order preserve existing absolute row indices', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const { buildRows, firstRowIndex } = await moduleOf('chatRows');
  const text = (seq: number, blockIndex: number) => ({ ...partial(seq, blockIndex, 'text', 'text ' + blockIndex), provisional: undefined });
  const old = [text(79, 9), text(80, 10)];
  const rows = buildRows(old);
  const late = { ...text(81, 0), blocks: [{ type: 'tool_use', id: 'late-tool', name: 'Bash', input: {} }] };
  const next = buildRows(displayItems([...old, late], null));
  assert.equal(firstRowIndex(rows, 9999999, next), 9999998);
  assert.equal(next[1].key, rows[0].key);
  assert.equal(firstRowIndex(next, 9999998, rows), 9999999, 'removing a temporary first row must restore the origin');
});

test('history pagination counts display rows and handles groups merging across a page boundary', async () => {
  const { buildRows, firstRowIndex } = await moduleOf('chatRows');
  const thought = (seq: number) => ({ ...partial(seq, seq, 'thinking', 'thought ' + seq), provisional: undefined });
  const text = { ...thought(82), blocks: [{ type: 'text', text: 'answer' }] };
  const previous = buildRows([thought(80), thought(81), text]);
  const next = buildRows([thought(78), thought(79), thought(80), thought(81), text]);
  assert.equal(firstRowIndex(previous, 10000000, next), 10000000, 'older items merge into the existing first group');
  const prepended = buildRows([{ ...thought(77), kind: 'user', blocks: undefined, text: 'question' }, thought(78), thought(79), thought(80), thought(81), text]);
  assert.equal(firstRowIndex(previous, 10000000, prepended), 9999999, 'only one additional row was prepended');
});

test('live text stays visible when turn-end arrives before history catches up', async () => {
  const { retainStream, displayItems } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 0, type: 'text', text: 'complete streamed answer' }] };
  const held = retainStream(stream, null, []);
  assert.equal(displayItems([], held)[0].blocks[0].text, 'complete streamed answer');
  const final = { ...partial(0, 0, 'text', 'complete streamed answer'), provisional: undefined };
  assert.equal(retainStream(held, null, [final]), null);
  assert.equal(displayItems([final], held).length, 1);
  assert.equal(retainStream(stream, { msgId: 'next', blocks: [] }, [] as any[]).msgId, 'next');
});

test('prepending activity preserves the existing group identity and expanded controls', async () => {
  const { buildRows } = await moduleOf('chatRows');
  const thought = (seq: number) => ({ ...partial(seq, seq, 'thinking', 'thought'), provisional: undefined });
  const previous = buildRows([thought(80), thought(81)]);
  const next = buildRows([thought(79), thought(80), thought(81)], previous);
  assert.equal(next[0].key, previous[0].key);
});

test('replacing live rows with older history does not count as prepending new rows', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const { buildRows, firstRowIndex } = await moduleOf('chatRows');
  const items = Array.from({ length: 90 }, (_, i) => ({ ...partial(i, i, 'text', 'text ' + i), provisional: undefined }));
  const stream = { msgId: 'turn', blocks: items.map((i) => ({ i: i.blockIndex, type: 'text', text: i.blocks[0].text })) };
  const previous = buildRows(displayItems(items.slice(80), stream));
  const next = buildRows(displayItems(items, stream), previous);
  assert.equal(firstRowIndex(previous, 10000000, next), 10000000);
  assert.deepEqual(next.map((r: any) => r.key), previous.map((r: any) => r.key));
});

test('splitting a previously extended activity group cannot duplicate React keys', async () => {
  const { buildRows } = await moduleOf('chatRows');
  const thought = (seq: number) => ({ ...partial(seq, seq, 'thinking', 'thought'), provisional: undefined });
  const first = buildRows([thought(2), thought(3)]);
  const extended = buildRows([thought(1), thought(2), thought(3)], first);
  const split = buildRows([thought(1), { ...thought(4), blocks: [{ type: 'text', text: 'late text' }] }, thought(2), thought(3)], extended);
  assert.equal(new Set(split.map((r: any) => r.key)).size, split.length);
});

test('insertion above the reader preserves the visible row even when a user row precedes the turn', async () => {
  const { buildRows, firstRowIndex } = await moduleOf('chatRows');
  const { displayItems } = await moduleOf('chatDisplay');
  const user = { seq: 0, uuid: 'question', kind: 'user', text: 'question' };
  const answer = { ...partial(1, 2, 'text', 'answer'), provisional: undefined };
  const previous = buildRows([user, answer]);
  const late = { ...partial(2, 0, 'thinking', 'late thought'), provisional: undefined };
  const next = buildRows(displayItems([user, answer, late], null), previous);
  assert.equal(firstRowIndex(previous, 10000000, next, previous[1].key), 9999999);
});

test('saved text replaces a retained legacy stream even when history block numbering differs', async () => {
  const { displayItems, retainStream } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 7, type: 'text', text: 'finished answer' }] };
  const saved = { ...partial(0, 5, 'text', 'finished answer'), provisional: undefined };
  assert.equal(displayItems([saved], stream).length, 1, 'one saved answer, no lingering streaming duplicate');
  assert.equal(retainStream(stream, null, [saved]), null);
});

test('finished text awaiting history has no writing cursor and still remains visible', async () => {
  const { displayItems, retainStream } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 0, type: 'text', text: 'finished answer' }] };
  const held = retainStream(stream, null, []);
  assert.equal(displayItems([], held)[0].streaming, false);
  assert.equal(displayItems([], held)[0].blocks[0].text, 'finished answer');
});

test('a Codex item ID takes precedence over snapshot block numbering and identical text in another item', async () => {
  const { persistedBlockIndices, displayItems } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 7, itemId: 'answer', type: 'text', text: 'same words' }] };
  const saved = { ...partial(0, 5, 'text', 'same words'), uuid: 'answer', provisional: undefined };
  assert.deepEqual([...persistedBlockIndices([saved], stream)], [7]);
  assert.equal(displayItems([saved], stream).length, 1);
  assert.deepEqual([...persistedBlockIndices([{ ...saved, uuid: 'different', blockIndex: 7 }], stream)], [], 'another item cannot suppress this text');
});

test('Claude history without a block index replaces its matching live text', async () => {
  const { displayItems, retainStream } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 1, type: 'text', text: 'finished answer' }] };
  const saved = { ...partial(0, 0, 'text', 'finished answer'), blockIndex: undefined, provisional: undefined };
  assert.equal(displayItems([saved], stream).length, 1);
  assert.equal(retainStream(stream, null, [saved]), null);
});

test('Codex row identity survives a history snapshot assigning another block index', async () => {
  const { displayItems, displayItemKey } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 7, itemId: 'answer', type: 'text', text: 'finished answer' }] };
  const live = displayItems([], stream)[0];
  const saved = { ...partial(0, 5, 'text', 'finished answer'), uuid: 'answer', itemId: 'answer', provisional: undefined };
  assert.equal(displayItemKey(live), displayItemKey(displayItems([saved], stream)[0]));
});

test('a legacy saved answer with different numbering preserves the visible row anchor', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const { buildRows, firstRowIndex } = await moduleOf('chatRows');
  const first = { seq: 0, uuid: 'user', kind: 'user', text: 'question' };
  const stream = { msgId: 'turn', ended: true, blocks: [{ i: 7, type: 'text', text: 'finished answer' }] };
  const previous = buildRows(displayItems([first], stream));
  const saved = { ...partial(1, 5, 'text', 'finished answer'), provisional: undefined };
  const next = buildRows(displayItems([first, saved], stream), previous);
  assert.equal(firstRowIndex(previous, 10000000, next, previous[1].key), 10000000);
});

test('saved Codex blocks keep live order when snapshot numbering differs, including after the stream clears', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const stream = { msgId: 'turn', blocks: [{ i: 0, itemId: 'a', type: 'text', text: 'earlier' }, { i: 1, itemId: 'b', type: 'text', text: 'later' }] };
  const a = { ...partial(0, 17, 'text', 'earlier'), uuid: 'a', itemId: 'a', provisional: undefined };
  const b = { ...partial(1, 18, 'text', 'later'), uuid: 'b', itemId: 'b', provisional: undefined };
  assert.deepEqual(displayItems([a], stream).map((i: any) => i.blocks[0].text), ['earlier', 'later']);
  assert.deepEqual(displayItems([b], stream).map((i: any) => i.blocks[0].text), ['earlier', 'later']);
  assert.deepEqual(displayItems([a, b], stream).map((i: any) => i.blocks[0].text), ['earlier', 'later']);
  assert.deepEqual(displayItems([a, b], null).map((i: any) => i.blocks[0].text), ['earlier', 'later']);
});

test('legacy text matching takes precedence when another saved block reuses its old index', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const { buildRows } = await moduleOf('chatRows');
  const stream = { msgId: 'turn', blocks: [{ i: 7, type: 'text', text: 'A' }, { i: 8, type: 'text', text: 'B' }] };
  const previous = buildRows(displayItems([], stream));
  const a = { ...partial(0, 5, 'text', 'A'), provisional: undefined };
  const b = { ...partial(1, 7, 'text', 'B'), provisional: undefined };
  assert.deepEqual(displayItems([b, a], stream).map((i: any) => i.blocks[0].text), ['A', 'B']);
  const next = buildRows([a, b], previous);
  assert.equal(new Set(next.map((r: any) => r.key)).size, 2);
});

test('remote browser keyboard preserves Unicode edits and sends one Enter for pasted CRLF', async () => {
  const { browserTextKeys } = await moduleOf('browserKeyboard');
  assert.deepEqual(browserTextKeys('a', 'ab'), [98]);
  assert.deepEqual(browserTextKeys('abc', 'ax'), [0xff08, 0xff08, 120]);
  assert.deepEqual(browserTextKeys('', 'Я🙂'), [0x0100042f, 0x0101f642]);
  assert.deepEqual(browserTextKeys('', 'a\r\nb\t'), [97, 0xff0d, 98, 0xff09]);
});

test('a paginated live turn does not resurrect text older than the loaded history window', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const old = { ...partial(0, 0, 'text', 'earlier commentary'), uuid: 'old', itemId: 'old', provisional: undefined };
  const tool = { ...partial(80, 50, 'tool_use', ''), uuid: 'tool', itemId: 'tool', provisional: undefined };
  const stream = { msgId: 'turn', blocks: [
    { i: 0, itemId: 'old', type: 'text', text: 'earlier commentary' },
    { i: 1, itemId: 'tool', type: 'tool_use', text: '' },
    { i: 2, itemId: 'answer', type: 'text', text: 'current answer' },
  ] };
  const tail = displayItems([tool], stream, 80);
  assert.deepEqual(tail.flatMap((i: any) => i.blocks?.filter((b: any) => b.type === 'text').map((b: any) => b.text) || []), ['current answer']);
  const expanded = displayItems([old, tool], stream, 0);
  assert.deepEqual(expanded.flatMap((i: any) => i.blocks?.filter((b: any) => b.type === 'text').map((b: any) => b.text) || []), ['earlier commentary', 'current answer']);
});

test('a paginated window ending before a new live turn keeps its entire answer', async () => {
  const { displayItems } = await moduleOf('chatDisplay');
  const previous = { ...partial(80, 0, 'text', 'previous turn'), msgId: 'previous', provisional: undefined };
  const stream = { msgId: 'next', blocks: [{ i: 0, itemId: 'new', type: 'text', text: 'new answer' }] };
  assert.deepEqual(displayItems([previous], stream, 80).map((i: any) => i.blocks[0].text), ['previous turn', 'new answer']);
});

test('a persisted send cannot reappear as pending after more than 100 newer history items', async () => {
  const { isPersisted } = await moduleOf('chatDisplay');
  const at = Date.parse('2026-10-25T21:53:54Z');
  const pending = { uuid: 'sent-command', text: '/compact', at };
  const command = { seq: 0, uuid: 'cli-command', kind: 'user', command: { name: 'compact', args: '' }, ts: new Date(at).toISOString() };
  const later = Array.from({ length: 160 }, (_, i) => ({ seq: i + 1, uuid: `reply-${i}`, kind: 'assistant', blocks: [{ type: 'text', text: 'reply' }] }));
  assert.equal(isPersisted(pending, [command, ...later]), true);
  assert.equal(isPersisted({ ...pending, text: 'hello' }, [{ ...command, uuid: pending.uuid, command: undefined, text: 'hello' }, ...later]), true);
  assert.equal(isPersisted({ ...pending, text: 'hello' }, [{ ...command, command: undefined, text: 'hello' }, ...later]), true);
  assert.equal(isPersisted({ ...pending, text: 'hello', at: at + 60000 }, [{ ...command, command: undefined, text: 'hello' }, ...later]), false, 'an old identical prompt does not acknowledge a new send');
  assert.equal(isPersisted(pending, later), false, 'unseen sends still remain visible');
});

test('file:// and local markdown hrefs decode paths, fragments, and reject unsafe schemes', async () => {
  const { extractFileHref, filesUrl } = await moduleOf('filePreview');
  assert.deepEqual(extractFileHref('file:///var/lib/ai-web/Projects/app/architecture_plan.md'), {
    path: '/var/lib/ai-web/Projects/app/architecture_plan.md',
    isFileUri: true,
  });
  assert.deepEqual(extractFileHref('file:///var/lib/ai-web/My%20Docs/plan%20(v2).md#L10-L20'), {
    path: '/var/lib/ai-web/My Docs/plan (v2).md',
    isFileUri: true,
    line: 10,
    endLine: 20,
  });
  assert.deepEqual(extractFileHref('file://localhost/opt/ai-web/app/README.md#roadmap'), {
    path: '/opt/ai-web/app/README.md',
    isFileUri: true,
    hash: 'roadmap',
  });
  assert.deepEqual(extractFileHref('file:/tmp/c%23_notes.md?v=1#L5'), {
    path: '/tmp/c#_notes.md',
    isFileUri: true,
    line: 5,
  });
  assert.deepEqual(extractFileHref('file:///fixture/c%23_notes.md#L1'), {
    path: '/fixture/c#_notes.md',
    isFileUri: true,
    line: 1,
  });
  assert.deepEqual(extractFileHref('file:///fixture/c%23_notes.md#section-1'), {
    path: '/fixture/c#_notes.md',
    isFileUri: true,
    hash: 'section-1',
  });
  assert.deepEqual(extractFileHref('file:///fixture/notes%3A2.md'), {
    path: '/fixture/notes:2.md',
    isFileUri: true,
  });
  assert.deepEqual(extractFileHref('file:///tmp/%D0%BF%D0%BB%D0%B0%D0%BD.md'), {
    path: '/tmp/план.md',
    isFileUri: true,
  });
  assert.deepEqual(extractFileHref('architecture_plan.md'), { path: 'architecture_plan.md', isFileUri: false });
  assert.deepEqual(extractFileHref('./src/index.ts#L42'), { path: './src/index.ts', isFileUri: false, line: 42 });
  assert.deepEqual(extractFileHref('README.md:42'), { path: 'README.md', isFileUri: false, line: 42 });
  assert.deepEqual(extractFileHref('app.ts:10-20'), { path: 'app.ts', isFileUri: false, line: 10, endLine: 20 });
  assert.deepEqual(extractFileHref('app.ts:10:5'), { path: 'app.ts', isFileUri: false, line: 10 });
  assert.deepEqual(extractFileHref('~/notes.md'), { path: '~/notes.md', isFileUri: false });
  assert.equal(filesUrl('/fixture/c#_notes.md', 1), '/files/fixture/c%23_notes.md?line=1');

  for (const rejected of [
    '',
    '#heading',
    '//evil.example/file.md',
    'https://github.com/Goodnight28/AI-web',
    'http://127.0.0.1:8787/',
    'mailto:user@example.com',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'conversation://a4936c93-3a64-4b48-ad62-85d782bd40e7',
  ]) {
    assert.equal(extractFileHref(rejected), null, `must reject ${rejected}`);
  }
});

test('path ref parsing handles line ranges, columns, heading anchors, spaces, and strict inline code', async () => {
  const { parsePathRef, resolvePath } = await moduleOf('filePreview');
  assert.deepEqual(parsePathRef('/var/lib/ai-web/My Docs/plan (v2).md#L10-L25', { explicit: true }), {
    path: '/var/lib/ai-web/My Docs/plan (v2).md',
    line: 10,
    endLine: 25,
  });
  assert.deepEqual(parsePathRef('/fixture/c#_notes.md#L1', { explicit: true }), {
    path: '/fixture/c#_notes.md',
    line: 1,
  });
  assert.deepEqual(parsePathRef('src/index.ts:42:7'), { path: 'src/index.ts', line: 42 });
  assert.deepEqual(parsePathRef('src/index.ts:42-55'), { path: 'src/index.ts', line: 42, endLine: 55 });
  assert.deepEqual(parsePathRef('architecture_plan.md#поэтапный-roadmap', { explicit: true }), {
    path: 'architecture_plan.md',
    hash: 'поэтапный-roadmap',
  });
  assert.deepEqual(parsePathRef('Makefile', { explicit: true }), { path: 'Makefile' });
  assert.equal(parsePathRef('hello'), null, 'bare words in inline code are not paths');
  assert.equal(parsePathRef('a b.md'), null, 'inline code with spaces is not auto-linked');
  assert.equal(parsePathRef('--flag.ts'), null);
  assert.equal(resolvePath('/opt/ai-web/app/README.md', null, undefined), '/opt/ai-web/app/README.md');
  assert.equal(resolvePath('architecture_plan.md', null, undefined), null);
  assert.equal(resolvePath('architecture_plan.md', '/var/lib/ai-web/Projects/demo', undefined), '/var/lib/ai-web/Projects/demo/architecture_plan.md');
  assert.equal(resolvePath('~/plan.md', null, '/var/lib/ai-web'), '/var/lib/ai-web/plan.md');
});

test('file preview modes, tabs, width clamping, and heading slugs behave predictably', async () => {
  const {
    EMPTY_PREVIEW,
    clampPreviewWidth,
    closePreviewTab,
    defaultPreviewMode,
    headingSlug,
    maxPreviewWidth,
    openPreviewTab,
    previewKindFor,
  } = await moduleOf('filePreview');

  assert.equal(previewKindFor('/tmp/architecture_plan.md', true), 'md');
  assert.equal(previewKindFor('/tmp/README.MARKDOWN', true), 'md');
  assert.equal(previewKindFor('/tmp/diagram.svg', true), 'svg');
  assert.equal(previewKindFor('/tmp/index.ts', true), null);
  assert.equal(previewKindFor('/tmp/architecture_plan.md', false), null);

  assert.equal(defaultPreviewMode('/tmp/architecture_plan.md', true), 'preview');
  assert.equal(defaultPreviewMode('/tmp/architecture_plan.md', true, { line: 12 }), 'code');
  assert.equal(defaultPreviewMode('/tmp/architecture_plan.md', true, { find: 'roadmap' }), 'code');
  assert.equal(defaultPreviewMode('/tmp/index.ts', true), 'code');

  let state = openPreviewTab(EMPTY_PREVIEW, '/a/plan.md');
  assert.equal(state.active, '/a/plan.md');
  assert.equal(state.tabs.length, 1);

  state = openPreviewTab(state, '/a/index.ts', { line: 10, endLine: 20 });
  assert.equal(state.active, '/a/index.ts');
  assert.equal(state.tabs.length, 2);

  state = openPreviewTab(state, '/a/index.ts', { line: 85 });
  assert.equal(state.tabs.length, 2, 'reopening the same file updates its tab in place');
  assert.equal(state.tabs[1].line, 85);
  assert.equal(state.tabs[1].endLine, undefined);
  assert.equal(state.tabs[1].rev, 2);

  state = closePreviewTab(state, '/a/index.ts');
  assert.equal(state.active, '/a/plan.md');
  assert.equal(state.tabs.length, 1);

  state = closePreviewTab(state, '/a/plan.md');
  assert.deepEqual(state, EMPTY_PREVIEW);

  assert.equal(clampPreviewWidth(200, 1200), 320);
  assert.equal(clampPreviewWidth(1100, 1200), 860);
  assert.equal(clampPreviewWidth(520, 1200), 520);
  // With a 270px sibling panel at 1440px viewport (1152px chat-layout), chat keeps >= 340px.
  assert.equal(maxPreviewWidth(1152, 270), 542);
  assert.equal(clampPreviewWidth(900, 1152, 270), 542);
  assert.equal(1152 - 270 - clampPreviewWidth(900, 1152, 270), 340);

  assert.equal(headingSlug('1. Поэтапный roadmap (v2)'), '1-поэтапный-roadmap-v2');
});

test('live thinking and tool terminal output appear in displayItems and transition cleanly to persisted history', async () => {
  const { displayItems, parsePartialToolInput, retainStream } = await moduleOf('chatDisplay');
  const { buildRows } = await moduleOf('chatRows');

  // Claude partial JSON tool input preview while streaming.
  assert.deepEqual(parsePartialToolInput('{"command":"npm test -- --watch'), { command: 'npm test -- --watch' });
  assert.deepEqual(parsePartialToolInput('{"file_path":"/tmp/a.ts","old_string":"a\\nb"}'), { file_path: '/tmp/a.ts', old_string: 'a\nb' });
  assert.equal(parsePartialToolInput('{"com'), undefined);

  // Live thinking + live Bash with ANSI terminal output (Codex / Gemini).
  const stream = {
    msgId: 'turn-live',
    model: 'gemini-2.5-pro',
    blocks: [
      { i: 0, itemId: 'turn-live:b0', type: 'thinking', text: 'Analyzing project' },
      { i: 1, itemId: 'cmd-1', type: 'tool_use', name: 'Bash', input: { command: 'git status' }, status: 'in_progress', text: '\x1b[32mOn branch main\x1b[0m\n' },
      { i: 2, itemId: 'empty-thought', type: 'thinking', text: '  \n  ' },
    ],
  };
  const liveItems = displayItems([], stream);
  assert.equal(liveItems.length, 2, 'whitespace-only live thinking creates no row');
  assert.equal(liveItems[0].streaming, true);
  assert.deepEqual(liveItems[0].blocks, [{ type: 'thinking', text: 'Analyzing project' }]);
  assert.equal(liveItems[1].streaming, true);
  assert.deepEqual(liveItems[1].blocks, [{
    type: 'tool_use',
    id: 'cmd-1',
    name: 'Bash',
    input: { command: 'git status' },
    liveOutput: 'On branch main\n',
    status: 'in_progress',
  }]);
  const liveRows = buildRows(liveItems);
  assert.equal(liveRows.length, 1);
  assert.equal(liveRows[0].kind, 'group');

  // When thinking persists and Bash continues streaming, the group keeps its exact identity.
  const persistedThought = { seq: 0, uuid: 'turn-live:b0', itemId: 'turn-live:b0', kind: 'assistant', msgId: 'turn-live', blockIndex: 0, blocks: [{ type: 'thinking', text: 'Analyzing project' }] };
  const midItems = displayItems([persistedThought], stream);
  assert.equal(midItems.length, 2);
  assert.equal(midItems[0].streaming, undefined);
  assert.equal(midItems[1].streaming, true);
  const midRows = buildRows(midItems, liveRows);
  assert.equal(midRows[0].key, liveRows[0].key);

  // When Bash persists too, retainStream releases the stream and the group key remains stable.
  const persistedBash = { seq: 1, uuid: 'cmd-1', itemId: 'cmd-1', kind: 'assistant', msgId: 'turn-live', blockIndex: 1, blocks: [{ type: 'tool_use', id: 'cmd-1', name: 'Bash', input: { command: 'git status' } }] };
  assert.ok(retainStream(stream, null, [persistedThought])?.ended, 'unpersisted live tool stays retained briefly');
  assert.equal(retainStream(stream, null, [persistedThought, persistedBash]), null);
  const finalRows = buildRows(displayItems([persistedThought, persistedBash], null), midRows);
  assert.equal(finalRows[0].key, liveRows[0].key);

  // Claude: tool_use with inputJson is not treated as terminal output, and deduplicates by tool_use.id without apiBlockIndex.
  const claudeStream = {
    msgId: 'claude-msg',
    blocks: [
      { i: 0, type: 'thinking', text: 'Claude thought' },
      { i: 1, itemId: 'toolu_abc', type: 'tool_use', name: 'Bash', text: '{"command":"ls -la"}', inputJson: true },
    ],
  };
  const claudeLive = displayItems([], claudeStream);
  assert.equal(claudeLive[1].blocks[0].liveOutput, undefined);
  assert.deepEqual(claudeLive[1].blocks[0].input, { command: 'ls -la' });
  const claudeLiveRows = buildRows(claudeLive);
  const claudeSaved = [
    { seq: 0, uuid: 'u-think', kind: 'assistant', msgId: 'claude-msg', blocks: [{ type: 'thinking', text: 'Claude thought' }] },
    { seq: 1, uuid: 'u-tool', kind: 'assistant', msgId: 'claude-msg', blocks: [{ type: 'tool_use', id: 'toolu_abc', name: 'Bash', input: { command: 'ls -la' } }] },
  ];
  assert.equal(displayItems(claudeSaved, claudeStream).length, 2, 'no duplicate Claude thinking or tool_use after persistence');
  assert.equal(retainStream(claudeStream, null, claudeSaved), null);
  const claudeSavedRows = buildRows(displayItems(claudeSaved, null), claudeLiveRows);
  assert.equal(claudeSavedRows[0].key, claudeLiveRows[0].key, 'Claude group stays expanded after stream clears');
});

test('quote normalization, markdown composition, and parsing round-trip cleanly', async () => {
  const {
    MAX_QUOTE_CHARS,
    composeQuotedMessage,
    normalizeQuoteText,
    quotePreviewLine,
    splitMessageQuotes,
  } = await moduleOf('quotes');

  assert.equal(normalizeQuoteText('   \r\n  hello\u00a0world  \n\n '), 'hello world');
  assert.equal(normalizeQuoteText('   \n\t  '), '');
  assert.equal(
    normalizeQuoteText('\n    if (ok) {\n      run();\n    }\n\n\n\n    done();\n'),
    'if (ok) {\n  run();\n}\n\ndone();',
  );
  const huge = 'a'.repeat(MAX_QUOTE_CHARS + 50);
  const capped = normalizeQuoteText(huge);
  assert.equal(capped.length, MAX_QUOTE_CHARS);
  assert.ok(capped.endsWith('…'));

  const single = composeQuotedMessage([{ text: 'Retry up to 480s' }], 'Make it 120s instead');
  assert.equal(single, '> Retry up to 480s\n\nMake it 120s instead');
  assert.deepEqual(splitMessageQuotes(single), {
    entries: [{ quote: 'Retry up to 480s', comment: 'Make it 120s instead' }],
    quotes: ['Retry up to 480s'],
    body: '',
  });

  const singleWithComment = composeQuotedMessage([{ text: 'Retry up to 480s', comment: 'Cap at 120s' }], '');
  assert.equal(singleWithComment, '> Retry up to 480s\n\nCap at 120s');
  assert.deepEqual(splitMessageQuotes(singleWithComment), {
    entries: [{ quote: 'Retry up to 480s', comment: 'Cap at 120s' }],
    quotes: ['Retry up to 480s'],
    body: '',
  });

  const singleWithCommentAndBody = composeQuotedMessage(
    [{ text: 'Retry up to 480s', comment: 'Cap at 120s' }],
    'Also update docs',
  );
  assert.equal(singleWithCommentAndBody, '> Retry up to 480s\n\nCap at 120s\n\n---\n\nAlso update docs');
  assert.deepEqual(splitMessageQuotes(singleWithCommentAndBody), {
    entries: [{ quote: 'Retry up to 480s', comment: 'Cap at 120s' }],
    quotes: ['Retry up to 480s'],
    body: 'Also update docs',
  });

  const multilineCode = 'function f() {\n  return 1;\n}\n\n// comment';
  const encodedCode = composeQuotedMessage([{ text: multilineCode, comment: 'Simplify this' }], '');
  assert.deepEqual(splitMessageQuotes(encodedCode), {
    entries: [{ quote: multilineCode, comment: 'Simplify this' }],
    quotes: [multilineCode],
    body: '',
  });

  const nestedQuote = '> original note\nfollow-up';
  const encodedNested = composeQuotedMessage([{ text: nestedQuote, comment: 'Keep this' }], '');
  assert.deepEqual(splitMessageQuotes(encodedNested), {
    entries: [{ quote: nestedQuote, comment: 'Keep this' }],
    quotes: [nestedQuote],
    body: '',
  });

  // Multiple quotes each with their own separate comment (and optional multi-paragraph comment + general body).
  const paired = composeQuotedMessage(
    [
      { text: 'First point', comment: 'Fix typo here\n\nAnd add type' },
      { text: 'Second point', comment: 'Persist to disk' },
    ],
    '',
  );
  assert.equal(paired, '> First point\n\nFix typo here\n\nAnd add type\n\n> Second point\n\nPersist to disk');
  assert.deepEqual(splitMessageQuotes(paired), {
    entries: [
      { quote: 'First point', comment: 'Fix typo here\n\nAnd add type' },
      { quote: 'Second point', comment: 'Persist to disk' },
    ],
    quotes: ['First point', 'Second point'],
    body: '',
  });

  const pairedWithGeneral = composeQuotedMessage(
    [
      { text: 'First point', comment: 'Comment 1' },
      { text: 'Second point', comment: 'Comment 2' },
    ],
    'Cover both with tests',
  );
  assert.equal(
    pairedWithGeneral,
    '> First point\n\nComment 1\n\n> Second point\n\nComment 2\n\n---\n\nCover both with tests',
  );
  assert.deepEqual(splitMessageQuotes(pairedWithGeneral), {
    entries: [
      { quote: 'First point', comment: 'Comment 1' },
      { quote: 'Second point', comment: 'Comment 2' },
    ],
    quotes: ['First point', 'Second point'],
    body: 'Cover both with tests',
  });

  // Multiple uncommented quotes + shared general body.
  const multiShared = composeQuotedMessage([{ text: 'First point' }, { text: 'Second point' }], 'Compare both');
  assert.equal(multiShared, '> First point\n\n> Second point\n\n---\n\nCompare both');
  assert.deepEqual(splitMessageQuotes(multiShared), {
    entries: [
      { quote: 'First point', comment: '' },
      { quote: 'Second point', comment: '' },
    ],
    quotes: ['First point', 'Second point'],
    body: 'Compare both',
  });

  // Mixed: first quote uncommented, second quote commented, no general body.
  const mixed = composeQuotedMessage(
    [{ text: 'Context quote' }, { text: 'Target quote', comment: 'Change this' }],
    '',
  );
  assert.deepEqual(splitMessageQuotes(mixed), {
    entries: [
      { quote: 'Context quote', comment: '' },
      { quote: 'Target quote', comment: 'Change this' },
    ],
    quotes: ['Context quote', 'Target quote'],
    body: '',
  });

  // A `---` inside an earlier quote's comment does not prematurely end quote parsing.
  const dividerInsideFirst = '> Q1\n\nPart A\n\n---\n\nPart B\n\n> Q2\n\nComment 2';
  assert.deepEqual(splitMessageQuotes(dividerInsideFirst), {
    entries: [
      { quote: 'Q1', comment: 'Part A\n\n---\n\nPart B' },
      { quote: 'Q2', comment: 'Comment 2' },
    ],
    quotes: ['Q1', 'Q2'],
    body: '',
  });

  const quoteOnly = composeQuotedMessage([{ text: 'Attached with image' }], '');
  assert.deepEqual(splitMessageQuotes(quoteOnly), {
    entries: [{ quote: 'Attached with image', comment: '' }],
    quotes: ['Attached with image'],
    body: '',
  });

  // Ordinary messages and ambiguous markdown must remain unsplit.
  for (const plain of [
    'Обычное сообщение',
    'Строка выше\n> цитата не в начале',
    '>>output.log\n\nчто это?',
    '> без пустой строки\nпродолжение',
    '>   \n\nпустая цитата',
  ]) {
    assert.deepEqual(splitMessageQuotes(plain), { entries: [], quotes: [], body: plain }, `must keep plain: ${plain}`);
  }

  assert.equal(quotePreviewLine('  line 1\n\n  line 2  ', 10), 'line 1 li…');
});

test('quote popover positioning flips near top, clamps horizontally, and hides off-screen', async () => {
  const { computePopoverPosition } = await moduleOf('quotes');
  const bounds = { top: 60, bottom: 700, left: 300, right: 1100 };
  const size = { width: 120, height: 34 };

  // Normal selection with plenty of room above.
  assert.deepEqual(
    computePopoverPosition({ top: 300, bottom: 324, left: 500, right: 660, width: 160, height: 24 }, bounds, size),
    { x: 220, y: 198, placement: 'above' },
  );

  // Near top of chat-body: flips below selection.
  assert.deepEqual(
    computePopoverPosition({ top: 70, bottom: 94, left: 500, right: 660, width: 160, height: 24 }, bounds, size),
    { x: 220, y: 42, placement: 'below' },
  );

  // Taller than viewport: pins cleanly inside top edge.
  assert.deepEqual(
    computePopoverPosition({ top: 10, bottom: 900, left: 500, right: 660, width: 160, height: 890 }, bounds, size),
    { x: 220, y: 10, placement: 'inside' },
  );

  // Clamps left and right inside bounds.
  assert.equal(
    computePopoverPosition({ top: 200, bottom: 220, left: 302, right: 320, width: 18, height: 20 }, bounds, size)?.x,
    10,
  );
  assert.equal(
    computePopoverPosition({ top: 200, bottom: 220, left: 1080, right: 1098, width: 18, height: 20 }, bounds, size)?.x,
    670,
  );

  // Scrolled completely out of view returns null by default, or pins cleanly when pinOffscreen is enabled (open editor).
  assert.equal(
    computePopoverPosition({ top: 10, bottom: 50, left: 500, right: 600, width: 100, height: 40 }, bounds, size),
    null,
  );
  assert.equal(
    computePopoverPosition({ top: 720, bottom: 750, left: 500, right: 600, width: 100, height: 30 }, bounds, size),
    null,
  );
  const editorSize = { width: 380, height: 146 };
  assert.deepEqual(
    computePopoverPosition({ top: 10, bottom: 50, left: 500, right: 600, width: 100, height: 40 }, bounds, editorSize, undefined, { pinOffscreen: true }),
    { x: 60, y: 10, placement: 'inside' },
  );
  assert.deepEqual(
    computePopoverPosition({ top: 720, bottom: 750, left: 500, right: 600, width: 100, height: 30 }, bounds, editorSize, undefined, { pinOffscreen: true }),
    { x: 60, y: 484, placement: 'inside' },
  );
});

test('draft quote store isolates chats, deduplicates, enforces limit, and preserves snapshot identity', async (t) => {
  const mem = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => mem.set(k, v),
    removeItem: (k: string) => mem.delete(k),
  };
  t.after(() => { delete (globalThis as any).localStorage; });

  const {
    MAX_QUOTES,
    addDraftQuote,
    clearDraftQuotes,
    mergeDraftQuote,
    readDraftQuotes,
    removeDraftQuote,
    updateDraftQuoteComment,
  } = await moduleOf('quotes');

  const keyA = 'draft:chat-a';
  const keyB = 'draft:chat-b';

  const snap1 = readDraftQuotes(keyA);
  const snap2 = readDraftQuotes(keyA);
  assert.equal(snap1, snap2, 'useSyncExternalStore snapshots must be referentially stable');
  assert.deepEqual(snap1, []);

  assert.equal(addDraftQuote(keyA, '   ').status, 'empty');
  const first = addDraftQuote(keyA, 'First excerpt');
  assert.equal(first.status, 'added');
  assert.equal(addDraftQuote(keyA, '  First excerpt\n').status, 'duplicate');
  assert.equal(readDraftQuotes(keyA).length, 1);
  assert.equal(readDraftQuotes(keyB).length, 0, 'quotes stay isolated per chat');

  // Re-adding an existing quote with an explicit comment updates it in place instead of duplicating.
  const updated = addDraftQuote(keyA, 'First excerpt', '  Inline comment  ');
  assert.equal(updated.status, 'updated');
  assert.equal(readDraftQuotes(keyA).length, 1);
  assert.equal(readDraftQuotes(keyA)[0].comment, 'Inline comment');
  assert.equal(addDraftQuote(keyA, 'First excerpt', 'Inline comment').status, 'duplicate');

  // Pure mergeDraftQuote computes quick-send payload without mutating stored drafts.
  const merged = mergeDraftQuote(readDraftQuotes(keyA), 'Quick excerpt', 'Send now');
  assert.equal(merged.status, 'added');
  assert.equal(merged.quotes.length, 2);
  assert.equal(merged.quotes[1].comment, 'Send now');
  assert.equal(readDraftQuotes(keyA).length, 1, 'mergeDraftQuote must not mutate persisted draft quotes');

  updateDraftQuoteComment(keyA, first.quote!.id, 'Comment on first');
  assert.equal(readDraftQuotes(keyA)[0].comment, 'Comment on first');
  assert.ok(mem.get(`quotes:${keyA}`)?.includes('Comment on first'), 'per-quote comment persists to storage');
  updateDraftQuoteComment(keyA, first.quote!.id, '');
  assert.equal(readDraftQuotes(keyA)[0].comment, undefined);

  const snapAfterAdd1 = readDraftQuotes(keyA);
  const snapAfterAdd2 = readDraftQuotes(keyA);
  assert.equal(snapAfterAdd1, snapAfterAdd2);

  for (let i = 2; i <= MAX_QUOTES; i++) {
    const added = addDraftQuote(keyA, `Quote ${i}`, `Note ${i}`);
    assert.equal(added.status, 'added');
    assert.equal(added.quote?.comment, `Note ${i}`);
  }
  assert.equal(addDraftQuote(keyA, 'One too many', 'Overflow').status, 'limit');
  assert.equal(readDraftQuotes(keyA).length, MAX_QUOTES);

  removeDraftQuote(keyA, first.quote!.id);
  assert.equal(readDraftQuotes(keyA).length, MAX_QUOTES - 1);
  clearDraftQuotes(keyA);
  assert.deepEqual(readDraftQuotes(keyA), []);
  assert.equal(mem.has(`quotes:${keyA}`), false);
});

test('team chat sync strips private fields, synthetic turns, tools and reasoning before creating a local continuation', async () => {
  const { sharedText, forkPrompt } = await moduleOf('shared-chat');
  const messages = sharedText([
    { kind: 'user', text: 'Готово?', files: ['private'], images: ['private'] },
    { kind: 'assistant', blocks: [{ type: 'text', text: 'Да' }, { type: 'thinking', text: 'private' },
      { type: 'tool_use', input: { value: 'private' } }] },
    { kind: 'system', text: 'private' }, { kind: 'assistant', synthetic: true, blocks: [{ type: 'text', text: 'private' }] },
  ]);
  assert.deepEqual(messages, [{ role: 'user', text: 'Готово?' }, { role: 'assistant', text: 'Да' }]);
  assert.doesNotMatch(forkPrompt(messages, 'Проверь'), /private/);
  assert.ok(forkPrompt(messages, 'Проверь').endsWith('Проверь'));
});

test('chat status indicators prioritize user action, agent running, and unread reply for personal and team chats', async () => {
  const { localChatIndicator, teamChatIndicator } = await moduleOf('chatStatus');

  // Priority: waiting (yellow) > running (gray blinking) > replied (blue) > null.
  assert.equal(localChatIndicator({ status: 'requires_action', pending: 1, repliedAt: 500 }, 0, 0, false), 'waiting');
  assert.equal(localChatIndicator({ status: 'running', pending: 0 }, 1, 0, false), 'waiting', 'computer pending request requires action');
  assert.equal(localChatIndicator({ status: 'running', pending: 0, repliedAt: 500 }, 0, 0, false), 'running');
  assert.equal(localChatIndicator({ status: 'starting', pending: 0 }, 0, 0, false), 'running');
  assert.equal(localChatIndicator({ status: 'idle', pending: 0, repliedAt: 500 }, 0, 100, false), 'replied');
  assert.equal(localChatIndicator({ status: 'idle', pending: 0, repliedAt: 500 }, 0, 500, false), null, 'seen reply clears blue dot');
  assert.equal(localChatIndicator({ status: 'idle', pending: 0, repliedAt: 500 }, 0, 0, true), null, 'currently open chat shows no unread dot');
  assert.equal(localChatIndicator({ status: 'requires_action', pending: 1 }, 0, 999, true), 'waiting', 'waiting still shows even when open');

  // Team chats: own chats use local activity; teammates' chats mark newer updates until seen.
  const base = {
    activity: { local1: { status: 'running', pending: 0 }, local2: { status: 'idle', pending: 0, repliedAt: 200 } },
    computerPending: {},
    seen: { local2: 100, 'team:peer-seen': 300 },
    teamBaseline: 250,
    active: false,
  };
  assert.equal(teamChatIndicator({ id: 'shared-1', localId: 'local1', updated: 100 }, base), 'running');
  assert.equal(teamChatIndicator({ id: 'shared-2', localId: 'local2', updated: 100 }, base), 'replied');
  assert.equal(teamChatIndicator({ id: 'peer-old', updated: 200 }, base), null);
  assert.equal(teamChatIndicator({ id: 'peer-new', updated: 260 }, base), 'replied');
  assert.equal(teamChatIndicator({ id: 'peer-seen', updated: 300 }, base), null);
  assert.equal(teamChatIndicator({ id: 'peer-new', updated: 260 }, { ...base, active: true }), null);
});

test('personal sidebar groups all team chats under one collapsible team section nested by repository', async () => {
  const { arrangeSessions, groupKey, moveKey, TEAM_GROUP_KEY, teamRepoGroupKey, NO_REPO_LABEL } = await moduleOf('order');
  const make = (over: Record<string, unknown>) => ({
    id: 'id',
    cwd: '/code/AI-web',
    projectDir: '',
    title: 'Chat',
    titleSource: 'prompt',
    createdAt: 100,
    updatedAt: 100,
    prompts: 1,
    cost: 0,
    tokens: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    size: 0,
    archived: false,
    live: null,
    ...over,
  });

  const sessions = [
    make({ id: 'personal-1', cwd: '/code/AI-web', createdAt: 100 }),
    make({ id: 'personal-2', cwd: '/code/other', createdAt: 200 }),
    // Team chats created in separate worktrees must NOT create separate folders per chat.
    make({ id: 'team-wt-1', cwd: '/var/lib/ai-web/data/worktrees/chat-HmrZeU', createdAt: 300, teamChat: true, teamName: 'Alpha Team', teamRepo: { id: 'repo-ai', name: 'AI-web' } }),
    make({ id: 'team-wt-2', cwd: '/var/lib/ai-web/data/worktrees/chat-VqeH8d', createdAt: 400, teamChat: true, teamName: 'Alpha Team', teamRepo: { id: 'repo-ai', name: 'AI-web' } }),
    // Team chat created directly in the repo folder must also go under the team section, not mix into personal AI-web.
    make({ id: 'team-direct', cwd: '/code/AI-web', createdAt: 350, teamChat: true, teamName: 'Alpha Team', teamRepo: { id: 'repo-ai', name: 'AI-web' } }),
    // Second repository + chat without repository.
    make({ id: 'team-api', cwd: '/var/lib/ai-web/data/worktrees/chat-CYzWWj', createdAt: 250, teamChat: true, teamName: 'Alpha Team', teamRepo: { id: 'repo-api', name: 'API' } }),
    make({ id: 'team-norepo', cwd: '/home/dev', createdAt: 150, teamChat: true, teamName: 'Alpha Team' }),
  ];

  const groups = arrangeSessions(sessions, { groups: [], chats: {} });
  // Only 3 top-level groups: 2 personal folders + 1 team group (no chat-HmrZeU / chat-VqeH8d / chat-CYzWWj folders).
  assert.equal(groups.length, 3);
  const folders = groups.filter((g: any) => g.kind === 'folder');
  assert.deepEqual(folders.map((g: any) => g.cwd).sort(), ['/code/AI-web', '/code/other']);
  assert.deepEqual(folders.find((g: any) => g.cwd === '/code/AI-web').list.map((s: any) => s.id), ['personal-1']);

  const team = groups.find((g: any) => g.kind === 'team');
  assert.ok(team);
  assert.equal(team.key, TEAM_GROUP_KEY);
  assert.equal(team.name, 'Alpha Team');
  assert.deepEqual(
    team.repos.map((r: any) => ({ repoId: r.repoId, name: r.name, ids: r.list.map((s: any) => s.id) })),
    [
      { repoId: 'repo-ai', name: 'AI-web', ids: ['team-wt-2', 'team-direct', 'team-wt-1'] },
      { repoId: 'repo-api', name: 'API', ids: ['team-api'] },
      { repoId: '', name: NO_REPO_LABEL, ids: ['team-norepo'] },
    ],
  );

  // Drag/order keys use teamRepoGroupKey for team chats and cwd for personal chats.
  assert.equal(groupKey(sessions[0]), '/code/AI-web');
  assert.equal(groupKey(sessions[2]), teamRepoGroupKey('repo-ai'));
  assert.equal(groupKey(sessions[6]), teamRepoGroupKey(''));

  // Saved top-level group order and per-repo chat order are respected.
  const reorderedTop = moveKey(
    groups.map((g: any) => (g.kind === 'team' ? g.key : g.cwd)),
    TEAM_GROUP_KEY,
    { key: '/code/AI-web', after: true },
  );
  const ordered = arrangeSessions(sessions, {
    groups: reorderedTop,
    chats: { [teamRepoGroupKey('repo-ai')]: ['team-wt-1', 'team-wt-2', 'team-direct'] },
  });
  assert.equal(ordered[ordered.length - 1].kind, 'team');
  assert.deepEqual(
    ordered.find((g: any) => g.kind === 'team').repos[0].list.map((s: any) => s.id),
    ['team-wt-1', 'team-wt-2', 'team-direct'],
  );
});

test('a pinned Opus selection resolves to the same entry after a switch or fork', async () => {
  const { findModel, pickModel } = await moduleOf('engine');
  const { modelLabel, contextWindow } = await moduleOf('format');
  const id = 'claude-opus-5-6';
  const opus = { value: 'opus', pickerValue: id, resolvedModel: id, displayName: 'Opus 5.6' };
  const previous = { value: 'claude-opus-5-5', supportsFastMode: true };
  const models = [{ value: 'default', resolvedModel: id }, opus, previous];
  assert.equal(findModel(models, 'opus'), opus);
  assert.equal(findModel(models, opus.pickerValue), opus);
  assert.equal(pickModel(models, id, previous.value), opus);
  assert.equal(pickModel(models, previous.value, id), previous);
  assert.equal(modelLabel(id), 'Opus 5.6');
  assert.equal(contextWindow(id), 1_000_000);
});

test('Codex picker follows the server catalog, including new and unknown model IDs', async () => {
  const { codexModelLabel, EFFORT_LABELS, engineData, modelLabel } = await moduleOf('format');
  const models = [{ value: 'gpt-6.3-astra' }, { value: 'gpt-6.2-sol' }, { value: 'future-model' }];
  const boot = { codex: { models, modes: ['default'] } };
  assert.equal(engineData(boot, 'codex').models, models);
  assert.deepEqual(engineData(undefined, 'codex').models, []);

  assert.equal(codexModelLabel('gpt-6-astra', 'Astra'), 'GPT-6.0 Astra');
  assert.equal(codexModelLabel('gpt-6.1-sol', 'Sol 6.1'), 'GPT-6.1 Sol');
  assert.equal(codexModelLabel('gpt-6.2-sol', 'GPT-6.2-Sol'), 'GPT-6.2 Sol');
  assert.equal(codexModelLabel('gpt-6.3-astra', 'GPT-6.3-Astra'), 'GPT-6.3 Astra');
  assert.equal(modelLabel('gpt-6-astra'), 'GPT-6.0 Astra');
  assert.equal(modelLabel('gpt-6.3-astra-2026-12-01'), 'GPT-6.3 Astra');
  assert.equal(modelLabel('claude-opus-4-7'), 'Opus 4.7');

  assert.equal(EFFORT_LABELS.max, 'Максимальное');
  assert.equal(EFFORT_LABELS.ultra, 'Ультра');
  assert.equal(EFFORT_LABELS.persistent, 'Непрерывное');
});
