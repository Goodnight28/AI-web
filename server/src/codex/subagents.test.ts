import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AppServer } from './appserver.ts';
import { CodexSubagents } from './subagents.ts';
import { CodexSubagentRollouts } from './subagent-rollouts.ts';

test('Codex children: paginate, include descendants, reject unrelated threads, read without mutations', async () => {
  const calls: string[] = [];
  let listener: (method: string, params: any) => void = () => {};
  const thread = (id: string, parentThreadId: string, status = 'active') => ({ id, parentThreadId, agentNickname: id, model: 'gpt-test', status: { type: status }, preview: `Task ${id}`, updatedAt: 1 });
  const server = { onNotification: (f: typeof listener) => { listener = f; return () => {}; }, request: async (method: string, p: any) => {
    calls.push(method);
    if (method === 'thread/list') return p.cursor ? { data: [thread('nested', 'child'), thread('foreign', 'other')], nextCursor: null } : { data: [thread('child', 'parent')], nextCursor: 'next' };
    if (method === 'thread/read') return { thread: { ...thread(p.threadId, p.threadId === 'child' ? 'parent' : 'child', 'idle'), turns: [{ id: 'turn', status: 'completed', items: [{ type: 'agentMessage', id: 'answer', text: 'Done' }] }] } };
    throw new Error(`Mutation: ${method}`);
  } } as unknown as AppServer;
  const provider = new CodexSubagents(async () => server);
  assert.deepEqual((await provider.list('parent')).map((a) => [a.id, a.depth]), [['child', 1], ['nested', 2]]);
  assert.equal(await provider.history('parent', 'foreign'), null);
  assert.equal(await provider.history('parent', '../escape'), null);
  const h = await provider.history('parent', 'child'); assert(h);
  assert.equal((await h.window({ tail: 10 })).items[0].blocks?.[0].text, 'Done');
  listener('item/completed', { item: { type: 'subAgentActivity', agentThreadId: 'nested', kind: 'completed' } });
  assert.equal((await provider.list('parent')).find((a) => a.id === 'nested')?.status, 'completed');
  assert(calls.every((m) => ['thread/list', 'thread/read'].includes(m)));
});

test('Codex children: replacing the process discards old membership and history', async () => {
  const fake = (id: string) => ({ onNotification: () => () => {}, request: async () => ({ data: [{ id, parentThreadId: 'parent', status: { type: 'idle' } }], nextCursor: null }) }) as unknown as AppServer;
  let server = fake('first');
  const provider = new CodexSubagents(async () => server);
  assert.equal((await provider.list('parent'))[0].id, 'first');
  server = fake('second');
  assert.deepEqual((await provider.list('parent')).map((a) => a.id), ['second']);
  assert.equal(await provider.history('parent', 'first'), null);
});

test('Codex children: waiting flags are honored in list, notifications and history', async () => {
  let listener: (method: string, p: any) => void = () => {};
  const waiting = { type: 'active', activeFlags: ['waitingOnApproval'] };
  const server = { onNotification: (f: typeof listener) => { listener = f; return () => {}; }, request: async (method: string) => method === 'thread/list'
    ? { data: [{ id: 'child', parentThreadId: 'parent', status: waiting }], nextCursor: null }
    : { thread: { id: 'child', parentThreadId: 'parent', status: waiting, turns: [] } },
  } as unknown as AppServer;
  const provider = new CodexSubagents(async () => server);
  assert.equal((await provider.list('parent'))[0].status, 'waiting');
  listener('thread/status/changed', { threadId: 'child', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } });
  assert.equal((await provider.list('parent'))[0].status, 'waiting');
  await provider.history('parent', 'child');
  assert.equal((await provider.list('parent'))[0].status, 'waiting');
});

test('Codex children: discover persisted agents missing from native list and verify actual parent', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-agent-discovery-'));
  const dir = path.join(home, 'sessions', '2026', '10', '25');
  const parent = '00000000-0000-4000-8000-000000000001';
  const child = '00000000-0000-4000-8000-000000000002';
  const nested = '00000000-0000-4000-8000-000000000003';
  const foreign = '00000000-0000-4000-8000-000000000004';
  const calls: Array<{ method: string; params: any }> = [];
  try {
    await fs.mkdir(dir, { recursive: true });
    for (const [id, parent_thread_id] of [[child, parent], [nested, child], [foreign, parent]]) {
      await fs.writeFile(path.join(dir, `rollout-2026-10-25T12-00-00-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, source: { subagent: { thread_spawn: { parent_thread_id } } } } }) + '\n');
    }
    const server = { onNotification: () => () => {}, request: async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === 'thread/list') return { data: [], nextCursor: null };
      if (method === 'thread/read') return { thread: { id: params.threadId, parentThreadId: params.threadId === child ? parent : params.threadId === nested ? child : 'unrelated',
        source: { subAgent: { thread_spawn: { parent_thread_id: params.threadId === child ? parent : child } } },
        agentNickname: 'Kepler', preview: 'Review panel', status: { type: 'notLoaded' }, updatedAt: 1,
        turns: [{ id: 'turn', status: 'completed', items: [{ type: 'agentMessage', id: 'answer', text: 'Reviewed' }] }],
      } };
      throw new Error(`Mutation: ${method}`);
    } } as unknown as AppServer;
    const provider = new CodexSubagents(async () => server, new CodexSubagentRollouts(home, 0));
    assert.deepEqual((await provider.list(parent)).map(a => [a.id, a.depth, a.status]), [[child, 1, 'completed'], [nested, 2, 'completed']]);
    assert.equal(await provider.history(parent, foreign), null);
    const history = await provider.history(parent, child); assert(history);
    assert.equal((await history.window({ tail: 10 })).items[0].blocks?.[0].text, 'Reviewed');
    assert(calls.every(c => ['thread/list', 'thread/read'].includes(c.method)));
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
