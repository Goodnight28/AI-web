import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subagentWindowQuery, mergeSubagentWindow } from '../../web/src/lib/subagents.ts';
import type { WindowResult } from '../../web/src/lib/types.ts';

const row = (seq: number) => ({ seq, uuid: String(seq), kind: 'assistant' as const, blocks: [{ type: 'text', text: `Row ${seq}` }] });
test('subagent window: catch up every row after a hidden-tab burst larger than the tail', () => {
  let data: WindowResult = { epoch: 0, start: 0, total: 80, items: Array.from({ length: 80 }, (_, i) => row(i)), toolResults: {} };
  for (let n = 0; n < 4 && data.items.length < 280; n++) {
    const q = new URLSearchParams(subagentWindowQuery(data));
    const after = q.has('after') ? Number(q.get('after')) : 200;
    const end = Math.min(280, after + 100);
    data = mergeSubagentWindow(data, { epoch: 0, start: after, total: 280, items: Array.from({ length: end - after }, (_, i) => row(after + i)), toolResults: {} });
  }
  assert.deepEqual(data.items.map((i) => i.seq), Array.from({ length: 280 }, (_, i) => i));
});
