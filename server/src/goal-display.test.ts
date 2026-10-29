import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goalStatusLabel, goalPatch } from '../../web/src/lib/goal.ts';

test('goal labels distinguish active, paused, blocked, completed and budget/usage stops', () => {
  const labels = ['active', 'paused', 'blocked', 'complete', 'budgetLimited', 'usageLimited'].map(goalStatusLabel);
  assert.equal(new Set(labels).size, 6);
  assert.equal(goalStatusLabel('future'), 'future');
});

test('editing goal only changes explicitly edited fields, never resumes or removes budget implicitly', () => {
  const current = { objective: 'Старая', tokenBudget: 10000, status: 'paused' };
  assert.deepEqual(goalPatch('Новая', '10000', current), { objective: 'Новая' });
  assert.deepEqual(goalPatch(' Старая ', '', current), { tokenBudget: null });
  assert.deepEqual(goalPatch('Новая', '', null), { objective: 'Новая', status: 'active' });
  for (const b of ['0', '-2', '1.5', 'x', '1e99']) assert.throws(() => goalPatch('Новая', b, null));
  assert.throws(() => goalPatch('  ', '', null));
});
