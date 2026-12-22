import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost } from './pricing.ts';

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test('Opus 5.6 uses its own rates including cache reads and writes, preserving older versions', () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 200_000, cache_creation: { ephemeral_1h_input_tokens: 100_000 } };
  for (const id of ['claude-opus-5-6', 'claude-opus-5-6[1m]', 'opus', 'claude-opus-5-5']) {
    close(estimateCost(id, usage), 4 + 2 + 0.2 + 0.5 + 0.8);
  }
  close(estimateCost('claude-opus-5', { input_tokens: 1_000_000 }), 5);
});

test('Haiku 5.5: short prompt uses the base rate', () => {
  close(estimateCost('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 10_000 }), 0.0001 + 0.0005 + 0.0001);
});

test('Haiku 5.5: a prompt over 100k reprices the whole request', () => {
  close(
    estimateCost('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 150_000 }),
    1000 * 0.5e-6 + 1000 * 2.5e-6 + 150_000 * 0.05e-6,
  );
});

test('the haiku alias family prices as Haiku 5.5, Haiku 4.5 keeps its own rate', () => {
  close(estimateCost('haiku', { input_tokens: 50_000 }), 0.005);
  close(estimateCost('claude-haiku-4-5-20251001', { input_tokens: 1_000_000 }), 1);
});

test('other models are unaffected by the long-prompt tier', () => {
  close(estimateCost('claude-sonnet-5-5', { input_tokens: 200_000 }), 0.4);
});
