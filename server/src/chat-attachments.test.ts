import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-attachments-'));
process.env.CLAUDE_WEB_DATA_DIR = dir;
const [
  { parseChatUploads, readChatUpload, saveChatUploads },
  { CodexHistory },
  { toClientItem },
] = await Promise.all([import('./chat-attachments.ts'), import('./codex/history.ts'), import('./transcripts.ts')]);

test('chat files preserve bytes and duplicate names in both engines’ history', async (t) => {
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const name = 'Отчёт 📊 + 100%.pdf';
  const data = Buffer.from([0, 255, 37, 10]);
  const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'YQ==' } };
  const uploads = parseChatUploads([{ name, data: data.toString('base64') }, { name, data: '' }], [image]);
  const saved = await saveChatUploads([image], uploads);
  const uuid = 'test-message';
  const claude = toClientItem({ uuid, message: { content: saved.content } }, 0, 'user');
  assert.equal(claude.text, '');
  assert.equal(claude.images?.length, 1);
  assert.deepEqual(claude.files?.map((file) => file.name), [name, name]);
  const [first, second] = claude.files!;
  assert.notEqual(first.slot, second.slot);
  assert.deepEqual(await readChatUpload(first.batch, first.slot, name), data);
  assert.deepEqual(await readChatUpload(second.batch, second.slot, name), Buffer.alloc(0));

  const history = new CodexHistory({
    async request<T>() {
      const text = Array.isArray(saved.content) ? saved.content[1] : saved.content;
      const content = [text, { type: 'image', url: 'data:image/png;base64,YQ==' }];
      return { thread: { turns: [{ id: 'turn', items: [{ type: 'userMessage', id: uuid, content }] }] } } as T;
    },
  }, 'thread');
  await history.update();
  const [codex] = (await history.window({ tail: 1 })).items;
  assert.equal(codex.text, '');
  assert.equal(codex.images?.length, 1);
  assert.deepEqual(codex.files, claude.files);
  await saved.discard!();
  assert.equal(await readChatUpload(first.batch, first.slot, name), null);
});

test('chat attachments reject invalid names, malformed data and excess files', () => {
  const valid = { name: 'notes.txt', data: 'dGVzdA==' };
  assert.throws(() => parseChatUploads([{ ...valid, name: '../notes.txt' }], null), { status: 400 });
  assert.throws(() => parseChatUploads([{ ...valid, data: '=abc' }], null), { status: 400 });
  assert.throws(() => parseChatUploads(Array(9).fill(valid), null), { status: 400 });
  const large = { name: 'large.bin', data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') };
  assert.throws(() => parseChatUploads([large], null, true), { status: 413 });
  assert.deepEqual(parseChatUploads([large], null), [large]);
  assert.throws(() => parseChatUploads([large, large], null), { status: 413 });
});
