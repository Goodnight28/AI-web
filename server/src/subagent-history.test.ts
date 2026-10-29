import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionIndex } from './transcripts.ts';

test('child history opts into sidechain entries without changing ordinary chat filtering', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-agent-history-'));
  const file = path.join(dir, 'child.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', uuid: 'u', parentUuid: null, isSidechain: true, message: { role: 'user', content: 'Find a bug' } },
    { type: 'assistant', uuid: 'a', parentUuid: 'u', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'Found it' }] } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  try {
    const main = new SessionIndex(file);
    const child = new SessionIndex(file, true);
    await main.update(); await child.update();
    assert.equal((await main.window({ tail: 10 })).items.length, 0);
    assert.deepEqual((await child.window({ tail: 10 })).items.map((i) => i.kind), ['user', 'assistant']);
    fs.appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'a2', parentUuid: 'a', isSidechain: true, message: { content: [{ type: 'text', text: 'More' }] } }) + '\n');
    await child.update();
    assert.equal((await child.window({ tail: 10 })).items.length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
