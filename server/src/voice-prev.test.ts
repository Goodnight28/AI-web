import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampPrev, splitVoiceBody } from './voice.ts';
import { packChunk } from '../../web/src/lib/voice-session.ts';

test('clampPrev leaves nothing odd for Whisper', () => {
  assert.equal(clampPrev(undefined), '');
  assert.equal(clampPrev(['a', 'b']), '');
  assert.equal(clampPrev('   '), '');
  assert.equal(clampPrev('x'.repeat(10000)).length, 200);
  assert.equal(clampPrev('  привет мир  '), 'привет мир');
  const text = 'а'.repeat(100) + 'б'.repeat(200);
  assert.equal(clampPrev(text), 'б'.repeat(200));
  assert.equal(clampPrev('😀' + 'x'.repeat(199)), 'x'.repeat(199)); // not a lone half of an emoji
});

const asBuffer = (body: Uint8Array) => Buffer.from(body.buffer, body.byteOffset, body.byteLength);
const queryOf = (url: string) => new URL(url, 'http://x').searchParams.get('prefix') ?? undefined;

test('the previous text travels in the body, never in the address', () => {
  const pcm = Int16Array.from({ length: 50 }, (_, i) => i * 100 - 2000);
  const prev = 'привет, это конец прошлого куска 😀';
  const packed = packChunk(pcm, prev);
  assert.ok(!decodeURIComponent(packed.url).includes('привет'));
  assert.ok(!packed.url.includes(encodeURIComponent('привет')));
  const got = splitVoiceBody(asBuffer(packed.body), queryOf(packed.url));
  assert.ok(got);
  assert.equal(got.prev, prev);
  assert.deepEqual(Array.from(new Int16Array(got.pcm.buffer.slice(got.pcm.byteOffset, got.pcm.byteOffset + got.pcm.length))), Array.from(pcm));
});

test('without a previous text the body is plain PCM', () => {
  const pcm = new Int16Array([1, 2, 3]);
  const packed = packChunk(pcm, '');
  assert.equal(packed.url, '/api/transcribe');
  assert.equal(packed.body.byteLength, 6);
  const got = splitVoiceBody(asBuffer(packed.body), undefined);
  assert.equal(got?.prev, '');
  assert.equal(got?.pcm.length, 6);
});

test('a broken prefix is rejected, not guessed', () => {
  const body = Buffer.alloc(40);
  for (const bad of ['-1', '1.5', 'abc', '', '5000', '41', ['4', '5'], {}]) assert.equal(splitVoiceBody(body, bad), null, JSON.stringify(bad));
  assert.equal(splitVoiceBody(body, '40')?.pcm.length, 0);
});
