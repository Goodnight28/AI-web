import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { ComputerBinding, ComputerPeer } from './protocol.ts';

export type TransferSpec = { direction: 'to_mac' | 'to_vps'; vpsPath: string; macPath: string };
type Direction = TransferSpec['direction'];
type Receipt = { bytes: number; sha256: string };
const LIMIT = 512 * 1024 * 1024;
const CHUNK = 720 * 1024; // Leave room for base64 and the request envelope within 1 MiB.
const IDLE_MS = 60_000;
const FIELDS: Record<string, string[]> = {
  start: ['direction', 'path', 'bytes'], chunk: ['offset', 'data'], finish: ['sha256'], abort: [],
};

function requireValid(value: unknown, message = 'Некорректные данные передачи файла'): asserts value {
  if (!value) throw new Error(message);
}

function checkAccess(binding: ComputerBinding, direction: Direction) {
  requireValid(direction === 'to_mac' || direction === 'to_vps');
  requireValid(binding?.workspace === 'vps' && (binding.access === 'write' || binding.access === 'commands' ||
    (direction === 'to_vps' && binding.access === 'read')), 'Нет доступа к передаче файла на этом Mac');
  const identifier = (id: unknown) => typeof id === 'string' && /^[\w-]{1,100}$/.test(id);
  requireValid([binding.id, binding.computerId, binding.rootId].every(identifier) &&
    (binding.sessionId === undefined || identifier(binding.sessionId)) &&
    (binding.revision === undefined || (Number.isSafeInteger(binding.revision) && binding.revision >= 0)) &&
    typeof binding.cwd === 'string' && path.isAbsolute(binding.cwd) && !binding.cwd.includes('\0'));
}

function size(value: unknown): number {
  requireValid(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= LIMIT,
    'Недопустимый размер файла. Максимальный размер — 512 МиБ.');
  return value;
}

function checkPath(value: string) {
  requireValid(typeof value === 'string' && value.trim() && value.length <= 4096 && !/[\x00-\x1f]/.test(value) &&
    !value.endsWith('/') && !value.split('/').includes('..') && path.basename(value) !== '.', 'Укажите путь к файлу внутри выбранной папки');
}

const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: Stats, b: Stats) => sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

interface FileSide {
  root: string;
  destination?: string;
  name: string;
  handle: FileHandle;
  snapshot: Stats;
  bytes: number;
  offset: number;
  hash: ReturnType<typeof createHash>;
}

async function checkParent(name: string) {
  const dir = path.dirname(name);
  requireValid(await fs.realpath(dir) === dir, 'Символические ссылки в пути передачи запрещены');
}

// Paths come from the tool. Roots always come from the chat or the Mac's local grant.
async function openFile(root: string, value: string, expected?: number, alias = root): Promise<FileSide> {
  checkPath(value);
  requireValid(typeof root === 'string' && path.isAbsolute(root) && (await fs.lstat(root)).isDirectory(),
    'Рабочая папка недоступна или является символической ссылкой');
  const canonical = await fs.realpath(root);
  const absolute = path.resolve(alias, value);
  const inside = (dir: string) => absolute.startsWith(dir.endsWith('/') ? dir : dir + '/');
  requireValid(inside(canonical) || inside(alias), 'Файл находится вне выбранной папки');
  const target = inside(canonical) ? absolute : path.join(canonical, path.relative(alias, absolute));
  requireValid(target !== canonical);
  await checkParent(target);
  const existing = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  });
  const writing = expected !== undefined;
  if (writing) {
    size(expected);
    requireValid(!existing, 'Файл назначения уже существует');
  } else {
    requireValid(existing && existing.isFile(), 'Источник должен быть обычным файлом без символических ссылок');
    size(existing.size);
  }
  const name = writing ? path.join(path.dirname(target), '.ai-web-' + randomUUID() + '.part') : target;
  const flags = writing ? constants.O_CREAT | constants.O_EXCL | constants.O_RDWR : constants.O_RDONLY | constants.O_NONBLOCK;
  const handle = await fs.open(name, flags | constants.O_NOFOLLOW, 0o600);
  try {
    const initial = await handle.stat();
    await checkParent(name);
    requireValid(initial.isFile() && sameFile(initial, await fs.lstat(name)) && (!existing || sameFile(initial, existing)),
      'Файл изменился при открытии');
    return { root: canonical, destination: writing ? target : undefined, name, handle, snapshot: initial,
      bytes: expected ?? size(initial.size), offset: 0, hash: createHash('sha256') };
  } catch (error) {
    if (writing) await discardTemporary(name, handle);
    await handle.close();
    throw error;
  }
}

async function discardTemporary(name: string, handle: FileHandle) {
  try {
    await checkParent(name);
    if (sameFile(await handle.stat(), await fs.lstat(name))) await fs.unlink(name);
  } catch { /* The temporary name may already be gone. Never remove a replacement. */ }
}

async function release(file?: FileSide) {
  if (!file) return;
  if (file.destination) await discardTemporary(file.name, file.handle);
  await file.handle.close();
}

async function readAt(file: FileSide, offset: number, data: Buffer) {
  for (let n = 0; n < data.length;) {
    const { bytesRead } = await file.handle.read(data, n, data.length - n, offset + n);
    requireValid(bytesRead, 'Файл изменился во время передачи');
    n += bytesRead;
  }
  file.hash.update(data);
}

async function readChunk(file: FileSide): Promise<string> {
  requireValid(!file.destination && file.offset < file.bytes);
  const data = Buffer.allocUnsafe(Math.min(CHUNK, file.bytes - file.offset));
  await readAt(file, file.offset, data);
  file.offset += data.length;
  return data.toString('base64');
}

async function writeChunk(file: FileSide, encoded: unknown) {
  const length = Math.min(CHUNK, file.bytes - file.offset);
  requireValid(file.destination && length > 0 && typeof encoded === 'string' && encoded.length === 4 * Math.ceil(length / 3));
  const data = Buffer.from(encoded, 'base64');
  requireValid(data.length === length && data.toString('base64') === encoded);
  for (let n = 0; n < data.length;) {
    const { bytesWritten } = await file.handle.write(data, n, data.length - n, file.offset + n);
    requireValid(bytesWritten, 'Не удалось записать файл');
    n += bytesWritten;
  }
  file.offset += data.length;
}

async function receipt(file: FileSide, check: () => void): Promise<Receipt> {
  requireValid(file.offset === file.bytes, 'Файл передан не полностью');
  if (file.destination) {
    // Hash the staged file itself. A concurrent edit must not be published under the sender's digest.
    await file.handle.sync();
    file.snapshot = await file.handle.stat();
    const buffer = Buffer.allocUnsafe(Math.min(file.bytes, CHUNK));
    for (let offset = 0; offset < file.bytes; offset += CHUNK) {
      check();
      await readAt(file, offset, buffer.subarray(0, file.bytes - offset));
    }
  }
  const stat = await file.handle.stat();
  requireValid(stat.size === file.bytes && unchanged(stat, file.snapshot), 'Файл изменился во время передачи');
  return { bytes: file.bytes, sha256: file.hash.digest('hex') };
}

// link creates the final name atomically or fails if another process won the race.
async function publish(file: FileSide, check: () => void) {
  requireValid(file.destination);
  await checkParent(file.name);
  const staged = await fs.lstat(file.name);
  requireValid(unchanged(staged, file.snapshot) && staged.nlink === 1, 'Временный файл изменился');
  check();
  await fs.link(file.name, file.destination);
}

/** Only this receipt leaves the transfer channel. File data never enters the tool journal. */
export async function transferFile(spec: TransferSpec, vpsRoot: string, binding: ComputerBinding, peer: ComputerPeer,
  check: () => void): Promise<Receipt> {
  check();
  requireValid(spec && Object.keys(spec).every(k => ['direction', 'macPath', 'vpsPath'].includes(k)));
  const { direction, macPath, vpsPath } = spec;
  checkAccess(binding, direction);
  checkPath(macPath);
  checkPath(vpsPath);
  const id = randomUUID();
  const upload = direction === 'to_mac';
  let local: FileSide | undefined;
  let remote = false;
  async function request(action: string, fields: object) {
    check();
    remote = true;
    const result = await peer.request('transfer', { binding, id, action, ...fields }, 30_000);
    check();
    return result;
  }
  try {
    if (upload) local = await openFile(vpsRoot, vpsPath);
    const started = await request('start', { direction, path: macPath, ...(local && { bytes: local.bytes }) });
    const bytes = size(started?.bytes);
    if (!local) local = await openFile(vpsRoot, vpsPath, bytes);
    requireValid(local.bytes === bytes);
    while (local.offset < bytes) {
      check();
      const offset = local.offset;
      if (upload) {
        const ack = await request('chunk', { offset, data: await readChunk(local) });
        requireValid(ack?.offset === local.offset);
      } else {
        const chunk = await request('chunk', { offset });
        await writeChunk(local, chunk?.data);
      }
    }
    const result = await receipt(local, check);
    const ack = await request('finish', { sha256: result.sha256 });
    requireValid(ack?.bytes === bytes && ack.sha256 === result.sha256, 'Контрольная сумма переданного файла не совпадает');
    remote = false;
    if (!upload) await publish(local, check);
    check();
    return result;
  } finally {
    if (remote) await peer.request('transfer', { binding, id, action: 'abort' }, 2000).catch(() => {});
    await release(local);
  }
}

interface Transfer {
  direction: Direction;
  grant: string;
  file?: FileSide;
  timer?: NodeJS.Timeout;
  pending?: Promise<unknown>;
  closing?: Promise<void>;
}

/** Mac side. One in-flight request per transfer, with short-lived handles on disconnect. */
export class TransferReceiver {
  private transfers = new Map<string, Transfer>();
  private resolveRoot: (binding: ComputerBinding) => Promise<string>;
  constructor(resolveRoot: TransferReceiver['resolveRoot']) { this.resolveRoot = resolveRoot; }

  busy() { return this.transfers.size > 0; }

  private drop(id: string, transfer: Transfer) {
    clearTimeout(transfer.timer);
    return transfer.closing ??= (async () => {
      try {
        await transfer.pending?.catch(() => {});
        await release(transfer.file);
      } finally { this.transfers.delete(id); }
    })();
  }

  async close() {
    await Promise.all([...this.transfers].map(([id, transfer]) => this.drop(id, transfer)));
  }

  async handle(params: any): Promise<any> {
    requireValid(params && typeof params === 'object' && typeof params.id === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(params.id));
    const { id, binding, action } = params;
    requireValid(typeof action === 'string' && Object.hasOwn(FIELDS, action) &&
      Object.keys(params).every(k => ['id', 'binding', 'action'].includes(k) || FIELDS[action].includes(k)));
    const current = this.transfers.get(id);
    const direction = action === 'start' ? params.direction : current?.direction;
    checkAccess(binding, direction);
    const grant = JSON.stringify([binding.id, binding.computerId, binding.rootId, binding.cwd, binding.sessionId, binding.access, binding.revision]);
    if (action === 'start') {
      requireValid(!current && this.transfers.size < 8, 'Передача уже запущена или исчерпан лимит одновременных передач');
    } else {
      requireValid(current && current.grant === grant, 'Передача не найдена или доступ изменился');
      if (action === 'abort') { await this.drop(id, current); return { ok: true }; }
      requireValid(!current.pending && !current.closing, 'Передача уже обрабатывается');
    }
    const transfer: Transfer = current ?? { direction, grant };
    this.transfers.set(id, transfer);
    clearTimeout(transfer.timer);
    try {
      transfer.pending = this.process(transfer, params);
      const result = await transfer.pending;
      if (action === 'finish') await this.drop(id, transfer);
      else if (!transfer.closing) {
        transfer.timer = setTimeout(() => void this.drop(id, transfer).catch(() => {}), IDLE_MS).unref();
      }
      return result;
    } catch (error) {
      await this.drop(id, transfer);
      throw error;
    } finally { transfer.pending = undefined; }
  }

  private async process(transfer: Transfer, params: any) {
    const { action, binding } = params;
    const check = () => requireValid(!transfer.closing, 'Передача отменена');
    const root = await this.resolveRoot(binding);
    check();
    const upload = transfer.direction === 'to_mac';
    if (action === 'start') {
      requireValid(upload || params.bytes === undefined);
      transfer.file = await openFile(root, params.path, upload ? size(params.bytes) : undefined, binding.cwd);
      check();
      return { bytes: transfer.file.bytes };
    }
    const file = transfer.file;
    requireValid(file && root === file.root, 'Доступ к рабочей папке изменился');
    if (action === 'chunk') {
      requireValid(params.offset === file.offset);
      if (upload) {
        await writeChunk(file, params.data);
        return { offset: file.offset };
      }
      requireValid(params.data === undefined);
      const data = await readChunk(file);
      check();
      return { data };
    }
    requireValid(action === 'finish' && typeof params.sha256 === 'string' && /^[a-f0-9]{64}$/.test(params.sha256));
    const result = await receipt(file, check);
    requireValid(result.sha256 === params.sha256, 'Контрольная сумма переданного файла не совпадает');
    if (upload) {
      requireValid(await this.resolveRoot(binding) === file.root, 'Доступ к рабочей папке изменился');
      await publish(file, check);
    }
    return result;
  }
}
