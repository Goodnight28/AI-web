import { useLayoutEffect, useSyncExternalStore } from 'react';
import { api, ApiError } from './api';
import { plural } from './format';
import { navigate } from './router';
import { getState, useStore } from './store';
import { toast } from './toast';
import { prepareImagePreviews } from './imagePreviews';
import { usesComputerFiles } from './computers';

export interface FileEntry {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
  link?: boolean;
  broken?: boolean;
}

export interface DirListing {
  type: 'dir';
  path: string;
  parent: string | null;
  entries: FileEntry[];
  hidden: number;
  truncated: boolean;
}

export interface FileInfo {
  type: 'file' | 'other';
  path: string;
  parent: string | null;
  size: number;
  mtime: number;
  version: string;
  writable: boolean;
  media?: 'image' | 'video' | 'audio' | 'pdf';
  /** UTF-8 content; null — binary; absent — media or too large */
  text?: string | null;
  /** text, but too big for the editor */
  tooLarge?: boolean;
}

/** /home/dev/x → /files/home/dev/x */
export function filesUrl(p: string, line?: number) {
  const tail = p === '/' ? '' : p.slice(1).split('/').map(encodeURIComponent).join('/');
  return `/files/${tail}${line ? `?line=${line}` : ''}`;
}

export const rawUrl = (p: string, opts: { download?: boolean; v?: string } = {}) =>
  `/api/files/raw?path=${encodeURIComponent(p)}${opts.download ? '&download=1' : ''}${opts.v ? `&v=${encodeURIComponent(opts.v)}` : ''}`;
export const joinPath = (dir: string, name: string) => (dir === '/' ? '' : dir) + '/' + name;
export const parentOf = (p: string) => p.replace(/\/[^/]*\/?$/, '') || '/';
export const nameOf = (p: string) => p.split('/').filter(Boolean).pop() || '/';

export function crumbs(p: string, home?: string) {
  const out: { label: string; path: string }[] = [];
  let base = '';
  let rest = p;
  if (home && (p === home || p.startsWith(home + '/'))) {
    out.push({ label: '~', path: home });
    base = home;
    rest = p.slice(home.length);
  } else out.push({ label: '/', path: '/' });
  for (const part of rest.split('/').filter(Boolean)) {
    base += '/' + part;
    out.push({ label: part, path: base });
  }
  return out;
}

/** Opens a file from a chat; `find` (an edit's new text) is highlighted and scrolled to. */
export function openFile(p: string, opts: { line?: number; find?: string; computerId?: string } = {}) {
  const id = /^\/s\/([0-9a-f-]{36})/.exec(location.pathname)?.[1];
  if (id && usesComputerFiles(getState().sessions.get(id)?.computer)) {
    window.dispatchEvent(new CustomEvent('computer-file', { detail: { sessionId: id, path: p, ...opts } }));
    return;
  }
  navigate(filesUrl(p, opts.line), false, opts.find ? { find: opts.find } : null);
}

export function downloadFile(p: string) {
  const a = document.createElement('a');
  a.href = rawUrl(p, { download: true });
  a.download = nameOf(p);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const LAST_KEY = 'cw-files-last';
export function lastFolder(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}
export function rememberFolder(p: string) {
  try {
    localStorage.setItem(LAST_KEY, p);
  } catch {
    /* storage unavailable */
  }
}

/** Moves to the trash; what the trash can't take is deleted for good after a confirmation. */
export async function trashPath(p: string): Promise<boolean> {
  try {
    await api.post('/api/files/trash', { path: p });
    toast(`«${nameOf(p)}» — в корзине`, 'ok');
    return true;
  } catch (err) {
    const code = err instanceof ApiError ? err.data?.code : undefined;
    if (code !== 'no_trash' && code !== 'in_trash') {
      toast((err as Error).message, 'error');
      return false;
    }
    if (!window.confirm(`${(err as Error).message}. Удалить «${nameOf(p)}» навсегда?`)) return false;
    try {
      await api.post('/api/files/delete', { path: p });
      toast(`«${nameOf(p)}» удалён`, 'ok');
      return true;
    } catch (e) {
      toast((e as Error).message, 'error');
      return false;
    }
  }
}

export interface FileOperationResult {
  path: string;
  ok: boolean;
  error?: string;
  code?: string;
}

export async function fileBatch(action: 'move' | 'trash' | 'delete', paths: string[], destination?: string): Promise<FileOperationResult[]> {
  return (await api.post<{ results: FileOperationResult[] }>('/api/files/batch', { action, paths, destination })).results;
}

/** Permanent deletion is always a separate decision, including for a group. */
export async function trashPaths(paths: string[]): Promise<FileOperationResult[]> {
  const results = await fileBatch('trash', paths);
  const permanent = results.filter((r) => !r.ok && (r.code === 'no_trash' || r.code === 'in_trash'));
  if (!permanent.length) return results;
  const names = permanent.slice(0, 5).map((r) => `«${nameOf(r.path)}»`).join(', ');
  if (!window.confirm(`Корзина недоступна для ${plural(permanent.length, 'элемента', 'элементов', 'элементов')}: ${names}${permanent.length > 5 ? ', …' : ''}. Удалить их навсегда?`)) return results;
  const deleted = new Map((await fileBatch('delete', permanent.map((r) => r.path))).map((r) => [r.path, r]));
  return results.map((r) => deleted.get(r.path) || r);
}

// ---------- paths written in chat messages ----------

/** Resolves `src/a.ts`, `./a`, `~/x`, `/etc/x` against the chat's folder. */
export function resolvePath(raw: string, base: string | null | undefined, home: string | undefined): string | null {
  let p = raw;
  if (p === '~' || p.startsWith('~/')) {
    if (!home) return null;
    p = home + p.slice(1);
  } else if (!p.startsWith('/')) {
    if (!base) return null;
    p = base + '/' + p;
  }
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

const PATH_CHARS = /^[\p{L}\p{N}_.@+~/-]+$/u;

/** `server/src/index.ts:419` → path + line. Only things that look like paths; the server says if they exist. */
export function parsePathRef(text: string): { path: string; line?: number } | null {
  const s = text.trim();
  if (s.length < 3 || s.length > 300) return null;
  const m = /^(.+?)(?::(\d+)(?:[-:]\d+)?|#L(\d+)(?:-L?\d+)?)?$/.exec(s);
  if (!m) return null;
  const path = m[1];
  if (!PATH_CHARS.test(path) || path.startsWith('-') || !/\p{L}/u.test(path)) return null;
  if (!path.includes('/') && !/\.[A-Za-z0-9]{1,10}$/.test(path)) return null;
  const line = Number(m[2] || m[3]) || undefined;
  return { path, line };
}

type Kind = 'file' | 'dir' | null;
const known = new Map<string, { kind: Kind; at: number }>();
const waiting = new Map<string, ((k: Kind) => void)[]>();
let batchTimer = 0;
const KNOWN_MS = 60_000;

async function flushExists() {
  batchTimer = 0;
  const batch = [...waiting.entries()].slice(0, 300);
  for (const [p] of batch) waiting.delete(p);
  if (waiting.size) batchTimer = window.setTimeout(flushExists, 0);
  let found: Record<string, 'file' | 'dir'> = {};
  try {
    found = (await api.post<{ found: Record<string, 'file' | 'dir'> }>('/api/files/exists', { paths: batch.map(([p]) => p) })).found;
  } catch {
    /* treat as missing, retried after KNOWN_MS */
  }
  for (const [p, cbs] of batch) {
    const kind = found[p] || null;
    known.set(p, { kind, at: Date.now() });
    cbs.forEach((cb) => cb(kind));
  }
}

/** Whether a path exists; batched and cached for a minute. */
export function pathKind(p: string): Promise<Kind> {
  const k = known.get(p);
  if (k && Date.now() - k.at < KNOWN_MS) return Promise.resolve(k.kind);
  return new Promise((resolve) => {
    const list = waiting.get(p);
    if (list) list.push(resolve);
    else waiting.set(p, [resolve]);
    if (!batchTimer) batchTimer = window.setTimeout(flushExists, 60);
  });
}

function linkifyImages(root: HTMLElement, base: string | null | undefined, home: string | undefined) {
  for (const img of root.querySelectorAll<HTMLImageElement>('.md img[data-image-path]:not([data-pl])')) {
    const abs = resolvePath(img.dataset.imagePath || '', base, home);
    if (!abs) continue;
    img.dataset.pl = '1';
    img.src = rawUrl(abs);
    img.classList.add('path-link');
    img.dataset.abs = abs;
    img.title = 'Открыть изображение';
  }
}

/** Turns paths in rendered markdown (inline code, relative links) into links to the file manager. */
function linkifyPaths(root: HTMLElement, base: string, home: string | undefined) {
  const els = root.querySelectorAll<HTMLElement>('.md :not(pre) > code:not([data-pl]), .md a[data-path]:not([data-pl])');
  for (const el of els) {
    el.dataset.pl = '1';
    const ref = parsePathRef(el.tagName === 'A' ? el.dataset.path || '' : el.textContent || '');
    const abs = ref && resolvePath(ref.path, base, home);
    if (!ref || !abs) continue;
    void pathKind(abs).then((kind) => {
      if (!kind || !el.isConnected) return;
      el.classList.add('path-link');
      el.dataset.abs = abs;
      if (ref.line) el.dataset.line = String(ref.line);
      el.title = kind === 'dir' ? 'Открыть папку' : ref.line ? `Открыть файл на строке ${ref.line}` : 'Открыть файл';
    });
  }
}

/** Watches a container (a chat, a markdown preview) and links file paths as they render. */
export function useFileLinks(root: HTMLElement | null, base: string | null | undefined) {
  const home = useStore((s) => s.bootstrap?.home);
  useLayoutEffect(() => {
    if (!root) return;
    let t = 0;
    const images = () => {
      linkifyImages(root, base, home);
      prepareImagePreviews(root);
    };
    const run = () => {
      t = 0;
      if (base) linkifyPaths(root, base, home);
    };
    images();
    run();
    const mo = new MutationObserver(() => {
      images();
      if (!t) t = window.setTimeout(run, 120);
    });
    mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    return () => {
      mo.disconnect();
      clearTimeout(t);
    };
  }, [root, base, home]);
}

/** Click on a linked path (from handleMarkdownClick). */
export function followPathLink(target: HTMLElement): boolean {
  const link = target.closest<HTMLElement>('.path-link');
  if (!link?.dataset.abs) return false;
  if (getSelection()?.toString()) return true; // selecting the text, not following
  openFile(link.dataset.abs, { line: Number(link.dataset.line) || undefined });
  return true;
}

// ---------- uploads ----------

export interface UploadItem {
  file: File;
  name: string;
  overwrite: boolean;
}

export interface UploadState {
  dir: string;
  names: string[];
  index: number;
  /** bytes of finished files + the current one's progress */
  sent: number;
  total: number;
}

let upload: UploadState | null = null;
let uploadXhr: XMLHttpRequest | null = null;
let cancelled = false;
/** bumps after every finished file, so an open folder refreshes */
let uploadTick = 0;
const uploadListeners = new Set<() => void>();
const uploadEmit = () => uploadListeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  uploadListeners.add(l);
  return () => uploadListeners.delete(l);
};

export const useUpload = () => useSyncExternalStore(subscribe, () => upload);
export const useUploadTick = () => useSyncExternalStore(subscribe, () => uploadTick);

function putFile(url: string, file: File, onProgress: (loaded: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    uploadXhr = xhr;
    xhr.open('PUT', url);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-cw', '1');
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let msg = '';
      try {
        msg = JSON.parse(xhr.responseText).error;
      } catch {
        /* not json */
      }
      reject(new ApiError(xhr.status, msg || xhr.statusText || `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('Нет связи с сервером'));
    xhr.onabort = () => reject(new Error('Отменено'));
    xhr.send(file);
  });
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  e.returnValue = '';
}

/** One file at a time: progress stays readable, and a failure doesn't take the rest down. */
export async function startUpload(dir: string, items: UploadItem[]) {
  if (upload || !items.length) return;
  cancelled = false;
  upload = { dir, names: items.map((i) => i.name), index: 0, sent: 0, total: items.reduce((s, i) => s + i.file.size, 0) };
  uploadEmit();
  window.addEventListener('beforeunload', onBeforeUnload);
  const errors: string[] = [];
  let done = 0;
  let base = 0;
  for (let k = 0; k < items.length && !cancelled; k++) {
    const it = items[k];
    upload = { ...upload, index: k, sent: base };
    uploadEmit();
    try {
      await putFile(`/api/files/upload?path=${encodeURIComponent(joinPath(dir, it.name))}${it.overwrite ? '&overwrite=1' : ''}`, it.file, (loaded) => {
        upload = { ...upload!, sent: base + Math.min(loaded, it.file.size) };
        uploadEmit();
      });
      done++;
    } catch (err) {
      if (!cancelled) errors.push(`${it.name}: ${(err as Error).message}`);
    }
    base += it.file.size;
    uploadTick++;
    uploadEmit();
  }
  upload = null;
  uploadXhr = null;
  window.removeEventListener('beforeunload', onBeforeUnload);
  uploadEmit();
  if (errors.length) toast(`Не загрузилось — ${errors.join('; ')}`, 'error', 8000);
  else if (cancelled) toast(done ? `Загрузка отменена, успели ${plural(done, 'файл', 'файла', 'файлов')}` : 'Загрузка отменена');
  else toast(`Загружено: ${plural(done, 'файл', 'файла', 'файлов')}`, 'ok');
}

export function cancelUpload() {
  cancelled = true;
  uploadXhr?.abort();
}

/** "name (1).ext", "name (2).ext", … — the first one not taken */
export function freeName(name: string, taken: Set<string>) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; ; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!taken.has(n)) return n;
  }
}
