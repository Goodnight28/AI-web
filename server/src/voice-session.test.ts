import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVoiceSession, joinText, VoiceSessionError, PREV_CHARS } from '../../web/src/lib/voice-session.ts';

const pcm = (n = 100) => new Int16Array(n);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** a sender that answers from a script (a string, or a function for delays/errors) and records every call */
function fake(script: Array<string | (() => Promise<string>)>) {
  const calls: { length: number; prev: string }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const send = async (p: Int16Array, prev: string) => {
    calls.push({ length: p.length, prev });
    const step = script[calls.length - 1];
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await sleep(5);
      return typeof step === 'function' ? await step() : (step ?? '');
    } finally {
      inFlight--;
    }
  };
  return { send, calls, maxInFlight: () => maxInFlight };
}

test('sends chunks in order, one at a time, with the previous text', async () => {
  const f = fake(['один', 'два', 'три']);
  const s = createVoiceSession(f.send);
  s.add(pcm(1));
  s.add(pcm(2));
  assert.equal(await s.finish(pcm(3)), 'один два три');
  assert.equal(f.maxInFlight(), 1);
  assert.deepEqual(f.calls.map((c) => c.length), [1, 2, 3]);
  assert.deepEqual(f.calls.map((c) => c.prev), ['', 'один', 'один два']);
});

test('prev is limited to the last 200 characters', async () => {
  const long = 'а'.repeat(300) + 'конец';
  const f = fake([long, 'x']);
  const s = createVoiceSession(f.send);
  s.add(pcm());
  await s.finish(pcm());
  assert.equal(PREV_CHARS, 200);
  assert.equal(f.calls[1].prev.length, 200);
  assert.ok(f.calls[1].prev.endsWith('конец'));
});

test('empty chunk text adds no extra space', async () => {
  const f = fake(['раз', '', 'три']);
  const s = createVoiceSession(f.send);
  s.add(pcm());
  s.add(pcm());
  assert.equal(await s.finish(pcm()), 'раз три');
});

test('empty tail is not sent', async () => {
  const f = fake(['раз']);
  const s = createVoiceSession(f.send);
  s.add(pcm());
  assert.equal(await s.finish(new Int16Array(0)), 'раз');
  assert.equal(f.calls.length, 1);
});

test('nothing recognized gives an empty string', async () => {
  const f = fake(['', '']);
  const s = createVoiceSession(f.send);
  s.add(pcm());
  assert.equal(await s.finish(pcm()), '');
  const none = fake([]);
  assert.equal(await createVoiceSession(none.send).finish(new Int16Array(0)), '');
  assert.equal(none.calls.length, 0);
});

test('after a failure the rest of the audio is sent together at the end', async () => {
  const f = fake(['один', async () => { throw new Error('boom'); }, 'два три']);
  const s = createVoiceSession(f.send);
  s.add(pcm(10));
  s.add(pcm(20)); // fails
  s.add(pcm(30)); // not sent on its own: it waits with the failed one
  assert.equal(await s.finish(pcm(40)), 'один два три');
  assert.deepEqual(f.calls.map((c) => c.length), [10, 20, 90]);
  assert.equal(f.calls[2].prev, 'один');
});

test('if the final send fails too, the text recognized before is kept in the error', async () => {
  const fail = async () => { throw new Error('boom'); };
  const f = fake(['один', fail, fail]);
  const s = createVoiceSession(f.send);
  s.add(pcm());
  s.add(pcm());
  s.add(pcm());
  await assert.rejects(s.finish(new Int16Array(0)), (err: unknown) => {
    assert.ok(err instanceof VoiceSessionError);
    assert.equal(err.partial, 'один');
    assert.equal(err.message, 'boom');
    return true;
  });
  assert.equal(f.calls.length, 3);
});

test('a failure before finish does not raise an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const fail = async () => { throw new Error('early'); };
    const f = fake([fail, fail]);
    const s = createVoiceSession(f.send);
    s.add(pcm());
    await sleep(40);
    await assert.rejects(s.finish(pcm()), VoiceSessionError);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('prev never starts in the middle of a surrogate pair', async () => {
  const f = fake(['😀' + 'x'.repeat(199), 'y']);
  const s = createVoiceSession(f.send);
  s.add(pcm());
  await s.finish(pcm());
  assert.equal(f.calls[1].prev, 'x'.repeat(199));
  assert.doesNotThrow(() => encodeURIComponent(f.calls[1].prev));
});

test('cancel drops in-flight results', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const f = fake([async () => { await sleep(30); throw new Error('late'); }, 'x']);
    const s = createVoiceSession(f.send);
    s.add(pcm());
    await sleep(10); // the first chunk is in flight
    s.cancel();
    assert.equal(await s.finish(pcm()), '');
    await sleep(60);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('finish twice returns the same promise', async () => {
  const s = createVoiceSession(fake(['раз']).send);
  s.add(pcm());
  const a = s.finish(pcm());
  assert.equal(s.finish(pcm()), a);
  await a;
});

test('joinText puts exactly one space between pieces', () => {
  assert.equal(joinText('', 'раз'), 'раз');
  assert.equal(joinText('раз', 'два'), 'раз два');
  assert.equal(joinText('раз ', 'два'), 'раз два');
  assert.equal(joinText('раз\n', 'два'), 'раз\nдва');
  assert.equal(joinText('раз', ''), 'раз');
});

test('a failed tail is not sent a second time', async () => {
  const f = fake(['один', async () => { throw new Error('boom'); }, 'лишний']);
  const s = createVoiceSession(f.send);
  s.add(pcm());
  await assert.rejects(s.finish(pcm()), (err: unknown) => err instanceof VoiceSessionError && err.partial === 'один');
  assert.equal(f.calls.length, 2);
});
