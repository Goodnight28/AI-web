import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply } from 'fastify';

// The file manager: browse, view, edit, upload, rename, trash. Everything runs as the
// service user, so it can reach exactly what a terminal can.

const MAX_ENTRIES = 5000;
/** text files up to this size open in the editor */
const TEXT_LIMIT = 5 * 1024 * 1024;
const UPLOAD_LIMIT = 1024 * 1024 * 1024;

const execFileP = promisify(execFile);
const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

/** Shown inline only as these types; everything else is a download. */
const INLINE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', heic: 'image/heic', heif: 'image/heif',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf',
};

// A served file shares the app's origin: an SVG (or anything a browser might render as a page)
// must not run scripts there. `sandbox` gives the document an opaque origin and no scripts.
const SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
// Chrome's PDF viewer is an embedded plugin, which `sandbox` / `object-src 'none'` would block.
// PDF scripts can't reach the page's origin, so the PDF only gets the framing ban.
const PDF_CSP = "frame-ancestors 'none'";

export const TRASH = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash');

const ext = (p: string) => path.extname(p).slice(1).toLowerCase();

function mediaKind(p: string): 'image' | 'video' | 'audio' | 'pdf' | undefined {
  const t = INLINE_TYPES[ext(p)];
  if (!t) return undefined;
  if (t === 'application/pdf') return 'pdf';
  return t.split('/')[0] as 'image' | 'video' | 'audio';
}

function absPath(v: unknown): string | null {
  return typeof v === 'string' && path.isAbsolute(v) && v.length < 4096 && !v.includes('\0') ? path.resolve(v) : null;
}

function validName(v: unknown): v is string {
  return typeof v === 'string' && !!v && v !== '.' && v !== '..' && !/[/\0]/.test(v) && Buffer.byteLength(v) <= 255;
}

const tmpName = (dir: string, kind: string) => path.join(dir, `.cw-${kind}-${randomBytes(6).toString('hex')}`);

function fail(reply: FastifyReply, status: number, error: string, extra?: Record<string, unknown>) {
  return reply.code(status).send({ error, ...extra });
}

function fileError(err: unknown): { status: number; error: string; code?: string } {
  const code = (err as NodeJS.ErrnoException).code;
  if (err instanceof TrashError) return { status: code === 'forbidden' ? 400 : 409, error: err.message, code };
  const errors: Record<string, [number, string]> = {
    ENOENT: [404, 'Не найдено'], EACCES: [403, 'Нет доступа'], EPERM: [403, 'Нет доступа'],
    EROFS: [403, 'Диск только для чтения'], EEXIST: [409, 'Уже есть файл или папка с таким именем'],
    ENOTEMPTY: [409, 'Уже есть файл или папка с таким именем'], ENOTDIR: [400, 'Это не папка'],
    EISDIR: [400, 'Это папка'], ENOSPC: [507, 'На диске нет места'], EDQUOT: [507, 'На диске нет места'],
    ENAMETOOLONG: [400, 'Слишком длинное имя'], EINVAL: [400, 'Недопустимая операция'],
  };
  const [status, error] = errors[code || ''] || [500, (err as Error).message];
  return { status, error };
}

function fsFail(reply: FastifyReply, err: unknown) {
  const { status, error, code } = fileError(err);
  return fail(reply, status, error, code ? { code } : undefined);
}

const version = (st: fs.BigIntStats) => `${st.mtimeNs}-${st.size}`;

/** UTF-8 text or null. A BOM stays in the string, so saving keeps it. */
function decodeText(buf: Buffer): string | null {
  if (buf.subarray(0, 8192).includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

async function looksLikeText(p: string): Promise<boolean> {
  const fh = await fs.promises.open(p, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    // the cut may split a multi-byte character: only NUL bytes decide
    return !buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

async function listDir(dir: string, showHidden: boolean) {
  const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
  let hidden = 0;
  const visible = dirents.filter((d) => {
    if (showHidden || !d.name.startsWith('.')) return true;
    hidden++;
    return false;
  });
  const entries = await Promise.all(
    visible.slice(0, MAX_ENTRIES).map(async (d) => {
      const link = d.isSymbolicLink();
      const st = await fs.promises.stat(path.join(dir, d.name)).catch(() => null);
      return {
        name: d.name,
        dir: st ? st.isDirectory() : d.isDirectory(),
        size: st?.isFile() ? st.size : 0,
        mtime: st ? Math.round(st.mtimeMs) : 0,
        ...(link && { link: true }),
        ...(link && !st && { broken: true }),
      };
    }),
  );
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || collator.compare(a.name, b.name));
  return { entries, hidden, truncated: visible.length > MAX_ENTRIES };
}

export function disposition(kind: 'inline' | 'attachment', name: string) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Atomic replace (temp file + rename) when it changes nothing but the content; in place otherwise. */
async function writeText(file: string, content: string, st: fs.BigIntStats | null) {
  if (!st) {
    await fs.promises.writeFile(file, content, { flag: 'wx' });
    return;
  }
  // A rename would split hard links and hand someone else's file over to us.
  if (Number(st.nlink) === 1 && Number(st.uid) === process.getuid?.()) {
    const tmp = tmpName(path.dirname(file), 'save');
    try {
      await fs.promises.writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
      await fs.promises.chmod(tmp, Number(st.mode) & 0o7777);
      await fs.promises.rename(tmp, file);
      return;
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      // a folder we can't write to may still hold a file we can
      if ((err as NodeJS.ErrnoException).code !== 'EACCES' && (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    }
  }
  await fs.promises.writeFile(file, content);
}

/** rm -rf that also gets through read-only folders (Go's module cache, for one). */
async function forceRemove(p: string) {
  try {
    await fs.promises.rm(p, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw err;
    await execFileP('chmod', ['-R', 'u+rwX', '--', p]).catch(() => {});
    await fs.promises.rm(p, { recursive: true, force: true });
  }
}

// ---------- trash (freedesktop.org Trash spec, home trash only) ----------

class TrashError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function localIso(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** "name.txt", "name (2).txt", … */
function trashName(base: string, i: number) {
  if (Buffer.byteLength(base) > 200) base = Buffer.from(base).subarray(0, 200).toString().replace(/\uFFFD+$/, '');
  if (i === 1) return base;
  const e = path.extname(base);
  return `${base.slice(0, base.length - e.length)} (${i})${e}`;
}

async function moveToTrash(p: string) {
  p = await canonicalEntry(p);
  const home = os.homedir();
  if (p === '/' || p === home || p === TRASH || TRASH.startsWith(p + '/')) throw new TrashError('forbidden', 'Эту папку нельзя удалить');
  if (p.startsWith(TRASH + '/')) throw new TrashError('in_trash', 'Это уже в корзине');
  await fs.promises.lstat(p);
  const filesDir = path.join(TRASH, 'files');
  const infoDir = path.join(TRASH, 'info');
  await fs.promises.mkdir(filesDir, { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(infoDir, { recursive: true, mode: 0o700 });
  for (let i = 1; i < 10_000; i++) {
    const name = trashName(path.basename(p), i);
    const info = path.join(infoDir, `${name}.trashinfo`);
    let fh: FileHandle;
    try {
      fh = await fs.promises.open(info, 'wx', 0o600); // claims the name
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    const dest = path.join(filesDir, name);
    try {
      if (await fs.promises.lstat(dest).then(() => true, () => false)) {
        await fh.close();
        await fs.promises.unlink(info);
        continue;
      }
      await fh.writeFile(`[Trash Info]\nPath=${p.split('/').map(encodeURIComponent).join('/')}\nDeletionDate=${localIso()}\n`);
      await fh.close();
      await fs.promises.rename(p, dest);
      return dest;
    } catch (err) {
      await fh.close().catch(() => {});
      await fs.promises.unlink(info).catch(() => {});
      if ((err as NodeJS.ErrnoException).code === 'EXDEV') throw new TrashError('no_trash', 'Корзина не работает для другого диска');
      throw err;
    }
  }
  throw new Error('В корзине слишком много файлов с таким именем');
}

export async function trashStats(): Promise<{ path: string; size: number; count: number }> {
  const filesDir = path.join(TRASH, 'files');
  const names = await fs.promises.readdir(filesDir).catch(() => [] as string[]);
  if (!names.length) return { path: TRASH, size: 0, count: 0 };
  let out = '';
  try {
    out = (await execFileP('du', ['-s', '--block-size=1', '--', filesDir], { timeout: 60_000 })).stdout;
  } catch (err) {
    out = (err as { stdout?: string }).stdout || ''; // unreadable corners: du still prints a total
  }
  return { path: TRASH, size: Number(out.split(/\s/)[0]) || 0, count: names.length };
}

async function emptyTrash() {
  let failed = 0;
  for (const sub of ['files', 'info']) {
    const dir = path.join(TRASH, sub);
    const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
    for (const n of names) await forceRemove(path.join(dir, n)).catch(() => failed++);
  }
  await fs.promises.rm(path.join(TRASH, 'directorysizes'), { force: true }).catch(() => {});
  return failed;
}

async function removeTrashInfo(p: string) {
  if (path.dirname(p) === path.join(TRASH, 'files')) {
    await fs.promises.rm(path.join(TRASH, 'info', `${path.basename(p)}.trashinfo`), { force: true });
  }
}

/** Preserve a symlink entry while resolving aliases in its parent path. */
async function canonicalEntry(p: string) {
  return path.join(await fs.promises.realpath(path.dirname(p)), path.basename(p));
}

async function deletePath(p: string) {
  p = await canonicalEntry(p);
  if (p === '/' || p === os.homedir() || TRASH.startsWith(p + '/') || p === TRASH) {
    throw new TrashError('forbidden', 'Эту папку нельзя удалить');
  }
  await fs.promises.lstat(p);
  await forceRemove(p);
  await removeTrashInfo(p);
}

async function movePath(p: string, destination: string) {
  // Resolve parents, not the source itself: moving a symlink must move the link.
  const source = await canonicalEntry(p);
  const dir = await fs.promises.realpath(destination);
  if (source === '/' || source === os.homedir() || source === TRASH || TRASH.startsWith(source + '/')) {
    throw new TrashError('forbidden', 'Эту папку нельзя перенести');
  }
  const st = await fs.promises.lstat(source);
  if (!(await fs.promises.stat(dir)).isDirectory()) throw Object.assign(new Error(), { code: 'ENOTDIR' });
  if (path.dirname(source) === dir) throw new TrashError('same_folder', 'Уже находится в этой папке');
  if (st.isDirectory() && (dir === source || dir.startsWith(source + '/'))) {
    throw new TrashError('descendant', 'Нельзя перенести папку внутрь самой себя');
  }
  const dest = path.join(dir, path.basename(source));
  const exists = () => fs.promises.lstat(dest).then(() => true, (err) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  });
  if (await exists()) throw Object.assign(new Error(), { code: 'EEXIST' });
  // GNU mv uses renameat2(RENAME_NOREPLACE), closing the check/rename race. It
  // also handles transfers across disks. -T never nests into an existing folder.
  await execFileP('mv', ['--no-clobber', '--no-target-directory', '--', source, dest]);
  const remains = await fs.promises.lstat(source).then(() => true, (err) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  });
  // --no-clobber skips a raced-in destination without a nonzero exit status.
  if (remains) throw Object.assign(new Error(), { code: 'EEXIST' });
  await removeTrashInfo(source);
}

// ---------- routes ----------

export function registerFileRoutes(app: FastifyInstance) {
  app.post('/api/files/batch', async (req, reply) => {
    const b = (req.body || {}) as { action?: unknown; paths?: unknown; destination?: unknown };
    if (typeof b.action !== 'string' || !['move', 'trash', 'delete'].includes(b.action) || !Array.isArray(b.paths) || !b.paths.length || b.paths.length > MAX_ENTRIES) {
      return fail(reply, 400, 'Нужны действие и список файлов (до 5000)');
    }
    const paths = b.paths.map(absPath);
    const destination = b.action === 'move' ? absPath(b.destination) : null;
    if (paths.some((p) => !p) || (b.action === 'move' && !destination)) return fail(reply, 400, 'Нужен абсолютный путь');
    const results: { path: string; ok: boolean; error?: string; code?: string }[] = [];
    for (const p of new Set(paths as string[])) {
      try {
        if (b.action === 'move') await movePath(p, destination!);
        else if (b.action === 'trash') await moveToTrash(p);
        else await deletePath(p);
        results.push({ path: p, ok: true });
      } catch (err) {
        const { error, code } = fileError(err);
        results.push({ path: p, ok: false, error, ...(code && { code }) });
      }
    }
    return { results };
  });

  /** A folder's listing, or a file's details with its text when it is UTF-8 and not too big. */
  app.get('/api/files', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const p = q.path ? absPath(q.path) : os.homedir();
    if (!p) return fail(reply, 400, 'Нужен абсолютный путь');
    const parent = p === '/' ? null : path.dirname(p);
    try {
      let st = await fs.promises.stat(p, { bigint: true });
      if (st.isDirectory()) return { type: 'dir', path: p, parent, ...(await listDir(p, q.hidden === '1')) };
      const writable = await fs.promises.access(p, fs.constants.W_OK).then(() => true, () => false);
      const info = { type: 'file', path: p, parent, size: Number(st.size), mtime: Math.round(Number(st.mtimeMs)), version: version(st), writable };
      if (!st.isFile()) return { ...info, type: 'other' };
      const media = mediaKind(p);
      if (media && !(media === 'image' && ext(p) === 'svg')) return { ...info, media };
      if (st.size > TEXT_LIMIT) return { ...info, media, tooLarge: await looksLikeText(p) };
      // read, then check nothing changed meanwhile: the version must belong to this text
      for (let attempt = 0; ; attempt++) {
        const buf = await fs.promises.readFile(p);
        const after = await fs.promises.stat(p, { bigint: true });
        if (version(after) === version(st) || attempt === 2) {
          return { ...info, size: Number(after.size), mtime: Math.round(Number(after.mtimeMs)), version: version(after), media, text: decodeText(buf) };
        }
        st = after;
      }
    } catch (err) {
      return fsFail(reply, err);
    }
  });

  /** Cheap check for changes while a file is open. */
  app.get('/api/files/stat', async (req, reply) => {
    const p = absPath((req.query as Record<string, string>).path);
    if (!p) return fail(reply, 400, 'Нужен абсолютный путь');
    try {
      const st = await fs.promises.stat(p, { bigint: true });
      return { version: version(st), size: Number(st.size), mtime: Math.round(Number(st.mtimeMs)) };
    } catch (err) {
      return fsFail(reply, err);
    }
  });

  /** Which of these paths exist (links to files in chat messages). */
  app.post('/api/files/exists', async (req) => {
    const b = (req.body || {}) as { paths?: unknown };
    const paths = Array.isArray(b.paths) ? b.paths.slice(0, 300) : [];
    const found: Record<string, 'file' | 'dir'> = {};
    await Promise.all(
      paths.map(async (v) => {
        const p = absPath(v);
        if (!p) return;
        const st = await fs.promises.stat(p).catch(() => null);
        if (st) found[v as string] = st.isDirectory() ? 'dir' : 'file';
      }),
    );
    return { found };
  });

  /** The bytes, with Range support (Safari won't play video without it). */
  app.get('/api/files/raw', { compress: false }, async (req, reply) => {
    const q = req.query as Record<string, string>;
    const p = absPath(q.path);
    if (!p) return fail(reply, 400, 'Нужен абсолютный путь');
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(p);
    } catch (err) {
      return fsFail(reply, err);
    }
    if (!st.isFile()) return fail(reply, 400, 'Это не файл');
    const name = path.basename(p);
    const type = q.download === '1' ? undefined : INLINE_TYPES[ext(name)];
    reply.header('content-type', type || 'application/octet-stream');
    reply.header('content-disposition', disposition(type ? 'inline' : 'attachment', name));
    reply.header('content-security-policy', type === 'application/pdf' ? PDF_CSP : SANDBOX_CSP);
    reply.header('accept-ranges', 'bytes');
    reply.header('last-modified', st.mtime.toUTCString());
    reply.header('cache-control', 'private, no-cache');
    if (!st.size) return reply.header('content-length', 0).send(Buffer.alloc(0));
    let start = 0;
    let end = st.size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        if (m[2]) end = Math.min(Number(m[2]), st.size - 1);
      } else start = Math.max(0, st.size - Number(m[2]));
      if (start > end) return reply.code(416).header('content-range', `bytes */${st.size}`).send();
      reply.code(206).header('content-range', `bytes ${start}-${end}/${st.size}`);
    }
    reply.header('content-length', end - start + 1);
    return reply.send(fs.createReadStream(p, { start, end }));
  });

  /** Saves the editor's text. `version` guards against overwriting someone else's change. */
  app.post('/api/files/save', async (req, reply) => {
    const b = (req.body || {}) as { path?: unknown; content?: unknown; version?: unknown };
    const p = absPath(b.path);
    if (!p || typeof b.content !== 'string') return fail(reply, 400, 'Нужны путь и текст');
    try {
      const real = await fs.promises.realpath(p).catch(() => p);
      const st = await fs.promises.stat(real, { bigint: true }).catch((err) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (st && !st.isFile()) return fail(reply, 400, 'Это не обычный файл');
      if (typeof b.version === 'string' && (!st || version(st) !== b.version)) {
        return fail(reply, 409, st ? 'Файл изменился на диске' : 'Файл удалён с диска', { version: st ? version(st) : null });
      }
      await writeText(real, b.content, st);
      const after = await fs.promises.stat(real, { bigint: true });
      return { version: version(after), size: Number(after.size), mtime: Math.round(Number(after.mtimeMs)) };
    } catch (err) {
      return fsFail(reply, err);
    }
  });

  app.post('/api/files/create', async (req, reply) => {
    const b = (req.body || {}) as { parent?: unknown; name?: unknown; dir?: unknown };
    const parent = absPath(b.parent);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!parent) return fail(reply, 400, 'Нужен абсолютный путь');
    if (!validName(name)) return fail(reply, 400, 'Недопустимое имя');
    const p = path.join(parent, name);
    try {
      if (b.dir) await fs.promises.mkdir(p);
      else await fs.promises.writeFile(p, '', { flag: 'wx' });
    } catch (err) {
      return fsFail(reply, err);
    }
    return { path: p };
  });

  app.post('/api/files/rename', async (req, reply) => {
    const b = (req.body || {}) as { path?: unknown; name?: unknown };
    const p = absPath(b.path);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!p || p === '/') return fail(reply, 400, 'Нужен абсолютный путь');
    if (!validName(name)) return fail(reply, 400, 'Недопустимое имя');
    const dest = path.join(path.dirname(p), name);
    if (dest === p) return { path: p };
    try {
      await fs.promises.lstat(p);
      // rename() silently replaces an existing file
      if (await fs.promises.lstat(dest).then(() => true, () => false)) return fail(reply, 409, 'Уже есть файл или папка с таким именем');
      await fs.promises.rename(p, dest);
    } catch (err) {
      return fsFail(reply, err);
    }
    return { path: dest };
  });

  app.post('/api/files/trash', async (req, reply) => {
    const p = absPath(((req.body || {}) as { path?: unknown }).path);
    if (!p) return fail(reply, 400, 'Нужен абсолютный путь');
    try {
      await moveToTrash(p);
    } catch (err) {
      if (err instanceof TrashError) return fail(reply, err.code === 'forbidden' ? 400 : 409, err.message, { code: err.code });
      return fsFail(reply, err);
    }
    return { ok: true };
  });

  /** Deletes for good: for what the trash can't take (another disk, the trash itself). */
  app.post('/api/files/delete', async (req, reply) => {
    const p = absPath(((req.body || {}) as { path?: unknown }).path);
    if (!p) return fail(reply, 400, 'Нужен абсолютный путь');
    try {
      await deletePath(p);
    } catch (err) {
      return fsFail(reply, err);
    }
    return { ok: true };
  });

  app.get('/api/trash', async () => trashStats());

  app.post('/api/trash/empty', async () => {
    const failed = await emptyTrash();
    return { ...(await trashStats()), failed };
  });

  // Uploads stream straight to disk: the body is never buffered, so the global body limit
  // doesn't apply. A temp file next to the target means no half-written file is left behind.
  app.register(async (f) => {
    f.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    f.put('/api/files/upload', async (req, reply) => {
      const q = req.query as Record<string, string>;
      const target = absPath(q.path);
      if (!target || !validName(path.basename(target))) return fail(reply, 400, 'Недопустимый путь');
      const length = Number(req.headers['content-length']);
      if (length > UPLOAD_LIMIT) return fail(reply, 413, 'Файл больше 1 ГБ');
      const existing = await fs.promises.stat(target).catch(() => null);
      if (existing?.isDirectory()) return fail(reply, 409, 'Есть папка с таким именем', { exists: true });
      if (existing && q.overwrite !== '1') return fail(reply, 409, 'Файл с таким именем уже есть', { exists: true });
      const dest = existing ? await fs.promises.realpath(target) : target;
      const tmp = tmpName(path.dirname(dest), 'upload');
      let received = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          received += chunk.length;
          cb(received > UPLOAD_LIMIT ? new Error('Файл больше 1 ГБ') : null, chunk);
        },
      });
      try {
        await pipeline((req.body as Readable | undefined) ?? Readable.from([]), counter, fs.createWriteStream(tmp, { flags: 'wx' }));
        if (Number.isFinite(length) && received !== length) throw new Error('Загрузка оборвалась');
        if (existing) {
          await fs.promises.chmod(tmp, existing.mode & 0o7777);
          await fs.promises.rename(tmp, dest);
        } else {
          try {
            await fs.promises.link(tmp, dest); // fails if the name got taken meanwhile
            await fs.promises.unlink(tmp);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err;
            await fs.promises.rename(tmp, dest); // no hard links on this filesystem
          }
        }
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        return fsFail(reply, err);
      }
      const st = await fs.promises.stat(dest);
      return { path: target, size: st.size };
    });
  });
}
