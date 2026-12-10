import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export interface ChatImage { mediaType: string; data: Buffer }

export function imageMediaType(input: any): string {
  const mime = /^data:(image\/(?:png|jpeg|gif|webp));base64,/.exec(input.url ?? '')?.[1];
  if (mime) return mime;
  const ext = /\.(jpe?g|gif|webp)$/i.exec(input.path ?? input.savedPath ?? '')?.[1]?.toLowerCase();
  return ext ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : 'image/png';
}

/** Изображения из локального просмотра, встроенной генерации, MCP или динамического инструмента. */
export function outputImages(item: any): any[] {
  if (item.type === 'imageView') return typeof item.path === 'string' ? [{ type: 'localImage', path: item.path }] : [];
  if (item.type === 'imageGeneration') return item.status === 'completed' && (item.result || item.savedPath) ? [item] : [];
  const content = item.type === 'mcpToolCall' ? item.result?.content : item.type === 'dynamicToolCall' ? item.contentItems : null;
  if (!Array.isArray(content)) return [];
  return content.flatMap((c: any) => {
    if (c?.type === 'inputImage' && typeof c.imageUrl === 'string') return [{ type: 'image', url: c.imageUrl }];
    if (c?.type === 'image' && typeof c.data === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(c.mimeType)) return [{ type: 'image', url: `data:${c.mimeType};base64,${c.data}` }];
    if (c?.type === 'resource' && typeof c.resource?.blob === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(c.resource.mimeType)) return [{ type: 'image', url: `data:${c.resource.mimeType};base64,${c.resource.blob}` }];
    return [];
  });
}

export async function generatedImage(item: any, readImage = localImage): Promise<ChatImage | null> {
  const saved = item.savedPath ? await readImage(item.savedPath) : null;
  if (saved) return saved;
  return typeof item.result === 'string' ? inlineImage(item.result.startsWith('data:') ? item.result : `data:image/png;base64,${item.result}`) : null;
}

/** Проверяем формат, чтобы ссылка из истории не могла выдать обычный текстовый файл. */
function imageOf(data: Buffer): ChatImage | null {
  let mediaType: string;
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mediaType = 'image/png';
  else if (data[0] === 255 && data[1] === 216 && data[2] === 255) mediaType = 'image/jpeg';
  else if (/^GIF8[79]a$/.test(data.subarray(0, 6).toString('ascii'))) mediaType = 'image/gif';
  else if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') mediaType = 'image/webp';
  else return null;
  return { mediaType, data };
}

export function inlineImage(url: unknown): ChatImage | null {
  if (typeof url !== 'string') return null;
  const match = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(url);
  return match ? imageOf(Buffer.from(match[1], 'base64')) : null;
}

export async function localImage(file: string): Promise<ChatImage | null> {
  try { return imageOf(await readFile(file)); } catch { return null; }
}

/** Codex сохраняет байты картинки в response_item, а её исходный id — в следующем UserMessage. */
export async function rolloutImage(file: string, itemId: string, index: number): Promise<ChatImage | null> {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let images: unknown[] = [];
  try {
    for await (const line of lines) {
      let r: any;
      try { r = JSON.parse(line); } catch { continue; }
      const p = r?.payload;
      if (r.type === 'response_item' && p?.type === 'message' && p.role === 'user') {
        images = (p.content ?? []).filter((c: any) => c.type === 'input_image').map((c: any) => c.image_url);
      }
      if (r.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'UserMessage') {
        if (p.item.id === itemId) return inlineImage(images[index]);
        images = [];
      }
    }
  } catch { return null; }
  finally { lines.close(); stream.destroy(); }
  return null;
}
