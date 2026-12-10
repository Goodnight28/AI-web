import { api } from './api';
import { useSyncExternalStore } from 'react';
import { findCut } from './voice-chunker';
import { createVoiceSession, packChunk, type VoiceSession } from './voice-session';

// Voice input: the sound is recorded in the browser as raw 16 kHz mono PCM (the server's Whisper takes that
// as is, so it doesn't depend on which format this browser's MediaRecorder would produce). Phrases that are
// already over (a pause follows) are sent to the server while the recording goes on; on stop only the rest is left.

const RATE = 16000;
/** the server accepts one recording this long */
export const MAX_SECONDS = 5 * 60;

export interface Recording {
  /** loudness 0..1 of the latest moments, newest last */
  levels: number[];
  startedAt: number;
  /** recognition of the chunks sent during the recording */
  session: VoiceSession;
  /** stop recording; the part not sent as a chunk yet, 16 kHz mono int16: give it to `transcribe` */
  stop: () => Int16Array<ArrayBuffer>;
  /** stop and throw the sound away */
  cancel: () => void;
}

/** how often (in audio callbacks, about 43 ms each) the recording is checked for a pause */
const CUT_CHECK_EVERY = 6;

async function sendChunk(pcm: Int16Array, prev: string): Promise<string> {
  const { url, body } = packChunk(pcm, prev);
  const r = await api.postBinary<{ text: string }>(url, body);
  return r.text.trim();
}

function micError(err: unknown): Error {
  const name = (err as DOMException | undefined)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return new Error('Нет доступа к микрофону: разрешите его в настройках браузера');
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return new Error('Микрофон не найден');
  return new Error('Не удалось включить микрофон');
}

/**
 * Must be called straight from the tap: iOS only lets the audio context start inside a user gesture,
 * so it is created before the first await. `onLimit` fires when the time is up, the caller stops then.
 */
export async function startRecording(onLimit: () => void): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Микрофон доступен только на страницах с https');
  const Ctx = window.AudioContext || (window as any).webkitAudioContext;
  const ctx: AudioContext = new Ctx();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (ctx.state !== 'running') await ctx.resume();
  } catch (err) {
    void ctx.close();
    throw micError(err);
  }

  const samples = new Int16Array(MAX_SECONDS * RATE);
  let length = 0;
  // average the input samples that fall into one output sample: enough of a low-pass for speech
  const ratio = ctx.sampleRate / RATE;
  let acc = 0;
  let n = 0;
  let phase = 0;
  const levels: number[] = [];
  let limitHit = false;
  const session = createVoiceSession(sendChunk);
  let cutFrom = 0;
  let callbacks = 0;

  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated, but works the same in every browser, iOS included; it needs no separate worker file
  const proc = ctx.createScriptProcessor(2048, 1, 1);
  proc.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < input.length; i++) {
      const x = input[i];
      sum += x * x;
      acc += x;
      n++;
      phase++;
      if (phase >= ratio) {
        if (length < samples.length) samples[length++] = Math.max(-1, Math.min(1, acc / n)) * 32767;
        acc = 0;
        n = 0;
        phase -= ratio;
      }
    }
    const db = 20 * Math.log10(Math.sqrt(sum / input.length) || 1e-6);
    levels.push(Math.max(0, Math.min(1, (db + 50) / 45)));
    if (levels.length > 200) levels.shift();
    if (++callbacks % CUT_CHECK_EVERY === 0) {
      const cut = findCut(samples, cutFrom, length);
      if (cut !== null) {
        session.add(samples.slice(cutFrom, cut));
        cutFrom = cut;
      }
    }
    if (length >= samples.length && !limitHit) {
      limitHit = true;
      onLimit();
    }
  };
  source.connect(proc);
  proc.connect(ctx.destination);

  const release = () => {
    proc.onaudioprocess = null;
    source.disconnect();
    proc.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close();
  };
  return {
    levels,
    startedAt: Date.now(),
    session,
    stop: () => {
      release();
      return samples.slice(cutFrom, length);
    },
    cancel: () => {
      session.cancel();
      release();
    },
  };
}

/** The mic was pressed: the server starts loading Whisper now, so it is ready by the time the recording ends. */
export function warmUp() {
  api.post('/api/transcribe/warm').catch(() => {});
}

// Requests outlive the input that started them; returning to its chat restores the spinner.
const pending = new Map<string, Promise<string>>();
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};

export function useTranscribing(key?: string) {
  return useSyncExternalStore(subscribe, () => Boolean(key && pending.has(key)));
}

/** Whisper on the server: waits for the chunks already sent and recognizes the rest; '' when there was no speech. */
export async function transcribe(session: VoiceSession, tail: Int16Array<ArrayBuffer>, key?: string): Promise<string> {
  const existing = key && pending.get(key);
  if (existing) return existing;
  const request = session.finish(tail);
  if (key) {
    pending.set(key, request);
    listeners.forEach(notify => notify());
  }
  try { return await request; }
  finally {
    if (key) {
      pending.delete(key);
      listeners.forEach(notify => notify());
    }
  }
}
