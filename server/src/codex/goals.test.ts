import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { parseGoalUpdate, registerGoalRoutes } from './goals.ts';
import { CodexRunner } from './runner.ts';
import type { AppServer } from './appserver.ts';

const id = '11111111-1111-4111-8111-111111111111';
const goal = { threadId: id, objective: 'Проверить вход', status: 'active' as const, tokenBudget: null, tokensUsed: 150, timeUsedSeconds: 12, createdAt: 1, updatedAt: 2 };

function rig() {
  const calls: { method: string; params: any }[] = [];
  let notify: (m: string, p: any) => void = () => {};
  let value: any = goal;
  let handler: ((method: string, params: any) => Promise<any>) | undefined;
  const server = {
    request: async (method: string, params: any) => {
      calls.push({ method, params });
      if (handler) return handler(method, params);
      if (method === 'thread/goal/clear') value = null;
      if (method === 'thread/goal/set') value = { ...value, ...params };
      return { goal: value };
    },
    onNotification: (fn: typeof notify) => { notify = fn; return () => {}; },
    onExit: () => () => {},
  } as unknown as AppServer;
  const events: any[] = [];
  const runner = new CodexRunner({ sessionId: id, cwd: '/tmp', settings: {}, config: {} as any, server, emit: (_id, e) => events.push(structuredClone(e)), onExit: () => {} });
  return { runner, calls, events, note: (method: string, data: object) => notify(method, { threadId: id, ...data }), respond: (fn: NonNullable<typeof handler>) => { handler = fn; } };
}

test('goal validation: only explicit known mutations; nonempty objective and positive integer budget', () => {
  assert.deepEqual(parseGoalUpdate({ objective: '  Проверить вход  ', tokenBudget: null }), { objective: 'Проверить вход', tokenBudget: null });
  assert.deepEqual(parseGoalUpdate({ status: 'paused' }), { status: 'paused' });
  for (const body of [{}, null, [], { objective: ' ' }, { objective: 4 }, { objective: 'a'.repeat(16001) }, { status: 'complete' }, { status: 'budgetLimited' }, { tokenBudget: 0 }, { tokenBudget: -1 }, { tokenBudget: 1.5 }, { tokenBudget: '10' }, { origin: 'automatic' }]) {
    assert.throws(() => parseGoalUpdate(body), JSON.stringify(body));
  }
});

test('goal runner: GET does not resume/start work, mutation resumes and uses user provenance', async () => {
  const r = rig();
  assert.deepEqual(await r.runner.getGoal(), goal);
  assert.deepEqual(r.calls.map(c => c.method), ['thread/goal/get']);
  await r.runner.setGoal({ objective: 'Новая цель' });
  assert.deepEqual(r.calls.map(c => c.method), ['thread/goal/get', 'thread/resume', 'thread/goal/set']);
  assert.deepEqual(r.calls.at(-1)?.params, { threadId: id, objective: 'Новая цель', origin: 'user' });
  assert.equal(r.runner.hasBackgroundWork, true);
  await r.runner.setGoal({ status: 'paused' });
  assert.equal(r.runner.hasBackgroundWork, false);
  await r.runner.clearGoal();
  assert.equal(r.runner.state.goal, null);
  assert.deepEqual(r.calls.at(-1)?.params, { threadId: id, origin: 'user' });
});

test('goal runner: notifications win over stale reads and update status/accounting/clear', async () => {
  const r = rig();
  let resolve!: (v: any) => void;
  r.respond(() => new Promise(done => { resolve = done; }));
  const read = r.runner.getGoal();
  await Promise.resolve();
  r.note('thread/goal/updated', { goal: { ...goal, tokensUsed: 900, status: 'blocked' } });
  resolve({ goal });
  assert.equal((await read)?.tokensUsed, 900);
  assert.equal(r.runner.state.goal?.status, 'blocked');
  r.note('thread/goal/cleared', {});
  assert.equal(r.runner.state.goal, null);
  assert.equal(r.events.at(-1)?.state.goal, null);
});

test('goal routes: validate id/body before effects, preserve errors without exposing provider detail', async () => {
  const app = Fastify();
  const calls: any[] = [];
  registerGoalRoutes(app, {
    read: async () => goal,
    update: async (threadId, patch) => { calls.push({ threadId, patch }); return { ...goal, ...patch }; },
    clear: async () => { throw new Error('secret provider detail'); },
  });
  try {
    assert.deepEqual((await app.inject(`/api/sessions/${id}/goal`)).json(), { goal });
    assert.equal((await app.inject({ method: 'POST', url: `/api/sessions/${id}/goal`, payload: { status: 'paused' } })).statusCode, 200);
    assert.deepEqual(calls, [{ threadId: id, patch: { status: 'paused' } }]);
    for (const [url, payload] of [[`/api/sessions/${id}/goal`, { objective: '' }], ['/api/sessions/bad/goal', { status: 'active' }]] as const) {
      assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 400);
    }
    assert.equal(calls.length, 1);
    const fail = await app.inject({ method: 'DELETE', url: `/api/sessions/${id}/goal` });
    assert.equal(fail.statusCode, 503);
    assert.equal(fail.body.includes('secret'), false);
  } finally { await app.close(); }
});
