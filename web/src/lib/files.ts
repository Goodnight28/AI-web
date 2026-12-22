import { useLayoutEffect, useSyncExternalStore } from 'react';
import { api, ApiError } from './api';
import { plural } from './format';
import { navigate } from './router';
import { getState, useStore } from './store';
import { toast } from './toast';
import { prepareImagePreviews } from './imagePreviews';
import { usesComputerFiles } from './computers';
import { filesUrl, parsePathRef, resolvePath, type OpenFileOptions, type PathRef } from './filePreview';
export { filesUrl, parsePathRef, resolvePath, type OpenFileOptions, type PathRef } from './filePreview';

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

type FilePreviewHandler = (path: string, opts: OpenFileOptions) => void;
let previewHandler: FilePreviewHandler | null = null;

/** Registers the in-chat side preview panel while a chat view is mounted. */
export function setFilePreviewHandler(fn: FilePreviewHandler | null): () => void {
  previewHandler = fn;
  return () => {
    if (previewHandler === fn) previewHandler = null;
  };
}

/** Opens a file; inside a chat opens the side preview panel unless `fullPage` is set. */
export function openFile(p: string, opts: OpenFileOptions = {}) {
  const id = /^\/s\/([0-9a-f-]{36})/.exec(location.pathname)?.[1];
  if (id && (opts.computerId || usesComputerFiles(getState().sessions.get(id)?.computer))) {
    window.dispatchEvent(new CustomEvent('computer-file', { detail: { sessionId: id, path: p, ...opts } }));
    return;
  }
  if (!opts.fullPage && previewHandler) {
    previewHandler(p, opts);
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

type Kind = 'file' | 'dir' | null;
const known = new Map<string, { kind: Kind; at: number }>();
const waiting = new Map<string, ((k: Kind) => void)[]>();
let batchTimer = 0;
const KNOWN_FOUND_MS = 60_000;
const KNOWN_MISSING_MS = 3_000;

async function flushExists() {
  batchTimer = 0;
  const batch = [...waiting.entries()].slice(0, 300);
  for (const [p] of batch) waiting.delete(p);
  if (waiting.size) batchTimer = window.setTimeout(flushExists, 0);
  let found: Record<string, 'file' | 'dir'> = {};
  try {
    found = (await api.post<{ found: Record<string, 'file' | 'dir'> }>('/api/files/exists', { paths: batch.map(([p]) => p) })).found;
  } catch {
    /* treat as missing, retried after KNOWN_MISSING_MS */
  }
  for (const [p, cbs] of batch) {
    const kind = found[p] || null;
    known.set(p, { kind, at: Date.now() });
    cbs.forEach((cb) => cb(kind));
  }
}

/** Updates the cached existence kind (e.g. after the preview panel loads or gets 404). */
export function markPathKind(p: string, kind: Kind) {
  known.set(p, { kind, at: Date.now() });
}

/** Whether a path exists; batched and cached (briefly for misses so freshly created files appear quickly). */
export function pathKind(p: string, opts: { fresh?: boolean } = {}): Promise<Kind> {
  if (!opts.fresh) {
    const k = known.get(p);
    if (k && Date.now() - k.at < (k.kind ? KNOWN_FOUND_MS : KNOWN_MISSING_MS)) return Promise.resolve(k.kind);
  } else {
    known.delete(p);
  }
  return new Promise((resolve) => {
    const list = waiting.get(p);
    if (list) list.push(resolve);
    else waiting.set(p, [resolve]);
    if (!batchTimer) batchTimer = window.setTimeout(flushExists, opts.fresh ? 0 : 60);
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

function readAnchorRef(el: HTMLElement): PathRef | null {
  const rawPath = (el.dataset.path || '').trim();
  if (!rawPath || rawPath.length > 4096 || /[\0\r\n]/.test(rawPath)) return null;
  const line = Number(el.dataset.line) || undefined;
  const endLine = Number(el.dataset.endLine) || undefined;
  const hash = el.dataset.hash || undefined;
  return {
    path: rawPath,
    ...(line ? { line } : {}),
    ...(endLine ? { endLine } : {}),
    ...(hash ? { hash } : {}),
  };
}

function setPathMeta(el: HTMLElement, abs: string, ref: PathRef, kind: 'file' | 'dir' | null) {
  el.classList.add('path-link');
  el.dataset.pl = '1';
  delete el.dataset.plMiss;
  el.dataset.abs = abs;
  if (el.tagName === 'A') el.setAttribute('href', filesUrl(abs, ref.line));
  if (ref.line) el.dataset.line = String(ref.line);
  else delete el.dataset.line;
  if (ref.endLine) el.dataset.endLine = String(ref.endLine);
  else delete el.dataset.endLine;
  if (ref.hash) el.dataset.hash = ref.hash;
  else delete el.dataset.hash;
  el.title = kind === 'dir'
    ? 'Открыть папку'
    : ref.line
      ? (ref.endLine ? `Открыть файл на строках ${ref.line}–${ref.endLine}` : `Открыть файл на строке ${ref.line}`)
      : 'Открыть файл';
}

/** Turns paths in rendered markdown (inline code, file:// and relative links) into clickable preview links. */
function linkifyPaths(root: HTMLElement, base: string | null | undefined, home: string | undefined) {
  const now = Date.now();
  const baseKey = base || '';
  const els = root.querySelectorAll<HTMLElement>(
    '.md :not(pre) > code:not([data-pl]), .md :not(pre) > code[data-pl="miss"], .md a[data-path]:not([data-pl]), .md a[data-path][data-pl="miss"]',
  );
  for (const el of els) {
    const isAnchor = el.tagName === 'A';
    // Inline code inside a markdown link belongs to that link, not a separate relative path.
    if (!isAnchor && el.closest('a')) {
      el.dataset.pl = '1';
      continue;
    }
    if (el.dataset.pl === 'miss' && el.dataset.plBase === baseKey) {
      if (now - Number(el.dataset.plMiss || 0) < KNOWN_MISSING_MS) continue;
    }
    const ref = isAnchor ? readAnchorRef(el) : parsePathRef(el.textContent || '');
    if (!ref) {
      el.dataset.pl = '1';
      continue;
    }
    const abs = resolvePath(ref.path, base, home);
    // Relative path before chat cwd is known: leave unmarked so it resolves once cwd loads.
    if (!abs) continue;
    el.dataset.pl = 'pending';
    el.dataset.plBase = baseKey;
    const isFileUri = isAnchor && el.dataset.fileUri === '1';
    if (isFileUri) {
      setPathMeta(el, abs, ref, 'file');
    } else if (isAnchor) {
      // Preserve the resolved path and internal href so keyboard focus and clicks keep working even if the file is created later.
      el.dataset.abs = abs;
      el.setAttribute('href', filesUrl(abs, ref.line));
      if (ref.line) el.dataset.line = String(ref.line);
      if (ref.endLine) el.dataset.endLine = String(ref.endLine);
      if (ref.hash) el.dataset.hash = ref.hash;
    }
    void pathKind(abs).then((kind) => {
      if (!el.isConnected) return;
      if (kind) {
        setPathMeta(el, abs, ref, kind);
      } else {
        el.dataset.pl = 'miss';
        el.dataset.plMiss = String(Date.now());
      }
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
      linkifyPaths(root, base, home);
    };
    const onVisible = () => {
      if (!document.hidden) run();
    };
    images();
    run();
    const mo = new MutationObserver(() => {
      images();
      if (!t) t = window.setTimeout(run, 120);
    });
    mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    window.addEventListener('focus', run);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mo.disconnect();
      clearTimeout(t);
      window.removeEventListener('focus', run);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [root, base, home]);
}

/** Click on a linked path (from handleMarkdownClick). */
export function followPathLink(target: HTMLElement, opts: { fullPage?: boolean } = {}): boolean {
  const link = target.closest<HTMLElement>('.path-link, a[data-path][data-abs]');
  if (link?.dataset.abs) {
    if (getSelection()?.toString()) return true; // selecting the text, not following
    const abs = link.dataset.abs;
    const line = Number(link.dataset.line) || undefined;
    const endLine = Number(link.dataset.endLine) || undefined;
    const hash = link.dataset.hash || undefined;
    if (link.dataset.pl === 'miss' && link.tagName === 'A') {
      // Re-verify freshly so a file created after the initial render upgrades to .path-link right away.
      void pathKind(abs, { fresh: true }).then((kind) => {
        if (kind && link.isConnected) setPathMeta(link, abs, { path: abs, line, endLine, hash }, kind);
      });
    }
    openFile(abs, { line, endLine, hash, fullPage: opts.fullPage });
    return true;
  }
  // Fallback if an explicit file:// link is clicked before the debounced MutationObserver pass runs.
  const rawLink = target.closest<HTMLElement>('a[data-path][data-file-uri="1"]');
  if (rawLink?.dataset.path) {
    if (getSelection()?.toString()) return true;
    const ref = readAnchorRef(rawLink);
    const abs = ref && resolvePath(ref.path, null, undefined);
    if (abs) {
      openFile(abs, { line: ref.line, endLine: ref.endLine, hash: ref.hash, fullPage: opts.fullPage });
      return true;
    }
  }
  return false;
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
