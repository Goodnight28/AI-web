import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.ts';
import { state, type GeminiContext } from '../state.ts';
import { oneLine, type SessionSummary } from '../transcripts.ts';

const DIRECTORY = path.join(DATA_DIR, 'gemini-chats');
const find = (id: string) => state.data.geminiChats?.[id];
const filename = (id: string) => path.join(DIRECTORY, `${id}.jsonl`);

export const geminiHistory = {
  find,
  file(id: string) { return find(id) ? filename(id) : undefined; },
  list(): SessionSummary[] {
    return Object.entries(state.data.geminiChats ?? {}).map(([id, chat]) => ({
      id, engine: 'gemini', cwd: chat.cwd, projectDir: chat.cwd, title: chat.title || chat.firstPrompt || 'Чат Gemini',
      firstPrompt: chat.firstPrompt, lastPrompt: chat.lastPrompt, prompts: chat.prompts, createdAt: chat.createdAt, updatedAt: chat.updatedAt,
      titleSource: chat.title ? (chat.titleSource ?? 'custom') : chat.firstPrompt ? 'prompt' : 'none',
      contextTokens: chat.context?.used, contextWindow: chat.context?.size,
      cost: 0, tokens: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, size: 0,
    }));
  },
  create(id: string, cwd: string) {
    fs.mkdirSync(DIRECTORY, { recursive: true, mode: 0o700 });
    fs.writeFileSync(filename(id), '', { flag: 'wx', mode: 0o600 });
    const now = Date.now();
    (state.data.geminiChats ??= {})[id] = { cwd, createdAt: now, updatedAt: now, prompts: 0 };
    state.data.engines[id] = 'gemini';
    state.save();
  },
  fork(sourceId: string, newId: string, cwd: string) {
    const src = find(sourceId);
    if (!src) throw new Error('Чат Gemini не найден');
    fs.mkdirSync(DIRECTORY, { recursive: true, mode: 0o700 });
    const srcFile = filename(sourceId);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, filename(newId), fs.constants.COPYFILE_EXCL);
    else fs.writeFileSync(filename(newId), '', { flag: 'wx', mode: 0o600 });
    fs.chmodSync(filename(newId), 0o600);
    const now = Date.now();
    (state.data.geminiChats ??= {})[newId] = {
      cwd,
      createdAt: now,
      updatedAt: now,
      prompts: src.prompts,
      ...(src.title ? { title: src.title, titleSource: src.titleSource } : {}),
      ...(src.firstPrompt ? { firstPrompt: src.firstPrompt } : {}),
      ...(src.lastPrompt ? { lastPrompt: src.lastPrompt } : {}),
      ...(src.lastEntry ? { lastEntry: src.lastEntry } : {}),
      ...(src.context ? { context: { ...src.context } } : {}),
    };
    state.data.engines[newId] = 'gemini';
    state.save();
  },
  discard(id: string) {
    if (state.data.geminiChats) delete state.data.geminiChats[id];
    delete state.data.engines[id];
    delete state.data.sessionSettings[id];
    fs.rmSync(filename(id), { force: true });
    state.save();
  },
  bind(id: string, nativeId: string) {
    const chat = find(id);
    if (!chat) throw new Error('Чат Gemini не найден');
    chat.nativeId = nativeId;
    state.saveNow();
  },
  setContext(id: string, context: GeminiContext) {
    const chat = find(id);
    if (!chat) return;
    chat.context = context;
    state.save();
  },
  rename(id: string, title: string) {
    const chat = find(id);
    if (!chat) throw new Error('Чат Gemini не найден');
    chat.title = title;
    chat.titleSource = 'custom';
    state.save();
  },
  renameIfUnnamed(id: string, title: string, source: 'ai' | 'custom' = 'ai'): boolean {
    const chat = find(id);
    if (!chat || chat.title) return false;
    chat.title = title;
    chat.titleSource = source;
    state.save();
    return true;
  },
  append(id: string, entry: { uuid: string } & Record<string, unknown>, prompt?: string) {
    const chat = find(id);
    if (!chat) throw new Error('Чат Gemini не найден');
    const now = Date.now();
    fs.appendFileSync(filename(id), JSON.stringify({ ...entry, parentUuid: chat.lastEntry ?? null, timestamp: new Date(now).toISOString() }) + '\n');
    chat.lastEntry = entry.uuid;
    chat.updatedAt = now;
    if (prompt !== undefined) {
      chat.lastPrompt = oneLine(prompt) || '[вложение]';
      chat.firstPrompt ??= chat.lastPrompt;
      chat.prompts++;
    }
    state.saveNow();
  },
};
