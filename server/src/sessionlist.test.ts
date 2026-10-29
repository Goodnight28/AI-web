import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildListItems, diffItems, engineFor } from './sessionlist.ts';
import type { SessionSummary } from './transcripts.ts';

const sum = (id: string, updatedAt: number, engine?: 'codex'): SessionSummary => ({
  id, engine, cwd: '/x', projectDir: '/x', title: id, titleSource: 'custom', createdAt: 0, updatedAt, prompts: 0, cost: 0,
  tokens: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, size: 0,
});

test('engineFor: запись в состоянии главнее, затем каталог Codex, иначе claude', () => {
  assert.equal(engineFor({}, 'a', false), 'claude');
  assert.equal(engineFor({}, 'a', true), 'codex');
  assert.equal(engineFor({ a: 'claude' }, 'a', true), 'claude');
  assert.equal(engineFor({ a: 'codex' }, 'a', false), 'codex');
});

test('buildListItems: engine у всех, сортировка по updatedAt, archived, live только у Claude', () => {
  const items = buildListItems(
    [sum('c1', 5), sum('c2', 1)],
    [sum('x1', 3, 'codex'), sum('x2', 9, 'codex')],
    { c1: 100, x1: 100 },
    (id) => (id === 'c2' ? { pid: 7 } : null),
  );
  assert.deepEqual(items.map((i) => [i.id, i.engine, i.archived, i.live]), [
    ['x2', 'codex', false, null], ['c1', 'claude', true, null], ['x1', 'codex', true, null], ['c2', 'claude', false, { pid: 7 }],
  ]);
});

test('diffItems: upsert изменившихся, removed пропавших, без изменений — пусто', () => {
  const a = buildListItems([sum('a', 1), sum('b', 2)], [sum('x', 3, 'codex')], {}, () => null);
  const first = diffItems(new Map(), a);
  assert.equal(first.upserts.length, 3);
  assert.deepEqual(diffItems(first.next, a).upserts, []);
  const b = buildListItems([sum('a', 1)], [sum('x', 4, 'codex')], {}, () => null);
  const d = diffItems(first.next, b);
  assert.deepEqual([d.upserts.map((i) => i.id), d.removed], [['x'], ['b']]);
});
