import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexUsageReader } from './usage.ts';

const line = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + '\n';
const context = (model: string, service_tier?: string) => line('turn_context', { model, service_tier });
const counts = (input_tokens = 1000, cached_input_tokens = 400, output_tokens = 70) => ({ input_tokens, cached_input_tokens, cache_write_input_tokens: 0, output_tokens, reasoning_output_tokens: 20, total_tokens: input_tokens + output_tokens });
const usage = (total = counts(), last = counts()) => line('event_msg', { type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 475_000 } });
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-10, `${a} ≠ ${b}`);

function fixture(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-codex-cost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'rollout.jsonl');
}

test('historical usage survives a new reader, duplicate events, and model changes', async (t) => {
  const file = fixture(t);
  fs.writeFileSync(file, context('gpt-6.1-sol') + usage() + usage());
  const reader = new CodexUsageReader();
  const first = (await reader.read(file))!;
  close(first.tokens.cost, 0.00194);
  assert.deepEqual(first.tokens, { cost: first.tokens.cost, input: 600, cacheRead: 400, cacheWrite: 0, output: 70 });
  assert.equal(first.contextTokens, 1070);
  assert.equal(first.contextWindow, 475_000);
  first.tokens.cost = 999; // callers cannot mutate the cache
  fs.appendFileSync(file, context('gpt-6-astra') + usage(counts(2000, 800, 140)));
  const next = (await reader.read(file))!;
  close(next.tokens.cost, 0.00194 + 0.0099);
  assert.equal(next.tokens.input, 1200);
  assert.deepEqual((await new CodexUsageReader().read(file)), next);
  assert.deepEqual((await reader.read(file)), next);
});

test('partial UTF-8 lines and malformed records are retried without recounting', async (t) => {
  const file = fixture(t);
  const record = Buffer.from(context('gpt-6.1-sol') + usage() + line('response_item', { text: 'привет' }) + usage(counts(2000, 800, 140)));
  const split = record.indexOf(Buffer.from('привет')) + 1;
  fs.writeFileSync(file, record.subarray(0, split));
  const reader = new CodexUsageReader();
  close((await reader.read(file))!.tokens.cost, 0.00194);
  fs.appendFileSync(file, record.subarray(split));
  fs.appendFileSync(file, 'broken json\n' + line('event_msg', { type: 'token_count', info: null }));
  close((await reader.read(file))!.tokens.cost, 0.00388);
});

test('replacing or truncating a rollout resets the cache, missing files are harmless', async (t) => {
  const file = fixture(t);
  const reader = new CodexUsageReader();
  assert.equal(await reader.read(file), undefined);
  fs.writeFileSync(file, context('gpt-6-astra') + usage() + usage());
  close((await reader.read(file))!.tokens.cost, 0.0099);
  const replacement = `${file}.new`;
  fs.writeFileSync(replacement, context('gpt-6.1-sol') + usage());
  fs.renameSync(replacement, file);
  close((await reader.read(file))!.tokens.cost, 0.00194);
  fs.writeFileSync(file, context('gpt-6-luna') + usage());
  close((await reader.read(file))!.tokens.cost, 0.000099);
  reader.retain(new Set());
  assert.deepEqual(await reader.read(file), await new CodexUsageReader().read(file));
});

test('cumulative totals do not trigger long-context rates; a counter reset is not a new charge', async (t) => {
  const file = fixture(t);
  const single = counts(150_000, 100_000, 1000);
  fs.writeFileSync(file, context('gpt-6.1-sol') + usage(single, single) + usage(counts(300_000, 200_000, 2000), single));
  const reader = new CodexUsageReader();
  close((await reader.read(file))!.tokens.cost, 0.24);
  // Compaction / rollback may publish smaller cumulative totals; it does not refund billed requests.
  fs.appendFileSync(file, usage(counts(0, 0, 0), counts(0, 0, 0)) + usage(single, single));
  close((await reader.read(file))!.tokens.cost, 0.36);
});

test('fast tier and fallback model apply only to the corresponding requests', async (t) => {
  const file = fixture(t);
  fs.writeFileSync(file, usage() + context('gpt-6-astra', 'fast') + usage(counts(2000, 800, 140)));
  close((await new CodexUsageReader().read(file, 'gpt-6.1-sol'))!.tokens.cost, 0.00194 + 0.0198);
});

test('real rollout settings apply fast pricing across turn contexts and reset it when fast is disabled', async (t) => {
  const file = fixture(t);
  const settings = (service_tier: string | null) => line('event_msg', {
    type: 'thread_settings_applied', thread_id: 'test-thread',
    thread_settings: { model: 'gpt-6.1-sol', service_tier },
  });
  fs.writeFileSync(file, context('gpt-6.1-sol') + settings('priority') + usage());
  const reader = new CodexUsageReader();
  close((await reader.read(file))!.tokens.cost, 0.00388);
  // The next context omits service_tier in CLI 0.164.0; the applied tier still holds.
  fs.appendFileSync(file, context('gpt-6.1-sol') + usage(counts(2000, 800, 140)));
  close((await reader.read(file))!.tokens.cost, 0.00776);
  fs.appendFileSync(file, context('gpt-6.1-sol') + settings('default') + usage(counts(3000, 1200, 210)));
  close((await reader.read(file))!.tokens.cost, 0.0097);
  // Null also clears a previously applied speed tier. Long context and fast combine.
  fs.appendFileSync(file, settings('priority') + usage(counts(303000, 201200, 1210), counts(300000, 200000, 1000)));
  close((await reader.read(file))!.tokens.cost, 0.9197);
  fs.appendFileSync(file, settings(null) + usage(counts(304000, 201600, 1280)));
  const final = (await reader.read(file))!;
  close(final.tokens.cost, 0.92164);
  assert.deepEqual(await new CodexUsageReader().read(file), final, 'historical fast/standard prices survive restart');
});

test('report buckets use event dates and models, without duplicate counts or mutable cached snapshots', async (t) => {
  const file = fixture(t);
  const dated = (timestamp: string, total = counts()) => JSON.stringify({
    timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total } },
  }) + '\n';
  fs.writeFileSync(file, context('gpt-6.1-sol') + dated('2026-10-01T23:30:00Z') + dated('2026-10-02T00:00:00Z'));
  const reader = new CodexUsageReader();
  const first = (await reader.read(file))!;
  assert.deepEqual(first.buckets, [{ hour: '2026-10-01T23', model: 'gpt-6.1-sol', u: { cost: 0.00194, input: 600, output: 70, cacheRead: 400, cacheWrite: 0 } }]);
  fs.appendFileSync(file, context('gpt-6-astra') + dated('2026-10-02T01:30:00+01:00', counts(2000, 800, 140)));
  const next = (await reader.read(file))!;
  assert.equal(next.buckets.length, 2);
  assert.deepEqual(next.buckets[1], { hour: '2026-10-02T00', model: 'gpt-6-astra', u: { cost: 0.0099, input: 600, output: 70, cacheRead: 400, cacheWrite: 0 } });
  first.buckets[0].u.input = 999;
  assert.equal((await reader.read(file))!.buckets[0].u.input, 600);
  assert.deepEqual(await new CodexUsageReader().read(file), next);
  fs.appendFileSync(file, dated('invalid', counts(3000, 1200, 210)) + usage(counts(4000, 1600, 280)));
  const undated = (await reader.read(file))!;
  assert.equal(undated.buckets.length, 2, 'undated usage must not be assigned to today');
  assert.equal(undated.tokens.input, 2400, 'undated records still count in lifetime chat usage');
});
