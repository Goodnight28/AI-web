import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findCut, RATE } from '../../web/src/lib/voice-chunker.ts';

const n = (ms: number) => Math.round((ms * RATE) / 1000);

function tone(ms: number, amp = 4000): Int16Array {
  const out = new Int16Array(n(ms));
  for (let i = 0; i < out.length; i++) out[i] = Math.round(amp * Math.sin((2 * Math.PI * 200 * i) / RATE));
  return out;
}

// deterministic pseudo-noise, amplitude about 40
function quiet(ms: number): Int16Array {
  const out = new Int16Array(n(ms));
  let seed = 12345;
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out[i] = (seed % 81) - 40;
  }
  return out;
}

function cat(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

test('cuts at the end of a long enough pause', () => {
  const s = cat(tone(4000), quiet(800));
  assert.equal(findCut(s, 0, s.length), s.length);
});

test('waits for a full pause', () => {
  const s = cat(tone(4000), quiet(400));
  assert.equal(findCut(s, 0, s.length), null);
});

test('does not cut after too little speech', () => {
  const s = cat(tone(2000), quiet(1000));
  assert.equal(findCut(s, 0, s.length), null);
});

test('respects the from offset', () => {
  const first = cat(tone(4000), quiet(800));
  const s = cat(first, tone(4000), quiet(800));
  assert.equal(findCut(s, first.length, s.length), s.length);
  // the second segment alone is too short to cut when only half of it is seen
  assert.equal(findCut(s, first.length, first.length + n(2000)), null);
});

test('no speech, no cut', () => {
  const s = quiet(30000);
  assert.equal(findCut(s, 0, s.length), null);
});

test('forces a cut in the quietest place', () => {
  const a = tone(21000);
  const dip = quiet(150);
  const s = cat(a, dip, tone(4000)); // 25.15 s: the dip is within the last 5 s
  const cut = findCut(s, 0, s.length);
  assert.ok(cut !== null);
  const slack = n(100);
  assert.ok(cut >= a.length - slack && cut <= a.length + dip.length + slack, `cut ${cut} is far from the dip ${a.length}..${a.length + dip.length}`);
});

test('continuous speech without a dip is cut after the limit', () => {
  const long = tone(26000);
  const cut = findCut(long, 0, long.length);
  assert.ok(cut !== null && cut > 0 && cut <= long.length);
  const short = tone(24000);
  assert.equal(findCut(short, 0, short.length), null);
});

test('speed', () => {
  const s = cat(tone(12000), quiet(300), tone(12000));
  const t = performance.now();
  for (let i = 0; i < 100; i++) findCut(s, 0, s.length - n(200));
  assert.ok(performance.now() - t < 500, 'too slow');
});
