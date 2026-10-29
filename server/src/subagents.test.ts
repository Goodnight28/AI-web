import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerSubagentRoutes } from './subagents.ts';
import type { HistoryIndex } from './transcripts.ts';

test('parent-scoped subagent routes expose history/details/images but no control actions', async () => {
  const app = Fastify(); const parent = '11111111-1111-4111-8111-111111111111';
  const calls: string[] = [];
  const index = { window: async () => ({ total: 1, epoch: 0, start: 0, items: [{ uuid: 'answer' }], toolResults: {} }),
    fullEntry: async () => ({ uuid: 'answer', text: 'Full' }), readToolResults: async () => ({ tool: { text: 'Result' } }),
    image: async () => ({ mediaType: 'image/png', data: Buffer.from('png') }),
  } as unknown as HistoryIndex;
  const provider = { list: async () => [], history: async (id: string, child: string) => { calls.push(child); return id === parent && child === 'owned' ? index : null; } };
  registerSubagentRoutes(app, { engineOf: () => 'claude', claude: provider, codex: provider });
  const base = `/api/sessions/${parent}/subagents`;
  try {
    assert.equal((await app.inject(`${base}/owned/messages`)).json().items[0].uuid, 'answer');
    assert.equal((await app.inject(`${base}/owned/entry/answer`)).json().text, 'Full');
    assert.equal((await app.inject(`${base}/owned/tool-result/tool`)).json().text, 'Result');
    assert.equal((await app.inject(`${base}/owned/image/answer/0`)).headers['content-type'], 'image/png');
    assert.equal((await app.inject(`${base}/foreign/messages`)).statusCode, 404);
    const count = calls.length;
    assert.equal((await app.inject(`${base}/..%2Fescape/messages`)).statusCode, 400);
    assert.equal(calls.length, count);
    assert.equal((await app.inject(`${base}/owned/messages?before=NaN`)).statusCode, 400);
    for (const action of ['send', 'interrupt', 'settings']) assert.equal((await app.inject({ method: 'POST', url: `${base}/owned/${action}`, payload: {} })).statusCode, 404);
  } finally { await app.close(); }
});
