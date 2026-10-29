import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type { AppServer } from './appserver.ts';
import { registerCodexContextRoutes } from './context.ts';

function setup(initial: number | null = null, fail = false) {
  let window = initial;
  const calls: { method: string; params: any }[] = [];
  const srv = { request: async (method: string, params: any) => {
    calls.push({ method, params });
    if (fail) throw new Error('private config path');
    if (method === 'config/read') return { config: { model_context_window: window } };
    if (method === 'config/batchWrite') { window = params.edits[0].value; return { status: 'ok' }; }
    throw new Error(`unexpected ${method}`);
  } } as unknown as Pick<AppServer, 'request'>;
  const app = Fastify();
  registerCodexContextRoutes(app, async () => srv);
  return { app, calls };
}

test('context: reads the saved Codex window', async () => {
  for (const [value, enabled] of [[null, false], [272000, false], [1000000, true]] as const) {
    const { app } = setup(value);
    try {
      const r = await app.inject('/api/codex/context');
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.json(), { enabled });
    } finally { await app.close(); }
  }
});

test('context: on writes 1M and compaction together; off removes both overrides', async () => {
  const { app, calls } = setup();
  try {
    for (const enabled of [true, false]) {
      const r = await app.inject({ method: 'POST', url: '/api/codex/context', payload: { enabled } });
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.json(), { enabled });
      assert.deepEqual(calls.filter((c) => c.method === 'config/batchWrite').at(-1)?.params, {
        edits: [
          { keyPath: 'model_context_window', value: enabled ? 1000000 : null, mergeStrategy: 'replace' },
          { keyPath: 'model_auto_compact_token_limit', value: enabled ? 900000 : null, mergeStrategy: 'replace' },
        ],
        reloadUserConfig: true,
      });
      assert.deepEqual((await app.inject('/api/codex/context')).json(), { enabled });
    }
  } finally { await app.close(); }
});

test('context: invalid values do not reach Codex; failures do not expose paths', async () => {
  const { app, calls } = setup(null, true);
  try {
    const bad = await app.inject({ method: 'POST', url: '/api/codex/context', payload: { enabled: 'yes' } });
    assert.equal(bad.statusCode, 400);
    assert.equal(calls.length, 0);
    const r = await app.inject({ method: 'POST', url: '/api/codex/context', payload: { enabled: true } });
    assert.equal(r.statusCode, 503);
    assert.equal(r.body.includes('private config path'), false);
  } finally { await app.close(); }
});
