import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Config } from './config.ts';
import { activeBackgroundTasks, Runner, RunnerManager, type RunnerStatus } from './runner.ts';

const HOUR = 3600_000;

/** A runner as the manager sees it; the real one needs a CLI process. */
function fake(id: string, opts: { busy?: boolean; background?: boolean; queue?: boolean; idleFor?: number } = {}) {
  return {
    sessionId: id,
    busy: opts.busy ?? false,
    hasBackgroundWork: opts.background ?? false,
    hasQueue: opts.queue ?? false,
    state: { pending: [] },
    lastActivity: Date.now() - (opts.idleFor ?? 0),
    closed: false,
    close() {
      this.closed = true;
    },
  };
}

function manager(maxRunners: number, ...runners: ReturnType<typeof fake>[]) {
  const m = new RunnerManager(() => ({ maxRunners, runnerIdleMinutes: 30 }) as Config, () => {}, () => {});
  for (const r of runners) (m as any).runners.set(r.sessionId, r);
  return m;
}

test('only non-ambient background tasks count as work', () => {
  assert.equal(activeBackgroundTasks(undefined), 0);
  assert.equal(
    activeBackgroundTasks([
      { task_id: 'e2e', task_type: 'local_bash', description: 'npm test' },
      { task_id: 'watch', task_type: 'monitor', description: 'live updates', ambient: true },
    ]),
    1,
  );
});

test('a chat waiting on a background command is not closed for being idle', () => {
  const waiting = fake('waiting', { background: true, idleFor: 2 * HOUR });
  const quiet = fake('quiet', { idleFor: 2 * HOUR });
  const m = manager(8, waiting, quiet);
  (m as any).reapIdle();
  assert.equal(waiting.closed, false);
  assert.equal(quiet.closed, true);
  assert.deepEqual(m.all().map((r) => r.sessionId), ['waiting']);
});

test('a chat waiting on a background command does not give its slot to a new chat', () => {
  const waiting = fake('waiting', { background: true, idleFor: HOUR });
  const m = manager(1, waiting);
  assert.equal(m.hasRoom(), false);
  assert.throws(() => (m as any).makeRoom(), /активных сессий/);
  assert.equal(waiting.closed, false);

  const quiet = fake('quiet', { idleFor: HOUR });
  const n = manager(2, fake('waiting', { background: true, idleFor: 2 * HOUR }), quiet);
  assert.equal(n.hasRoom(), true);
  (n as any).makeRoom();
  assert.equal(quiet.closed, true);
});

test('a chat with waiting messages is not closed for being idle and keeps its slot', () => {
  const held = fake('held', { queue: true, idleFor: 2 * HOUR });
  const quiet = fake('quiet', { idleFor: 2 * HOUR });
  const m = manager(8, held, quiet);
  (m as any).reapIdle();
  assert.equal(held.closed, false);
  assert.equal(quiet.closed, true);

  const n = manager(1, fake('held', { queue: true, idleFor: HOUR }));
  assert.equal(n.hasRoom(), false);
  assert.throws(() => (n as any).makeRoom(), /активных сессий/);
});

/** A runner without its CLI process: only the message plumbing. */
function bare(status: RunnerStatus) {
  const pushed: any[] = [];
  const r: Runner = Object.assign(Object.create(Runner.prototype), {
    sessionId: 's',
    input: { push: (m: unknown) => pushed.push(m) },
    emit: () => {},
    streamQueue: [],
    flushTimer: null,
    waiting: [],
    compactCommands: [],
    queueHeld: false,
    pendingMap: new Map(),
    q: { interrupt: async () => {} },
    state: { status, inflight: [], queued: [], pending: [], stream: null },
  });
  const drain = () => (r as any).drainQueue();
  const setStatus = (st: RunnerStatus) => (r as any).setStatus(st);
  const texts = () => pushed.map((m) => m.message.content);
  return { r, texts, drain, setStatus };
}

test('a message queued mid-turn waits for the turn to end, then goes alone', () => {
  const { r, texts, drain, setStatus } = bare('running');
  r.enqueue('first', '00000000-0000-4000-8000-000000000001');
  r.enqueue('second', '00000000-0000-4000-8000-000000000002');
  assert.deepEqual(texts(), []);
  assert.deepEqual(r.state.queued.map((m) => m.text), ['first', 'second']);
  assert.equal(r.hasQueue, true);

  setStatus('idle');
  drain();
  assert.deepEqual(texts(), ['first']);
  assert.equal(r.state.status, 'running');
  assert.deepEqual(r.state.queued.map((m) => m.text), ['second']);
  assert.deepEqual(r.state.inflight.map((m) => m.text), ['first']);

  drain(); // still running: the second one keeps waiting
  assert.deepEqual(texts(), ['first']);
  setStatus('idle');
  drain();
  assert.deepEqual(texts(), ['first', 'second']);
  assert.equal(r.hasQueue, false);
});

test('queueing in an idle chat just sends', () => {
  const { r, texts, drain, setStatus } = bare('idle');
  r.enqueue('now');
  assert.deepEqual(texts(), ['now']);
  assert.equal(r.hasQueue, false);
});

test('stop holds the queue; sending something else releases it', async () => {
  const { r, texts, drain, setStatus } = bare('running');
  r.enqueue('later', '00000000-0000-4000-8000-000000000001');
  await r.interrupt();
  setStatus('idle');
  drain();
  assert.deepEqual(texts(), []);
  assert.equal(r.hasQueue, true);

  r.send('something else');
  setStatus('idle');
  drain();
  assert.deepEqual(texts(), ['something else', 'later']);
});

test('enqueueing on a paused queue appends in order without jumping ahead; clearQueue and restoreQueue work', async () => {
  const { r, texts, drain, setStatus } = bare('running');
  r.enqueue('first', '00000000-0000-4000-8000-000000000001');
  r.enqueue('second', '00000000-0000-4000-8000-000000000002');
  await r.interrupt();
  setStatus('idle');
  drain();
  assert.deepEqual(texts(), []);

  // Explicitly enqueueing while paused must append behind 'first' and 'second', keeping the pause.
  r.enqueue('third', '00000000-0000-4000-8000-000000000003');
  assert.deepEqual(texts(), []);
  assert.deepEqual(r.state.queued.map((m) => m.text), ['first', 'second', 'third']);

  const snapshot = r.queuedEntries();
  assert.equal(snapshot.length, 3);
  assert.equal(r.clearQueue(), true);
  assert.equal(r.hasQueue, false);
  assert.equal(r.clearQueue(), false);

  r.restoreQueue(snapshot);
  assert.deepEqual(r.state.queued.map((m) => m.text), ['first', 'second', 'third']);
  drain();
  assert.deepEqual(texts(), [], 'restored queue starts paused');

  assert.equal(r.sendQueued('00000000-0000-4000-8000-000000000001'), true);
  setStatus('idle');
  drain();
  setStatus('idle');
  drain();
  assert.deepEqual(texts(), ['first', 'second', 'third']);
});

test('a queued message can be sent at once or dropped', () => {
  const { r, texts, drain, setStatus } = bare('running');
  r.enqueue('a', '00000000-0000-4000-8000-000000000001');
  r.enqueue('b', '00000000-0000-4000-8000-000000000002');
  assert.equal(r.cancelQueued('00000000-0000-4000-8000-000000000001'), true);
  assert.equal(r.cancelQueued('00000000-0000-4000-8000-000000000001'), false);
  assert.equal(r.sendQueued('00000000-0000-4000-8000-000000000002'), true);
  assert.deepEqual(texts(), ['b']);
  assert.equal(r.hasQueue, false);
});

test('start picks the factory by engine, Claude by default', () => {
  const made: string[] = [];
  const factory = (engine: string) => (o: any) => (made.push(`${engine}:${o.sessionId}:${o.engine}`), fake(o.sessionId) as any);
  const m = new RunnerManager(() => ({ maxRunners: 8, runnerIdleMinutes: 30 }) as Config, () => {}, () => {}, {
    claude: factory('claude'),
    codex: factory('codex'),
  });
  const base = { cwd: '/tmp', settings: {} };
  m.start({ ...base, sessionId: 'a' });
  m.start({ ...base, sessionId: 'b', engine: 'codex' });
  m.start({ ...base, sessionId: 'b', engine: 'codex' });
  assert.deepEqual(made, ['claude:a:undefined', 'codex:b:undefined']);
  assert.deepEqual(m.all().map((r) => r.sessionId), ['a', 'b']);
});

test('start without a Codex factory fails and takes no slot', () => {
  const m = manager(1);
  assert.throws(() => m.start({ sessionId: 'x', cwd: '/tmp', settings: {}, engine: 'codex' }), /Движок Codex не настроен/);
  assert.equal(m.all().length, 0);
});

test('manual compaction acknowledges its command while background work keeps the chat running', () => {
  const { r } = bare('running');
  r.send('/compact preserve the task list', 'compact');
  r.send('next question', 'next');
  (r as any).handle({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 1000 } });
  assert.deepEqual(r.state.inflight.map(m => m.uuid), ['compact', 'next'], 'automatic compaction cannot consume a waiting manual command');
  (r as any).handle({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1000 }, parent_tool_use_id: 'agent' });
  assert.deepEqual(r.state.inflight.map(m => m.uuid), ['compact', 'next'], 'subagent compaction cannot consume main-thread input');
  (r as any).handle({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1000 } });
  assert.deepEqual(r.state.inflight.map(m => m.uuid), ['next']);
  assert.equal(r.state.status, 'running');
});

test('a turn result acknowledges messages consumed after its initial reply without clearing later sends', () => {
  const { r } = bare('running');
  (r as any).sawStateEvents = true;
  r.send('first', 'first');
  r.send('folded mid-turn', 'folded');
  r.send('not consumed yet', 'later');
  (r as any).handle({ type: 'assistant', message: { model: 'test' }, user_message_uuid: 'first' });
  assert.deepEqual(r.state.inflight.map(m => m.uuid), ['folded', 'later']);
  (r as any).handle({ type: 'result', subtype: 'success', user_message_uuid: 'first', user_message_uuids: ['first', 'folded'], result: 'done' });
  assert.deepEqual(r.state.inflight.map(m => m.uuid), ['later']);
  assert.equal(r.state.status, 'running');
});

test('the CLI replay receipt acknowledges the exact user send without waiting for a reply', () => {
  const { r } = bare('running');
  r.send('first', 'first');
  r.send('later', 'later');
  (r as any).handle({ type: 'user', uuid: 'first', isReplay: true, message: { content: 'first' }, parent_tool_use_id: 'agent' });
  assert.deepEqual(r.state.inflight.map(m => m.uuid), ['first', 'later']);
  (r as any).handle({ type: 'user', uuid: 'first', isReplay: true, message: { content: 'first' }, parent_tool_use_id: null });
  assert.deepEqual(r.state.inflight.map(m => m.uuid), ['later']);
});

test('each manual boundary settles only its own compact command, including after an early receipt', () => {
  for (const acknowledgedEarly of [false, true]) {
    const { r } = bare('running');
    r.send('/compact first', 'compact-1');
    r.send('/compact second', 'compact-2');
    r.send([{ type: 'text', text: '/compact' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'test' } }] as any, 'image');
    if (acknowledgedEarly) (r as any).handle({ type: 'user', uuid: 'compact-1', isReplay: true, parent_tool_use_id: null });
    (r as any).handle({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
    assert.deepEqual(r.state.inflight.map(m => m.uuid), ['compact-2', 'image']);
    (r as any).handle({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
    assert.deepEqual(r.state.inflight.map(m => m.uuid), ['image'], 'a literal prompt with images is not a slash command');
  }
});

test('a failed compact without a boundary cannot consume the next successful compact', () => {
  const { r } = bare('running');
  (r as any).sawStateEvents = true;
  r.send('/compact first', 'failed');
  (r as any).handle({ type: 'result', subtype: 'error_during_execution', is_error: true, user_message_uuid: 'failed' });
  r.send('/compact second', 'second');
  (r as any).handle({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
  assert.deepEqual(r.state.inflight, []);
});

test('Claude stream events carry thinking text and tool_use itemId with inputJson flag', () => {
  const emitted: any[] = [];
  const { r } = bare('running');
  (r as any).emit = (_id: string, event: any) => emitted.push(event);
  (r as any).handle({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1', model: 'claude-sonnet' } } });
  (r as any).handle({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } });
  (r as any).handle({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking files' } } });
  (r as any).handle({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_123', name: 'Bash' } } });
  (r as any).handle({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } } });
  const snap = r.snapshot();
  assert.deepEqual(snap.stream?.blocks, [
    { i: 0, type: 'thinking', name: undefined, text: 'Checking files' },
    { i: 1, itemId: 'toolu_123', type: 'tool_use', name: 'Bash', text: '{"command":"ls"}', inputJson: true },
  ]);
  const streamEvents = emitted.filter((e) => e.type === 'stream').flatMap((e) => e.events);
  assert.ok(streamEvents.some((e) => e.k === 'block' && e.itemId === 'toolu_123' && e.inputJson === true));
});
