// Finds where to cut a recording into chunks: a pause after enough speech, or, if the speaker never pauses,
// the quietest spot shortly before the chunk gets too long. Pure: no browser APIs, the server tests import it.

export const RATE = 16000;
/** 20 ms of samples */
export const FRAME = 320;
const FRAME_MS = 20;
export const PAUSE_MS = 700;
export const MIN_SPEECH_MS = 3000;
export const FORCE_MS = 25000;
/** a forced cut is looked for in this much of the segment's end */
const FORCE_SEARCH_MS = 5000;
const QUIET_WINDOW_FRAMES = 10; // 200 ms
const MIN_SILENCE_RMS = 300;
const MAX_SILENCE_RMS = 1000;

/**
 * `samples[from..to)` is the audio not sent yet. Returns where the next chunk starts
 * (`from < cut <= to`, the chunk is `samples.slice(from, cut)`), or null if it is not time to cut.
 */
export function findCut(samples: Int16Array, from: number, to: number): number | null {
  const frames = Math.floor((to - from) / FRAME);
  if (frames <= 0) return null;

  const rms = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const start = from + f * FRAME;
    for (let i = start; i < start + FRAME; i++) sum += samples[i] * samples[i];
    rms[f] = Math.sqrt(sum / FRAME);
  }

  // silence is relative to the room noise, bounded so continuous speech is never taken for silence
  const floor = Float32Array.from(rms).sort()[Math.floor(frames * 0.1)];
  const silent = Math.min(MAX_SILENCE_RMS, Math.max(MIN_SILENCE_RMS, 3 * floor));

  let trailing = 0;
  while (trailing < frames && rms[frames - 1 - trailing] < silent) trailing++;
  if (trailing === frames) return null; // nothing but silence: nothing to send
  if ((frames - trailing) * FRAME_MS < MIN_SPEECH_MS) return null;
  if (trailing * FRAME_MS >= PAUSE_MS) return to;

  if (frames * FRAME_MS >= FORCE_MS) {
    const first = Math.max(0, frames - FORCE_SEARCH_MS / FRAME_MS);
    let best = -1;
    let bestSum = Infinity;
    for (let start = first; start + QUIET_WINDOW_FRAMES <= frames; start++) {
      let sum = 0;
      for (let f = start; f < start + QUIET_WINDOW_FRAMES; f++) sum += rms[f];
      if (sum < bestSum) {
        bestSum = sum;
        best = start;
      }
    }
    if (best >= 0) return from + (best + QUIET_WINDOW_FRAMES / 2) * FRAME;
  }
  return null;
}
