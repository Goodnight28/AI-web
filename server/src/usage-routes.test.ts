import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerUsageRoutes } from './usage-routes.ts';
import type { AppServer } from './codex/appserver.ts';

test('Codex usage on cold start waits for startup and a complete scan, and Claude stays independent', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let started = false;
  let loaded = false;
  let claudeRefreshes = 0;
  const calls: string[] = [];
  const u = { cost: 12, input: 600, output: 70, cacheRead: 400, cacheWrite: 0 };
  const limits = { secondary: { usedPercent: 42, windowMinutes: 10080 } };
  registerUsageRoutes(app, {
    catalog: { refresh: async () => { claudeRefreshes++; }, usageRows: () => [], get: () => undefined },
    codexCatalog: {
      refresh: async () => {
        calls.push('scan');
        assert.equal(started, true, 'start Codex before reading its catalog');
        await new Promise(r => setTimeout(r, 5));
        loaded = true;
      },
      usageRows: () => loaded ? [{ id: 'chat', cwd: '/project', hour: new Date().toISOString().slice(0, 13), model: 'codex-model', u, estimated: true }] : [],
      get: () => ({ title: 'Test chat', cwd: '/project', updatedAt: Date.now() }),
    },
    codexHost: { installed: () => true, ensure: async () => { calls.push('start'); started = true; return {} as AppServer; } },
    codexAccount: { rateLimits: async () => limits, consumeResetCredit: async () => ({ outcome: 'noCredit' as const, limits: null }) },
  });
  const codex = await app.inject('/api/usage?engine=codex&days=7&tz=UTC');
  assert.equal(codex.statusCode, 200);
  assert.equal(codex.json().total.cost, 12);
  assert.deepEqual(calls, ['start', 'scan']);
  assert.equal(codex.json().rateLimits, null);
  assert.deepEqual(codex.json().codexLimits, limits);
  assert.equal(claudeRefreshes, 0);
  const claude = await app.inject('/api/usage?days=7&tz=UTC');
  assert.equal(claude.statusCode, 200);
  assert.equal(claude.json().total.cost, 0);
  assert.equal(claude.json().codexLimits, undefined);
  assert.equal(claudeRefreshes, 1);
  assert.deepEqual(calls, ['start', 'scan']);
});

test('сброс Codex: без ключа подтверждения запрос отклоняется, с ним передаётся выбранный сброс', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const calls: { creditId: string | null; key: string }[] = [];
  const limits = { resetCredits: { availableCount: 1, credits: [] } };
  registerUsageRoutes(app, {
    catalog: { refresh: async () => {}, usageRows: () => [], get: () => undefined },
    codexCatalog: { refresh: async () => {}, usageRows: () => [], get: () => undefined },
    codexHost: { installed: () => true, ensure: async () => ({} as AppServer) },
    codexAccount: {
      rateLimits: async () => limits,
      consumeResetCredit: async (creditId, key) => {
        calls.push({ creditId, key });
        return { outcome: 'reset', limits };
      },
    },
  });
  assert.equal((await app.inject({ method: 'POST', url: '/api/codex/reset', payload: { creditId: 'reset-1' } })).statusCode, 400);
  assert.deepEqual(calls, []);
  const key = '8ae96ff3-3425-4f4c-8772-b6fd61502868';
  const response = await app.inject({ method: 'POST', url: '/api/codex/reset', payload: { creditId: 'reset-1', idempotencyKey: key } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { outcome: 'reset', limits });
  assert.deepEqual(calls, [{ creditId: 'reset-1', key }]);
});
