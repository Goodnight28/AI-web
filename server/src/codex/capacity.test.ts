import { test } from 'node:test';
import assert from 'node:assert/strict';
import { savedCapacityTurnId } from './capacity.ts';
import type { AppServer } from './appserver.ts';

test('cold continuation checks the latest persisted terminal turn, including empty successful turns', async () => {
  const failed = { id: 'failed', status: 'failed', error: { codexErrorInfo: 'serverOverloaded' }, items: [] };
  for (const [turns, expected] of [
    [[failed], 'failed'],
    [[failed, { id: 'success', status: 'completed', items: [] }], undefined],
    [[failed, { id: 'other-error', status: 'failed', error: { codexErrorInfo: 'unauthorized' }, items: [] }], undefined],
    [[failed, { id: 'active', status: 'inProgress', items: [] }], undefined],
    [[], undefined],
  ] as const) {
    const server = { request: async (method: string, params: unknown) => {
      assert.equal(method, 'thread/read');
      assert.deepEqual(params, { threadId: 'thread', includeTurns: true });
      return { thread: { turns } };
    } } as unknown as Pick<AppServer, 'request'>;
    assert.equal(await savedCapacityTurnId(server, 'thread'), expected);
  }
});
