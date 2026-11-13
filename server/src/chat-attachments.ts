import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.ts';
import type { UserContent } from './engine.ts';

const DIRECTORY = 'chat-attachments';
const MAX_MB = 20;
const ROOT = path.resolve(DATA_DIR, DIRECTORY);
const MAX_ATTACHMENTS = 8;
const BATCH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLOT = /^[0-7]$/;
const HEADER = 'Files attached by the user (paths on this machine):\n';

export interface ChatFile {
  batch: string;
  slot: string;
  name: string;
}

interface Upload {
  name: string;
  data: string;
}

export class AttachmentError extends Error {
  readonly status: number;
  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && !!name && name !== '.' && name !== '..' &&
    Buffer.byteLength(name) <= 255 && !/[\/\\\x00-\x1f\x7f\uD800-\uDFFF]/u.test(name);
}

function fileRef(batch: string, slot: string, name: string): ChatFile | null {
  return BATCH.test(batch) && SLOT.test(slot) && validName(name) ? { batch, slot, name } : null;
}

export function parseChatUploads(value: unknown, content: UserContent | null): Upload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new AttachmentError(400, 'Некорректный список вложений');
  const pictures = Array.isArray(content) ? content.filter((b) => b.type === 'image') : [];
  if (value.length + pictures.length > MAX_ATTACHMENTS) {
    throw new AttachmentError(400, 'К сообщению можно прикрепить до 8 файлов');
  }
  let total = pictures.reduce((bytes, image) => bytes + Buffer.byteLength(image.source.data, 'base64'), 0);
  const files = value.map((file) => {
    if (!validName(file?.name)) throw new AttachmentError(400, 'Некорректное имя вложения');
    const data = file.data;
    if (typeof data !== 'string' || data.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(data.replace(/={1,2}$/, ''))) {
      throw new AttachmentError(400, 'Некорректные данные вложения');
    }
    total += Buffer.byteLength(data, 'base64');
    return { name: file.name, data };
  });
  if (total > MAX_MB * 1024 * 1024) throw new AttachmentError(413, `Вложения занимают больше ${MAX_MB} МБ`);
  return files;
}

export async function saveChatUploads(content: UserContent | null, files: Upload[]) {
  if (!files.length) return { content, discard: undefined };
  const dir = path.join(ROOT, randomUUID());
  const discard = () => fs.rm(dir, { recursive: true, force: true });
  const paths: string[] = [];
  try {
    for (const [i, file] of files.entries()) {
      const folder = path.join(dir, String(i));
      const target = path.join(folder, file.name);
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      await fs.writeFile(target, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: 0o600 });
      paths.push(target);
    }
  } catch (err) {
    await discard().catch(() => {});
    throw new AttachmentError(503, 'Не удалось сохранить вложения', { cause: err });
  }
  return { content: withChatFiles(content, paths), discard };
}

/** Store file references in the CLI's user message so they survive a restart or fork. */
function withChatFiles(content: UserContent | null, paths: string[]): UserContent {
  const blocks = Array.isArray(content) ? content.filter((b) => b.type === 'image') : [];
  const text = typeof content === 'string' ? content : content?.find((b) => b.type === 'text')?.text ?? '';
  return [...blocks, { type: 'text', text: (text ? text + '\n\n' : '') + HEADER + JSON.stringify(paths) }];
}

export function splitChatFiles(text: string): { text: string; files?: ChatFile[] } {
  const start = text.lastIndexOf(HEADER);
  if (start === -1 || (start > 0 && text[start - 1] !== '\n')) return { text };
  try {
    const paths: unknown = JSON.parse(text.slice(start + HEADER.length));
    if (!Array.isArray(paths) || !paths.length || paths.length > MAX_ATTACHMENTS) return { text };
    const files: ChatFile[] = [];
    for (const target of paths) {
      if (typeof target !== 'string' || !path.isAbsolute(target)) return { text };
      const [dir, batch, slot, name] = target.split('/').slice(-4);
      const ref = dir === DIRECTORY && fileRef(batch, slot, name);
      if (!ref) return { text };
      files.push(ref);
    }
    const message = start > 0 && text.slice(start - 2, start) === '\n\n' ? start - 2 : start;
    return { text: text.slice(0, message), files };
  } catch {
    return { text };
  }
}

export function chatPromptPreview(prompt: string): string {
  const { text, files } = splitChatFiles(prompt);
  return text.trim() || files?.map((file) => file.name).join(', ') || '';
}

export async function readChatUpload(batch: string, slot: string, name: string): Promise<Buffer | null> {
  const ref = fileRef(batch, slot, name);
  if (!ref) return null;
  const target = path.join(ROOT, ref.batch, ref.slot, ref.name);
  try {
    return await fs.readFile(target);
  } catch {
    return null;
  }
}
