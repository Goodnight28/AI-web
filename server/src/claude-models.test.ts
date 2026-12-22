import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aiweb-claude-models-'));
process.env.CLAUDE_CONFIG_DIR = dir;
process.env.CLAUDE_WEB_DATA_DIR = dir;
after(() => fs.rm(dir, { recursive: true, force: true }));
const { claudeModels, claudeSdkSettings } = await import('./claude-models.ts');

const latest = 'claude-opus-5-6';
const previous = 'claude-opus-5-5';
const opus = { value: 'opus', resolvedModel: latest, displayName: 'Opus', description: 'provider description',
  supportsEffort: true, supportedEffortLevels: ['low' as const, 'high' as const] };

test('the Claude picker requests both Opus releases and keeps the SDK capabilities and real alias', () => {
  const options = claudeSdkSettings(true);
  assert.deepEqual(options?.modelPicker?.options.map(row => row.model), [latest, previous]);
  assert.equal(options?.fastMode, true);
  assert.equal(claudeSdkSettings(false)?.fastMode, false);
  assert.equal(claudeSdkSettings()?.fastMode, undefined);
  const old = { ...opus, value: previous, resolvedModel: previous, displayName: 'Opus 5.5', supportsFastMode: true };
  const models = claudeModels([{ ...opus, value: 'default' }, opus, old]);
  assert.deepEqual(models[1], { ...opus, pickerValue: latest, displayName: 'Opus 5.6' });
  assert.equal(models[0].pickerValue, undefined);
  assert.equal(models[2], old);
  assert.equal(models.filter(m => m.displayName === 'Opus 5.6').length, 1);
  assert.equal(claudeModels(models).length, models.length);
  assert.equal(claudeModels([{ ...opus, resolvedModel: previous }])[0].displayName, 'Opus 5.5');
  assert.equal(claudeModels([{ ...opus, displayName: 'Managed model' }])[0].displayName, 'Managed model');
});

test('a provider that does not offer Opus 5.6 keeps its own selection', () => {
  assert.deepEqual(claudeModels([]), []);
  const rows = claudeModels([{ ...opus, resolvedModel: previous }]);
  assert.ok(!rows.some(row => row.value === latest || row.resolvedModel === latest));
  assert.equal(rows.filter(row => row.value === 'claude-haiku-5-5').length, 1);
});

test('a user-curated picker is not replaced or extended by the app', async () => {
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ modelPicker: { replaceBuiltInOptions: true, options: [] } }));
  assert.equal(claudeSdkSettings(), undefined);
  assert.deepEqual(claudeSdkSettings(true), { fastMode: true });
  assert.deepEqual(claudeModels([opus]), [opus]);
});

test('Antigravity exposes its own Opus ID only when the provider offers it', async () => {
  const { geminiModels } = await import('./gemini/runner.ts');
  const current = { value: 'provider-old', name: 'Claude Opus 5.5' };
  const next = { value: 'provider-new', name: 'Claude Opus 5.6' };
  const options = { id: 'm', category: 'model', name: 'Models', type: 'select', currentValue: current.value } as const;
  assert.deepEqual(geminiModels([{ ...options, options: [current] }]).map(m => m.value), [current.value]);
  assert.deepEqual(geminiModels([{ ...options, options: [current, next] }]).map(m => m.value), [current.value, next.value]);
});
