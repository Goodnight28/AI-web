import test from 'node:test';
import assert from 'node:assert/strict';
import { ArchiveCleanup, detachIdleCodexThread } from './archive-cleanup.ts';

test('refreshing a chat for its first Mac detaches only the requested idle Codex thread', async () => {
  for (const status of ['active', 'ephemeral', 'goal', 'becameBusy', 'notLoaded', 'idle']) {
    const calls: string[] = [];
    const server = { request: async (method: string, params: any) => {
      assert.equal(params.threadId, 'chosen');
      calls.push(method);
      if (method === 'thread/read') return { thread: { ephemeral: status === 'ephemeral',
        status: { type: ['active', 'notLoaded'].includes(status) ? status : 'idle' } } };
      if (method === 'thread/goal/get') return { goal: status === 'goal' ? { status: 'active' } : null };
      assert.equal(method, 'thread/unsubscribe');
      return { status: 'unsubscribed' };
    } };
    const detached = await detachIdleCodexThread(server, 'chosen', () => {
      if (status === 'becameBusy') return false;
      calls.push('close');
      return true;
    });
    assert.equal(detached, status === 'idle' || status === 'notLoaded');
    assert.equal(calls.includes('close'), detached);
    assert.equal(calls.includes('thread/unsubscribe'), status === 'idle');
  }
});

test('archived idle Codex chat is closed and unsubscribed, without deleting its history', async () => {
  const calls: string[] = [];
  let runner: any = { engine: 'codex', busy: false, hasBackgroundWork: false, hasQueue: false, state: { pending: [], compacting: false }, close() { calls.push('close'); runner = undefined; } };
  const server = { request: async (method: string) => { calls.push(method); return method === 'thread/read' ? { thread: { status: { type: 'idle' } } } : method === 'thread/goal/get' ? { goal: null } : {}; } };
  const cleanup = new ArchiveCleanup({ archived: () => true, runner: () => runner, isCodex: () => true, server: () => server });
  await cleanup.clean('id');
  assert.deepEqual(calls, ['thread/read', 'thread/goal/get', 'close', 'thread/unsubscribe']);
});

test('busy chats and active goals are left alone', async () => {
  const calls: string[] = [];
  const runner: any = { engine: 'codex', busy: true, hasBackgroundWork: false, hasQueue: false, state: { pending: [], compacting: false }, close() { calls.push('close'); } };
  const cleanup = new ArchiveCleanup({ archived: () => true, runner: () => runner, isCodex: () => true, server: () => ({ request: async (method: string) => { calls.push(method); return {}; } }) });
  await cleanup.clean('id');
  assert.deepEqual(calls, []);
  runner.busy = false;
  runner.hasBackgroundWork = true;
  await cleanup.clean('id');
  assert.deepEqual(calls, []);
});

test('an already archived loaded chat is unsubscribed only if idle and without active goal', async () => {
  const calls: string[] = [];
  let activeGoal = true;
  const server = { request: async (method: string) => { calls.push(method); return method === 'thread/read' ? { thread: { status: { type: 'idle' } } } : method === 'thread/goal/get' ? { goal: activeGoal ? { status: 'active' } : null } : {}; } };
  const cleanup = new ArchiveCleanup({ archived: () => true, runner: () => undefined, isCodex: () => true, server: () => server });
  await cleanup.clean('id');
  assert.ok(!calls.includes('thread/unsubscribe'));
  activeGoal = false;
  await cleanup.clean('id');
  assert.ok(calls.includes('thread/unsubscribe'));
});

test('restoration during inspection cancels cleanup', async () => {
  let archived = true;
  const calls: string[] = [];
  const cleanup = new ArchiveCleanup({ archived: () => archived, runner: () => undefined, isCodex: () => true, server: () => ({ request: async (method: string) => { calls.push(method); if (method === 'thread/read') { archived = false; return { thread: { status: { type: 'idle' } } }; } return { goal: null }; } }) });
  await cleanup.clean('id');
  assert.ok(!calls.includes('thread/unsubscribe'));
});

test('a detached chat is not repeatedly inspected while Codex waits to unload it', async () => {
  const calls: string[] = [];
  const server = { request: async (method: string) => { calls.push(method); return method === 'thread/read' ? { thread: { status: { type: 'idle' } } } : method === 'thread/goal/get' ? { goal: null } : {}; } };
  const cleanup = new ArchiveCleanup({ archived: () => true, runner: () => undefined, isCodex: () => true, server: () => server });
  await cleanup.clean('id');
  await cleanup.clean('id');
  assert.deepEqual(calls, ['thread/read', 'thread/goal/get', 'thread/unsubscribe']);
  cleanup.forget('id');
  await cleanup.clean('id');
  assert.equal(calls.filter((m) => m === 'thread/unsubscribe').length, 2);
});

test('queued messages and pending permissions prevent cleanup', async () => {
  const calls: string[] = [];
  const runner: any = { engine: 'codex', busy: false, hasBackgroundWork: false, hasQueue: true, state: { pending: [], compacting: false }, close() { calls.push('close'); } };
  const cleanup = new ArchiveCleanup({ archived: () => true, runner: () => runner, isCodex: () => true, server: () => ({ request: async () => { calls.push('request'); return {}; } }) });
  await cleanup.clean('id');
  runner.hasQueue = false;
  runner.state.pending.push({});
  await cleanup.clean('id');
  assert.deepEqual(calls, []);
});
