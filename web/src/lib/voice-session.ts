// One voice recording that is recognized in chunks while it is still going: chunks are sent one after another,
// each with the end of the text so far as Whisper's context. Pure (the sender is injected): the server tests import it.

/** how much of the previous text goes to Whisper as context */
export const PREV_CHARS = 200;

export function joinText(a: string, b: string) {
  if (!b) return a;
  return a && !/\s$/.test(a) ? `${a} ${b}` : a + b;
}

/** the end of the text for Whisper's context, without a half of an emoji at the start */
export function tailOf(text: string): string {
  const s = text.slice(-PREV_CHARS);
  const c = s.charCodeAt(0);
  return c >= 0xdc00 && c <= 0xdfff ? s.slice(1) : s;
}

/**
 * The request for one chunk. The previous text is dictated speech, so it goes in the body (in front of the sound,
 * its length in bytes is the only thing in the address): addresses end up in the reverse proxy's log, bodies don't.
 */
export function packChunk(pcm: Int16Array, prev: string): { url: string; body: Uint8Array<ArrayBuffer> } {
  const sound = new Uint8Array(pcm.buffer as ArrayBuffer, pcm.byteOffset, pcm.byteLength);
  if (!prev) return { url: '/api/transcribe', body: sound };
  const text = new TextEncoder().encode(prev);
  const body = new Uint8Array(text.length + sound.length);
  body.set(text);
  body.set(sound, text.length);
  return { url: `/api/transcribe?prefix=${text.length}`, body };
}

export type SendChunk = (pcm: Int16Array, prev: string) => Promise<string>;

/** A chunk failed: `partial` is the text recognized before it. */
export class VoiceSessionError extends Error {
  partial: string;
  constructor(message: string, partial: string, cause: unknown) {
    super(message, { cause });
    this.partial = partial;
  }
}

export interface VoiceSession {
  /** a chunk of the recording is complete: recognize it after the previous ones */
  add(pcm: Int16Array): void;
  /** the recording ended with this last piece (may be empty): resolves with all the text, '' if there is none */
  finish(tail: Int16Array): Promise<string>;
  /** throw everything away; a pending finish resolves with '' */
  cancel(): void;
}

export function createVoiceSession(send: SendChunk): VoiceSession {
  let text = '';
  let cancelled = false;
  let finishing: Promise<string> | null = null;
  // Audio of a chunk that failed and of everything after it: it is sent in one piece when the recording ends,
  // so a hiccup in the middle (server restart, network change) costs nothing.
  const backlog: Int16Array[] = [];
  // never rejects, so a failure before finish() can't become an unhandled rejection
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (pcm: Int16Array) => {
    chain = chain.then(async () => {
      if (cancelled) return;
      if (backlog.length) return void backlog.push(pcm);
      try {
        const said = (await send(pcm, tailOf(text))).trim();
        if (!cancelled) text = joinText(text, said);
      } catch {
        if (!cancelled) backlog.push(pcm);
      }
    });
  };

  const sendBacklog = async () => {
    const all = new Int16Array(backlog.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of backlog) {
      all.set(p, at);
      at += p.length;
    }
    try {
      const said = (await send(all, tailOf(text))).trim();
      if (!cancelled) text = joinText(text, said);
    } catch (err) {
      if (cancelled) return;
      const e = err instanceof Error ? err : new Error(String(err));
      throw new VoiceSessionError(e.message, text, e);
    }
  };

  return {
    add(pcm) {
      if (!finishing && !cancelled) enqueue(pcm);
    },
    finish(tail) {
      if (!finishing) {
        finishing = chain.then(async () => {
          if (cancelled) return '';
          // the tail goes out once, together with whatever failed earlier: a failed tail is not sent a second time
          if (tail.length) backlog.push(tail);
          if (backlog.length) await sendBacklog();
          return cancelled ? '' : text;
        });
      }
      return finishing;
    },
    cancel() {
      cancelled = true;
    },
  };
}
