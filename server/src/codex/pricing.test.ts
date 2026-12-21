import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateCodexCost } from './pricing.ts';

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-10, `${a} ≠ ${b}`);

test('API rates distinguish current Codex models and dated snapshots', () => {
  const u = { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 10_000 };
  close(estimateCodexCost('gpt-6.3-astra', u), 9); // 500k*8*2 + 500k*0.4*2 + 10k*40*1.5 = 8 + 0.4 + 0.6 = 9
  close(estimateCodexCost('gpt-6.2-astra', u), 9);
  close(estimateCodexCost('gpt-6.2-sol', u), 2.25);
  close(estimateCodexCost('gpt-6.1-sol', u), 2.25); // long input: 2x input/cache, 1.5x output
  close(estimateCodexCost('gpt-6-sol', u), 2.35);
  close(estimateCodexCost('gpt-6-astra', u), 11.75);
  close(estimateCodexCost('gpt-6.0-astra', u), 11.75);
  close(estimateCodexCost('gpt-6-luna', u), 0.1175);
  close(estimateCodexCost('gpt-5.6-sol', u), 4.7);
  close(estimateCodexCost('gpt-5.6-terra', u), 2.38);
  close(estimateCodexCost('gpt-5.6-luna', u), 0.238);
  close(estimateCodexCost('gpt-5.3-codex', u), 1.1025); // 400k models have no long-prompt tier
  close(estimateCodexCost('gpt-6.1-sol-2026-10-01', u), estimateCodexCost('gpt-6.1-sol', u));
  close(estimateCodexCost('gpt-6.3-astra-2026-12-01', u), estimateCodexCost('gpt-6.3-astra', u));
  assert.equal(estimateCodexCost('gpt-unknown', u), 0);
  assert.equal(estimateCodexCost('gpt-6-astra-unknown', u), 0);
});

test('cache reads, cache writes and reasoning are each charged once', () => {
  close(estimateCodexCost('gpt-6.1-sol', {
    input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 100,
    output_tokens: 70, reasoning_output_tokens: 20,
  }), 0.00199);
  assert.equal(estimateCodexCost('gpt-6.1-sol', {}), 0);
});

test('long context applies per request above the exact threshold and speed multiplies the rate', () => {
  const u = { input_tokens: 272_000, cached_input_tokens: 100_000, output_tokens: 1000 };
  close(estimateCodexCost('gpt-6.1-sol', u), 0.364);
  close(estimateCodexCost('gpt-6.1-sol', { ...u, input_tokens: 272_001 }), 0.723004);
  close(estimateCodexCost('gpt-6.1-sol', u, 'fast'), 0.728);
  close(estimateCodexCost('gpt-6.1-sol', u, 'priority'), 0.728);
  close(estimateCodexCost('gpt-6.1-sol', u, 'ultrafast'), 2.184);
  close(estimateCodexCost('gpt-6.1-sol', u, 'flex'), 0.182);
});
