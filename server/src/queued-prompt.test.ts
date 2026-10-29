import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionIndex } from './transcripts.ts';

const PNG = Buffer.from('not really a png');

test('a message with an image queued mid-turn keeps its text and picture', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-queued-prompt-'));
  const file = path.join(dir, 's.jsonl');
  const prompt = [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
    { type: 'text', text: 'Что тут не так?' },
  ];
  fs.writeFileSync(file, JSON.stringify({
    type: 'attachment', uuid: 'q', parentUuid: null, timestamp: '2026-10-27T20:00:04.026Z',
    attachment: { type: 'queued_command', prompt },
  }) + '\n');
  try {
    const idx = new SessionIndex(file);
    await idx.update();
    const [item] = (await idx.window({ tail: 10 })).items;
    assert.equal(item.kind, 'queued');
    assert.equal(item.text, 'Что тут не так?');
    assert.deepEqual(item.images, [{ ref: 'q:0', mediaType: 'image/png' }]);
    const img = await idx.image('q', 0);
    assert.deepEqual(img?.data, PNG);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
