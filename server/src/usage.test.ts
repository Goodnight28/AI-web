import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usageReport } from './usage.ts';

test('reports filter activity by date, group in the requested timezone, and keep provider limits separate', (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-10-25T12:00:00Z'));
  const u = { cost: 1, input: 600, output: 70, cacheRead: 400, cacheWrite: 0 };
  const source = {
    usageRows: () => [
      { id: 'chat', cwd: '/project', hour: '2026-10-24T23', model: 'model-a', u, estimated: true },
      { id: 'chat', cwd: '/project', hour: '2026-10-25T00', model: 'model-b', u, estimated: true },
      { id: 'old', cwd: '/project', hour: '2026-09-01T10', model: 'model-a', u, estimated: true },
    ],
    get: (id: string) => ({ title: id === 'chat' ? 'Test chat' : id, cwd: '/project', updatedAt: Date.now() }),
  };
  const r = usageReport(source, 7, 'Asia/Tokyo', null);
  assert.equal(r.sessionCount, 1);
  assert.equal(r.total.cost, 2);
  assert.equal(r.byDay.length, 7);
  assert.equal(r.byDay.at(-1)!.day, '2026-10-25');
  assert.equal(r.byDay.at(-1)!.u.cost, 2);
  assert.deepEqual(r.byDay.at(-1)!.models, { 'model-a': 1, 'model-b': 1 });
  assert.equal(r.byModel.length, 2);
  assert.equal(r.byProject[0].u.cost, 2);
  assert.equal(r.sessions[0].title, 'Test chat');
  assert.equal(r.rateLimits, null);
  assert.equal(usageReport(source, 7, 'invalid', null).tz, 'UTC');
});
