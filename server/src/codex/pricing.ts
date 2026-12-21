/** Public API dollars per million tokens, Terra checked 2026-10-27; other models 2026-10-25.
 * https://developers.openai.com/api/docs/pricing (and each model's pricing page).
 * This is a dollar equivalent, independent of ChatGPT subscription billing.
 */
const PRICES: Record<string, [input: number, output: number, cached: number, longContext?: boolean]> = {
  'gpt-6.3-astra': [8, 40, 0.4, true],
  'gpt-6.2-astra': [8, 40, 0.4, true],
  'gpt-6.2-sol': [2, 10, 0.1, true],
  'gpt-6.1-sol': [2, 10, 0.1, true],
  'gpt-6.1-terra': [1, 5, 0.05, true],
  'gpt-6.0-astra': [10, 50, 1, true],
  'gpt-6-astra': [10, 50, 1, true],
  'gpt-6.0-sol': [2, 10, 0.2, true],
  'gpt-6-sol': [2, 10, 0.2, true],
  'gpt-6.0-luna': [0.1, 0.5, 0.01, true],
  'gpt-6-luna': [0.1, 0.5, 0.01, true],
  'gpt-5.6-sol': [4, 20, 0.4, true],
  'gpt-5.6': [4, 20, 0.4, true],
  'gpt-5.6-terra': [2, 12, 0.2, true],
  'gpt-5.6-luna': [0.2, 1.2, 0.02, true],
  'gpt-5.5': [5, 30, 0.5, true],
  'gpt-5.4': [2.5, 15, 0.25, true],
  'gpt-5.3-codex': [1.75, 14, 0.175],
  'gpt-5.2-codex': [1.75, 14, 0.175],
  'gpt-5.1-codex-mini': [0.25, 2, 0.025],
  'gpt-5.1-codex-max': [1.25, 10, 0.125],
  'gpt-5.1-codex': [1.25, 10, 0.125],
  'gpt-5-codex': [1.25, 10, 0.125],
  'gpt-5': [1.25, 10, 0.125],
};

export interface CodexTokens {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

const count = (n: number | undefined) => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0;

/** Input includes cached/written tokens; output already includes reasoning. Unknown models cost 0. */
export function estimateCodexCost(model: string, u: CodexTokens, serviceTier?: string | null): number {
  const rates = PRICES[model] ?? PRICES[model.replace(/-\d{4}-\d{2}-\d{2}$/, '')];
  if (!rates) return 0;
  const [input, output, cached, longContext] = rates;
  const prompt = count(u.input_tokens);
  const read = Math.min(prompt, count(u.cached_input_tokens));
  const write = Math.min(prompt - read, count(u.cache_write_input_tokens));
  const long = longContext && prompt > 272_000;
  const tier = serviceTier?.toLowerCase();
  const speed = tier === 'ultrafast' ? 6 : tier === 'fast' || tier === 'priority' ? 2 : tier === 'flex' || tier === 'batch' ? 0.5 : 1;
  return ((prompt - read - write) * input * (long ? 2 : 1)
    + read * cached * (long ? 2 : 1)
    + write * input * 1.25 * (long ? 2 : 1)
    + count(u.output_tokens) * output * (long ? 1.5 : 1)) * speed / 1e6;
}
