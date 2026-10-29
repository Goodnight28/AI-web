import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextLevel, compactDisabledReason } from '../../web/src/lib/context.ts';

test('compact button: no history, running and in-progress compression never dispatch', () => {
  assert.equal(compactDisabledReason({ hasHistory: false, running: false, compacting: false }), 'Пока нечего сжимать');
  assert.equal(compactDisabledReason({ hasHistory: true, running: true, compacting: false }), 'Дождитесь завершения ответа');
  assert.equal(compactDisabledReason({ hasHistory: true, running: true, compacting: true }), 'Сжимаю контекст');
  assert.equal(compactDisabledReason({ hasHistory: true, running: false, compacting: false }), undefined);
});

test('контекст Claude и обычного Codex: жёлтый с 50%, красный с 80%', () => {
  for (const baseline of [undefined, 100_000]) {
    for (const [tokens, level] of [[49_999, 'ok'], [50_000, 'warn'], [79_999, 'warn'], [80_000, 'crit'], [120_000, 'crit']] as const) {
      assert.equal(contextLevel(tokens, 100_000, baseline), level);
    }
  }
  assert.equal(contextLevel(500_000, undefined), 'ok');
});

test('контекст Codex 1М: жёлтый после стандартного предела модели, красный с 80%', () => {
  assert.equal(contextLevel(450_000, 828_400, 475_000), 'ok'); // уже больше 50%, но ещё в обычном окне
  assert.equal(contextLevel(475_000, 828_400, 475_000), 'ok');
  assert.equal(contextLevel(475_001, 828_400, 475_000), 'warn');
  assert.equal(contextLevel(662_719, 828_400, 475_000), 'warn');
  assert.equal(contextLevel(662_720, 828_400, 475_000), 'crit');
  assert.equal(contextLevel(258_401, 828_400, 258_400), 'warn'); // другая модель с меньшим стандартным окном
});
