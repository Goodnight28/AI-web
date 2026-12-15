import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.ts';

// What speech recognition got wrong is fixed in two places, both plain files in the data directory so they change without a deploy:
// - voice-terms.txt: words for Whisper's prompt (the worker reads it when it starts), for the few it confuses most;
// - voice-replacements.json: "heard" → "meant" rules applied to the recognized text, with no limit on size.
// Every recognized phrase is also appended to voice-log.jsonl (text only, no sound), so the dictionary can be reviewed against what was actually sent.

export const VOICE_LOG = path.join(DATA_DIR, 'voice-log.jsonl');
export const VOICE_REPLACEMENTS = path.join(DATA_DIR, 'voice-replacements.json');
export const VOICE_TERMS = path.join(DATA_DIR, 'voice-terms.txt');

export interface Replacement {
  from: string;
  to: string;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Rules run in order; a rule matches whole words only and ignores case. */
export function applyReplacements(text: string, rules: Replacement[]): string {
  let out = text;
  for (const { from, to } of rules) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(from)}(?![\\p{L}\\p{N}])`, 'giu');
    out = out.replace(re, () => to);
  }
  return out;
}

/** Anything that is not a pair of strings is dropped: a hand-edited file must not break dictation. */
export function parseReplacements(raw: unknown): Replacement[] {
  if (!Array.isArray(raw)) return [];
  const rules: Replacement[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { from, to } = item as Record<string, unknown>;
    if (typeof from !== 'string' || typeof to !== 'string') continue;
    const f = from.trim();
    if (f && f.length <= 100 && to.length <= 200) rules.push({ from: f, to });
  }
  return rules;
}

let cache: { mtime: number; rules: Replacement[] } | undefined;

export function loadReplacements(file = VOICE_REPLACEMENTS): Replacement[] {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (cache && cache.mtime === mtime) return cache.rules;
    const rules = parseReplacements(JSON.parse(fs.readFileSync(file, 'utf8')));
    cache = { mtime, rules };
    return rules;
  } catch {
    cache = undefined;
    return [];
  }
}

const pendingLogs = new Map<string, Promise<void>>();

/** One line per recognized phrase. `text` is what the user got and is written only when a rule changed `raw`, Whisper's own answer. */
export function logPhrase(raw: string, text: string, file = VOICE_LOG): void {
  if (!raw) return;
  const line = JSON.stringify(text === raw ? { t: new Date().toISOString(), raw } : { t: new Date().toISOString(), raw, text });
  const prev = pendingLogs.get(file) ?? Promise.resolve();
  const next = prev
    .then(() => fs.promises.appendFile(file, line + '\n', { mode: 0o600 }))
    .catch((err: Error) => {
      console.error('voice log failed', err.message); // dictation goes on without the journal
    })
    .finally(() => {
      if (pendingLogs.get(file) === next) pendingLogs.delete(file);
    });
  pendingLogs.set(file, next);
}
