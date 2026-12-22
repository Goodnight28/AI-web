// API list prices, for estimating what a chat cost before Claude Code writes its own number
// (it does that only when the process exits).

/** $ per million tokens: input, output, cache read. Prefixes are matched in order, so specific ids go first. */
const PRICES: [prefix: string, input: number, output: number, cacheRead: number][] = [
  ['claude-fable-5-1', 10, 50, 0.25],
  ['claude-mythos-5-1', 10, 50, 0.25],
  ['claude-fable-5', 10, 50, 1],
  ['claude-mythos-5', 10, 50, 1],
  ['claude-opus-5-6', 4, 20, 0.2],
  ['claude-opus-5-5', 4, 20, 0.2],
  ['claude-opus-5', 5, 25, 0.5],
  ['claude-opus-4-8', 5, 25, 0.5],
  ['claude-opus-4-7', 5, 25, 0.5],
  ['claude-opus-4-6', 5, 25, 0.5],
  ['claude-opus-4-5', 5, 25, 0.5],
  ['claude-opus-4', 15, 75, 1.5],
  ['claude-sonnet-5-5', 2, 10, 0.2],
  ['claude-sonnet-5', 2, 10, 0.2],
  ['claude-sonnet-4', 3, 15, 0.3],
  ['claude-haiku-5-5', 0.1, 0.5, 0.01],
  ['claude-haiku-4-5', 1, 5, 0.1],
  ['claude-3-5-haiku', 0.8, 4, 0.08],
];

/** Models with a second rate for requests whose prompt (input + cache reads + cache writes) is over 100k tokens; it reprices the whole request. */
const LONG_PROMPT = 100_000;
const LONG: Record<string, [input: number, output: number, cacheRead: number]> = {
  'claude-haiku-5-5': [0.5, 2.5, 0.05],
};

/** A model newer than the table is priced as the current one of its family. */
const FAMILY: [word: string, prefix: string][] = [
  ['fable', 'claude-fable-5-1'],
  ['mythos', 'claude-mythos-5-1'],
  ['opus', 'claude-opus-5-6'],
  ['sonnet', 'claude-sonnet-5-5'],
  ['haiku', 'claude-haiku-5-5'],
];

const WEB_SEARCH = 0.01;

function priceOf(model: string, u: any) {
  const row = PRICES.find(([p]) => model.startsWith(p)) ?? PRICES.find(([p]) => p === FAMILY.find(([w]) => model.includes(w))?.[1]);
  if (!row) return undefined;
  const prompt = (u?.input_tokens || 0) + (u?.cache_read_input_tokens || 0) + (u?.cache_creation_input_tokens || 0);
  const [input, output, cacheRead] = (prompt > LONG_PROMPT && LONG[row[0]]) || [row[1], row[2], row[3]];
  return { input: input / 1e6, output: output / 1e6, cacheRead: cacheRead / 1e6 };
}

/** Cost of one API response from its `usage`; 0 for a model we can't price. */
export function estimateCost(model: string, u: any): number {
  const p = priceOf(model, u);
  if (!p || !u) return 0;
  // Cache writes cost 1.25× input for the 5-minute TTL and 2× for the hour.
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
  const w5m = Math.max(0, (u.cache_creation_input_tokens || 0) - w1h);
  return (
    (u.input_tokens || 0) * p.input +
    (u.output_tokens || 0) * p.output +
    (u.cache_read_input_tokens || 0) * p.cacheRead +
    w5m * p.input * 1.25 +
    w1h * p.input * 2 +
    (u.server_tool_use?.web_search_requests || 0) * WEB_SEARCH
  );
}
