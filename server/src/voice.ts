import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { FastifyInstance } from 'fastify';
import { DATA_DIR } from './config.ts';
import { applyReplacements, loadReplacements, logPhrase, VOICE_TERMS } from './voice-dictionary.ts';

// Voice input: the browser sends raw 16 kHz mono int16 PCM, a Python worker (faster-whisper, model small,
// installed by deploy/install-whisper.sh) turns it into text. The worker starts when the mic is pressed and
// exits after a quiet spell, so the model holds memory only while voice input is being used.

const DIR = path.join(DATA_DIR, 'whisper');
const PYTHON = path.join(DIR, 'venv', 'bin', 'python');
const INSTALLED = path.join(DIR, 'ready');
const TMP = path.join(DIR, 'tmp');
const WORKER = path.resolve(import.meta.dirname, '..', 'whisper_worker.py');

/** the same model that deploy/install-whisper.sh downloads */
const MODEL = 'small';
const IDLE_MS = 5 * 60_000;
/** one recording: the web client stops at 5 minutes */
const MAX_BYTES = 12 * 1024 * 1024;
const ANSWER_TIMEOUT_MS = 8 * 60_000;
const MIN_BYTES = 16000 * 2 * 0.3;

/** the end of the text recognized so far, which the client passes as context for the next chunk */
const PREV_CHARS = 200;

export function clampPrev(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw.slice(-PREV_CHARS);
  const c = s.charCodeAt(0);
  return (c >= 0xdc00 && c <= 0xdfff ? s.slice(1) : s).trim(); // not a lone half of an emoji
}

const MAX_PREFIX_BYTES = 1024;

/**
 * A request body is the sound, optionally behind the previous text: `?prefix=N` says the first N bytes are that text (utf-8).
 * It is not in the address because the reverse proxy logs addresses. null: the prefix makes no sense.
 */
export function splitVoiceBody(body: Buffer, rawPrefix: unknown): { prev: string; pcm: Buffer } | null {
  if (rawPrefix === undefined) return { prev: '', pcm: body };
  if (typeof rawPrefix !== 'string' || !/^\d{1,4}$/.test(rawPrefix)) return null;
  const n = Number(rawPrefix);
  if (n > MAX_PREFIX_BYTES || n > body.length) return null;
  return { prev: clampPrev(body.subarray(0, n).toString('utf8')), pcm: body.subarray(n) };
}

type Waiter ={ resolve: (text: string) => void; reject: (err: Error) => void };

/** One running Python process; its requests live with it, so a process that is going away can't fail the next one's. */
interface Worker {
  child: ChildProcess;
  ready: Promise<void>;
  waiting: Map<string, Waiter>;
}

export class Transcriber {
  private worker: Worker | null = null;
  private idle: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  available() {
    return fs.existsSync(INSTALLED);
  }

  /** Loads the model ahead of the recording: that takes a few seconds, which the user spends talking. */
  warm(): Promise<void> {
    return this.exclusive(() => this.start().ready)
  }

  transcribe(pcm: Buffer, prev = ''): Promise<string> {
    return this.exclusive(async () => {
      const worker = this.start();
      await worker.ready;
      const file = path.join(TMP, `${randomUUID()}.pcm`);
      await fs.promises.writeFile(file, pcm, { mode: 0o600 });
      try {
        return await this.ask(worker, file, prev);
      } finally {
        await fs.promises.rm(file, { force: true });
      }
    });
  }

  stop() {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = null;
    worker?.child.kill();
  }

  /** One job at a time: the worker takes all cores, and two tabs can ask together. The worker is unloaded after a quiet spell. */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const run = async () => {
      clearTimeout(this.idle);
      try {
        return await job();
      } finally {
        this.idle = setTimeout(() => this.stop(), IDLE_MS);
        this.idle.unref();
      }
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    fs.rmSync(TMP, { recursive: true, force: true }); // left by a crash; nothing is in flight here
    fs.mkdirSync(TMP, { recursive: true, mode: 0o700 });
    const child = spawn(PYTHON, ['-I', WORKER, path.join(DIR, 'models'), MODEL, VOICE_TERMS], { stdio: ['pipe', 'pipe', 'inherit'] });
    // The worker raises its own priority before importing libraries that create compute threads.
    const waiting = new Map<string, Waiter>();
    let loaded!: () => void;
    let failed!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      loaded = resolve;
      failed = reject;
    });
    const worker: Worker = { child, ready, waiting };
    this.worker = worker;
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      let msg: { ready?: boolean; id?: string; text?: string; error?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.ready) return loaded();
      const w = msg.id ? waiting.get(msg.id) : undefined;
      if (!w) return;
      waiting.delete(msg.id!);
      if (msg.error !== undefined) w.reject(new Error(msg.error));
      else w.resolve(msg.text || '');
    });
    const gone = (err: Error) => {
      if (this.worker === worker) this.worker = null;
      failed(err); // no effect once the model has loaded
      for (const w of waiting.values()) w.reject(err);
      waiting.clear();
    };
    child.on('error', gone);
    child.on('exit', (code) => gone(new Error(`whisper worker exited (${code})`)));
    return worker;
  }

  private ask(worker: Worker, file: string, prev: string): Promise<string> {
    const id = randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.waiting.delete(id);
        reject(new Error('whisper worker timed out'));
        worker.child.kill();
      }, ANSWER_TIMEOUT_MS);
      worker.waiting.set(id, {
        resolve: (text) => (clearTimeout(timer), resolve(text)),
        reject: (err) => (clearTimeout(timer), reject(err)),
      });
      worker.child.stdin!.write(`${JSON.stringify(prev ? { id, path: file, prev } : { id, path: file })}\n`);
    });
  }
}

export const transcriber = new Transcriber();

export function registerVoiceRoutes(app: FastifyInstance) {
  // its own scope: the raw-bytes parser must not apply to the other routes
  app.register(async (f) => {
    f.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_BYTES }, (_req, body, done) => done(null, body));
    // the mic was just pressed: start loading the model while the user talks
    f.post('/api/transcribe/warm', async () => {
      if (transcriber.available()) transcriber.warm().catch((err) => console.error('whisper warm-up failed', err));
      return {};
    });
    f.post('/api/transcribe', async (req, reply) => {
      if (!transcriber.available()) return reply.code(503).send({ error: 'Голосовой ввод не установлен' });
      if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: 'Нужен звук 16 кГц, 16 бит' });
      const part = splitVoiceBody(req.body, (req.query as { prefix?: unknown }).prefix);
      if (!part || part.pcm.length % 2) return reply.code(400).send({ error: 'Нужен звук 16 кГц, 16 бит' });
      const { pcm, prev } = part;
      if (pcm.length < MIN_BYTES) return { text: '' };
      try {
        const raw = await transcriber.transcribe(pcm, prev);
        const text = applyReplacements(raw, loadReplacements());
        logPhrase(raw, text);
        return { text };
      } catch (err) {
        console.error('transcription failed', err);
        return reply.code(500).send({ error: 'Не удалось распознать речь' });
      }
    });
  });
}
