import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelPicker, type BotChoice } from './team/models.ts';

test('model picker pages through local choices, supports no effort, resets and rejects stale buttons', async () => {
  const picker = new ModelPicker();
  const choices: BotChoice[] = [];
  const models = Array.from({ length: 10 }, (_, i) => ({ value: 'local-' + i }));
  const show = (token?: string) => picker.show('codex', {}, async () => models, choice => choices.push(choice), token);
  const first = await show();
  const next = await show(first.rows!.at(-2)![0].callback_data);
  assert.equal(next.rows![0][0].text, 'local-8');
  await show(next.rows![0][0].callback_data);
  assert.deepEqual(choices, [{ model: 'local-8' }]);
  assert.match((await show(first.rows![0][0].callback_data)).text, /устарело/);
  const reset = (await show()).rows!.at(-1)![0];
  await show(reset.callback_data);
  assert.deepEqual(choices, [{ model: 'local-8' }, {}]);
  const stale = (await show()).rows![0][0];
  picker.reset();
  await show(stale.callback_data);
  assert.equal(choices.length, 2);
});

test('unsupported effort is never sent and an expired menu cannot change a choice', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const picker = new ModelPicker();
  const menu = (token?: string) => picker.show('gemini', {}, async () => [
    { value: 'test', supportedEffortLevels: ['low', 'high'] },
  ], () => assert.fail('must not change'), token);
  const first = await menu();
  const levels = await menu(first.rows![0][0].callback_data);
  assert.deepEqual(levels.rows!.map(row => row[0].text), ['Низкое', 'Высокое', 'По умолчанию', '← К моделям']);
  t.mock.timers.tick(600001);
  assert.match((await menu(levels.rows![0][0].callback_data)).text, /устарело/);
});
