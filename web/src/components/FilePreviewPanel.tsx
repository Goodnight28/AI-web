import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import {
  downloadFile,
  filesUrl,
  joinPath,
  markPathKind,
  nameOf,
  parentOf,
  rawUrl,
  useFileLinks,
  type DirListing,
  type FileInfo,
  type OpenFileOptions,
} from '../lib/files';
import {
  clampPreviewWidth,
  defaultPreviewMode,
  maxPreviewWidth,
  previewKindFor,
  type PreviewTab,
} from '../lib/filePreview';
import { bytes, fmtDateTime, plural, relTime, shortPath } from '../lib/format';
import { copyWithToast, handleMarkdownClick, scrollToMarkdownHash } from '../lib/markdown';
import { navigate } from '../lib/router';
import { useStore } from '../lib/store';
import type { EditorHandle } from './CodeEditor';
import { MarkdownContent } from './MarkdownContent';
import {
  IconBack,
  IconCopy,
  IconDownload,
  IconExternal,
  IconFile,
  IconFolder,
  IconImage,
  IconReset,
  IconSearch,
  IconX,
} from './icons';

const CodeEditor = lazy(() =>
  import('./CodeEditor')
    .then((m) => ({ default: m.CodeEditor }))
    .catch((err) => {
      location.reload();
      throw err;
    }),
);

const coarse = typeof matchMedia !== 'undefined' && matchMedia('(hover: none)').matches;
const extOf = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] || '').toLowerCase();
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg', 'heic', 'heif']);
const WIDTH_KEY = 'cw-preview-width';
const WRAP_KEY = 'cw-files-wrap';

function readStoredWidth(): number | null {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(n) && n >= 320 ? n : null;
  } catch {
    return null;
  }
}

function readStoredWrap(): boolean {
  try {
    const s = localStorage.getItem(WRAP_KEY);
    return s === null ? coarse : s === '1';
  } catch {
    return coarse;
  }
}

function displaySubpath(path: string, cwd: string | null | undefined, home: string | undefined): string {
  const dir = parentOf(path);
  if (cwd && (dir === cwd || dir.startsWith(cwd + '/'))) {
    const rel = dir.slice(cwd.length).replace(/^\/+/, '');
    return rel || nameOf(cwd);
  }
  return shortPath(dir, home);
}

/** Width occupied by other docked right-side panels (e.g. SubagentsPanel) inside `.chat-layout`. */
function siblingPanelWidth(panel: HTMLElement): number {
  const parent = panel.parentElement;
  if (!parent) return 0;
  let total = 0;
  for (const child of Array.from(parent.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (
      child === panel ||
      child.classList.contains('chat') ||
      child.classList.contains('page') ||
      child.classList.contains('file-preview-scrim')
    ) {
      continue;
    }
    const style = getComputedStyle(child);
    if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') continue;
    total += child.getBoundingClientRect().width;
  }
  return total;
}

function MdPreviewBody({ text, base, hash, rev }: { text: string; base: string; hash?: string; rev: number }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFileLinks(root, base);

  useEffect(() => {
    if (!root || !hash) return;
    const frame = requestAnimationFrame(() => {
      scrollToMarkdownHash(root, hash);
    });
    return () => cancelAnimationFrame(frame);
  }, [root, text, hash, rev]);

  return (
    <div className="file-preview-md" ref={setRoot}>
      <div className="md" onClick={handleMarkdownClick}>
        <MarkdownContent text={text} cache={false} />
      </div>
    </div>
  );
}

function SvgPreviewBody({ text }: { text: string }) {
  const url = useMemo(() => URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' })), [text]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <div className="files-media checker">
      <img src={url} alt="" />
    </div>
  );
}

function DirPreviewBody({ listing, onOpen }: { listing: DirListing; onOpen: (path: string) => void }) {
  return (
    <div className="file-preview-dir">
      {listing.parent && (
        <button type="button" className="file-preview-dir-row" onClick={() => onOpen(listing.parent!)}>
          <span className="files-icon dir"><IconBack size={16} /></span>
          <span className="ellipsis">..</span>
        </button>
      )}
      {listing.entries.map((e) => (
        <button
          key={e.name}
          type="button"
          className={`file-preview-dir-row${e.broken ? ' broken' : ''}`}
          onClick={() => onOpen(joinPath(listing.path, e.name))}
        >
          <span className={`files-icon${e.dir ? ' dir' : ''}`}>
            {e.dir ? <IconFolder size={16} /> : IMAGE_EXT.has(extOf(e.name)) ? <IconImage size={16} /> : <IconFile size={16} />}
          </span>
          <span className="file-preview-dir-name ellipsis">
            {e.name}
            {e.link && <span className="files-link"> ↗</span>}
          </span>
          <span className="file-preview-dir-meta">
            {!e.dir && <span>{bytes(e.size)}</span>}
          </span>
        </button>
      ))}
      {!listing.entries.length && (
        <div className="files-note-empty">
          {listing.hidden ? `Здесь только скрытые файлы (${listing.hidden})` : 'Папка пуста'}
        </div>
      )}
      {listing.truncated && <div className="files-note-empty">Показаны не все файлы — их слишком много</div>}
    </div>
  );
}

export interface FilePreviewPanelProps {
  tabs: PreviewTab[];
  active: PreviewTab;
  cwd?: string | null;
  onSelect: (path: string) => void;
  onCloseTab: (path: string) => void;
  onClose: () => void;
  onOpenPath: (path: string, opts?: OpenFileOptions) => void;
}

export default function FilePreviewPanel({
  tabs,
  active,
  cwd,
  onSelect,
  onCloseTab,
  onClose,
  onOpenPath,
}: FilePreviewPanelProps) {
  const home = useStore((s) => s.bootstrap?.home);
  const path = active.path;
  const [data, setData] = useState<DirListing | FileInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [broken, setBroken] = useState(false);
  const [mode, setMode] = useState<'preview' | 'code'>(() =>
    defaultPreviewMode(path, true, { line: active.line, find: active.find }),
  );
  const [wrap, setWrap] = useState(readStoredWrap);
  const [width, setWidth] = useState<number | null>(readStoredWidth);
  const [maxW, setMaxW] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);

  const panelRef = useRef<HTMLElement>(null);
  const editorRef = useRef<EditorHandle>(null);
  const seqRef = useRef(0);
  const versionRef = useRef<string | null>(null);
  const dataRef = useRef<DirListing | FileInfo | null>(null);
  dataRef.current = data;

  const currentData = data && data.path === path ? data : null;
  const stale = !currentData;
  const isFile = currentData?.type === 'file' || currentData?.type === 'other';
  const fileInfo = isFile ? currentData : null;
  const isText = Boolean(fileInfo && typeof fileInfo.text === 'string');
  const previewKind = fileInfo ? previewKindFor(fileInfo.path, isText) : null;

  // Reset per-file display mode whenever the active tab or its target changes.
  useEffect(() => {
    setMode(defaultPreviewMode(path, true, { line: active.line, find: active.find }));
  }, [path, active.rev, active.line, active.find]);

  const load = useCallback(
    async (quiet = false) => {
      const n = ++seqRef.current;
      if (!quiet) {
        setLoading(true);
        setError(null);
        setDeleted(false);
        setBroken(false);
      }
      try {
        const res = await api.get<DirListing | FileInfo>(`/api/files?path=${encodeURIComponent(path)}`);
        if (n !== seqRef.current) return;
        markPathKind(res.path, res.type === 'dir' ? 'dir' : 'file');
        const prev = dataRef.current;
        if (
          quiet &&
          prev?.type === 'file' &&
          res.type === 'file' &&
          prev.path === res.path &&
          typeof res.text === 'string' &&
          editorRef.current
        ) {
          editorRef.current.replaceText(res.text, { preserveReveal: true });
        }
        versionRef.current = res.type === 'dir' ? null : res.version;
        setData(res);
        setError(null);
        setDeleted(false);
      } catch (err) {
        if (n !== seqRef.current) return;
        if (err instanceof ApiError && err.status === 404) markPathKind(path, null);
        if (quiet && err instanceof ApiError && err.status === 404) {
          setDeleted(true);
        } else if (!quiet) {
          setData(null);
          setError((err as Error).message || 'Не удалось загрузить файл');
        }
      } finally {
        if (n === seqRef.current) setLoading(false);
      }
    },
    [path],
  );

  useEffect(() => {
    versionRef.current = null;
    void load(false);
  }, [load]);

  // Live refresh if the agent or terminal updates the file on disk while previewing.
  useEffect(() => {
    if (!currentData || currentData.type !== 'file') return;
    let stop = false;
    let busy = false;
    const check = async () => {
      if (stop || document.hidden || busy) return;
      busy = true;
      try {
        const st = await api.get<{ version: string }>(`/api/files/stat?path=${encodeURIComponent(path)}`);
        if (stop) return;
        if (versionRef.current && st.version !== versionRef.current) {
          await load(true);
        } else {
          setDeleted(false);
        }
      } catch (err) {
        if (!stop && err instanceof ApiError && err.status === 404) setDeleted(true);
      } finally {
        busy = false;
      }
    };
    const timer = window.setInterval(() => void check(), 3000);
    const onVisible = () => !document.hidden && void check();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stop = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [path, currentData?.type, load]);

  // Keep both default and stored widths clamped so chat always keeps >= 340px even alongside SubagentsPanel.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const parent = panel?.parentElement;
    if (!panel || !parent) return;
    const sync = () => {
      const containerW = parent.getBoundingClientRect().width;
      if (!containerW) return;
      const siblingW = siblingPanelWidth(panel);
      setMaxW(maxPreviewWidth(containerW, siblingW));
    };
    const ro = new ResizeObserver(sync);
    const observeAll = () => {
      ro.disconnect();
      ro.observe(parent);
      for (const child of Array.from(parent.children)) {
        if (child instanceof HTMLElement && child !== panel && !child.classList.contains('chat') && !child.classList.contains('page')) {
          ro.observe(child);
        }
      }
      sync();
    };
    observeAll();
    const mo = new MutationObserver(observeAll);
    mo.observe(parent, { childList: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, []);

  // Escape closes the panel unless CodeMirror's search box has focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.target instanceof Element && e.target.closest('.cm-search')) return;
      if (document.querySelector('.modal-scrim')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggleWrap = () => {
    setWrap((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WRAP_KEY, next ? '1' : '0');
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  };

  const persistWidth = useCallback((w: number | null) => {
    setWidth(w);
    try {
      if (w === null) localStorage.removeItem(WIDTH_KEY);
      else localStorage.setItem(WIDTH_KEY, String(w));
    } catch {
      /* storage unavailable */
    }
  }, []);

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const panel = panelRef.current;
    const parent = panel?.parentElement;
    if (!panel || !parent) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = panel.getBoundingClientRect().width;
    const containerW = parent.getBoundingClientRect().width;
    const siblingW = siblingPanelWidth(panel);
    setResizing(true);
    let latest = clampPreviewWidth(startW, containerW, siblingW);

    const onMove = (ev: PointerEvent) => {
      latest = clampPreviewWidth(startW + (startX - ev.clientX), containerW, siblingW);
      setWidth(latest);
    };
    const onEnd = () => {
      setResizing(false);
      persistWidth(latest);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const name = nameOf(path);
  const sub = displaySubpath(path, cwd, home);
  const lineBadge = active.line ? (active.endLine ? `:${active.line}–${active.endLine}` : `:${active.line}`) : '';
  const effectiveMode: 'preview' | 'code' = previewKind ? mode : 'code';
  const clampedWidth = width !== null ? (maxW !== null ? Math.min(Math.max(width, 320), maxW) : width) : null;
  const panelStyle: Record<string, string> = {};
  if (clampedWidth !== null) panelStyle['--preview-width'] = `${clampedWidth}px`;
  if (maxW !== null) panelStyle['--preview-max-width'] = `${maxW}px`;

  let body: React.ReactNode;
  if (loading && stale) {
    body = (
      <div className="file-preview-state" role="status">
        <span className="spinner" /> Загрузка…
      </div>
    );
  } else if (error && stale) {
    body = (
      <div className="files-card file-preview-card">
        <IconFile size={32} />
        <div className="files-card-name">{name}</div>
        <p className="files-card-note">{error === 'Не найдено' ? 'Файл или папка не найдены' : error}</p>
        <div className="file-preview-error-path">{path}</div>
        <div className="files-card-actions">
          <button type="button" className="btn" onClick={() => void load(false)}>
            <IconReset size={14} /> Повторить
          </button>
          {path !== '/' && (
            <button type="button" className="btn" onClick={() => navigate(filesUrl(parentOf(path)))}>
              <IconFolder size={14} /> Папка выше
            </button>
          )}
        </div>
      </div>
    );
  } else if (currentData?.type === 'dir') {
    body = <DirPreviewBody listing={currentData} onOpen={(p) => onOpenPath(p)} />;
  } else if (fileInfo && isText) {
    if (effectiveMode === 'preview' && previewKind === 'md') {
      body = <MdPreviewBody text={fileInfo.text!} base={parentOf(fileInfo.path)} hash={active.hash} rev={active.rev} />;
    } else if (effectiveMode === 'preview' && previewKind === 'svg') {
      body = <SvgPreviewBody text={fileInfo.text!} />;
    } else {
      body = (
        <Suspense
          fallback={
            <div className="file-preview-state" role="status">
              <span className="spinner" /> Загрузка кода…
            </div>
          }
        >
          <CodeEditor
            key={fileInfo.path}
            ref={editorRef}
            path={fileInfo.path}
            text={fileInfo.text!}
            readOnly
            editable={false}
            wrap={wrap}
            reveal={active.line || active.find ? { line: active.line, endLine: active.endLine, find: active.find, key: active.rev } : undefined}
          />
        </Suspense>
      );
    }
  } else if (fileInfo && fileInfo.media === 'image' && !broken) {
    body = (
      <div className="files-media checker">
        <img src={rawUrl(fileInfo.path, { v: fileInfo.version })} alt={name} onError={() => setBroken(true)} />
      </div>
    );
  } else if (fileInfo && fileInfo.media === 'video' && !broken) {
    body = (
      <div className="files-media">
        <video src={rawUrl(fileInfo.path, { v: fileInfo.version })} controls playsInline preload="metadata" onError={() => setBroken(true)} />
      </div>
    );
  } else if (fileInfo && fileInfo.media === 'audio' && !broken) {
    body = (
      <div className="files-media">
        <audio src={rawUrl(fileInfo.path, { v: fileInfo.version })} controls preload="metadata" onError={() => setBroken(true)} />
      </div>
    );
  } else if (fileInfo) {
    const note =
      fileInfo.media === 'pdf'
        ? undefined
        : broken
          ? 'Браузер не умеет показывать этот формат'
          : fileInfo.type === 'other'
            ? 'Это не обычный файл (устройство, сокет или канал)'
            : fileInfo.tooLarge
              ? 'Текстовый файл больше 5 МБ — предпросмотр недоступен'
              : 'Двоичный файл — показать нечего';
    body = (
      <div className="files-card file-preview-card">
        <IconFile size={32} />
        <div className="files-card-name">{name}</div>
        <div className="muted small">
          {bytes(fileInfo.size)} · изменён {fmtDateTime(fileInfo.mtime)}
        </div>
        {note && <p className="files-card-note">{note}</p>}
        <div className="files-card-actions">
          {fileInfo.type === 'file' && fileInfo.media === 'pdf' && (
            <a className="btn btn-primary" href={rawUrl(fileInfo.path)} target="_blank" rel="noopener noreferrer">
              <IconExternal size={15} /> Открыть
            </a>
          )}
          {fileInfo.type === 'file' && (
            <button type="button" className={`btn${fileInfo.media === 'pdf' ? '' : ' btn-primary'}`} onClick={() => downloadFile(fileInfo.path)}>
              <IconDownload size={15} /> Скачать
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="file-preview-scrim" onClick={onClose} aria-hidden="true" />
      <aside
        ref={panelRef}
        className={`file-preview-panel${resizing ? ' resizing' : ''}`}
        style={Object.keys(panelStyle).length ? (panelStyle as React.CSSProperties) : undefined}
        aria-label={`Просмотр файла: ${name}`}
      >
        <div
          className="file-preview-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Изменить ширину панели предпросмотра"
          tabIndex={0}
          onPointerDown={startResize}
          onDoubleClick={() => persistWidth(null)}
          onKeyDown={(e) => {
            const panel = panelRef.current;
            const parent = panel?.parentElement;
            if (!panel || !parent) return;
            const cur = panel.getBoundingClientRect().width;
            const containerW = parent.getBoundingClientRect().width;
            const siblingW = siblingPanelWidth(panel);
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              persistWidth(clampPreviewWidth(cur + 32, containerW, siblingW));
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              persistWidth(clampPreviewWidth(cur - 32, containerW, siblingW));
            }
          }}
        />
        {tabs.length > 1 && (
          <div className="file-preview-tabs" role="tablist" aria-label="Открытые файлы">
            {tabs.map((tab) => {
              const isActive = tab.path === path;
              const tabName = nameOf(tab.path);
              return (
                <div
                  key={tab.path}
                  className={`file-preview-tab${isActive ? ' active' : ''}`}
                  title={tab.path}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      onCloseTab(tab.path);
                    }
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className="file-preview-tab-btn"
                    onClick={() => onSelect(tab.path)}
                  >
                    <IconFile size={13} />
                    <span className="ellipsis">{tabName}</span>
                  </button>
                  <button
                    type="button"
                    className="file-preview-tab-close"
                    aria-label={`Закрыть вкладку «${tabName}»`}
                    onClick={() => onCloseTab(tab.path)}
                  >
                    <IconX size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <header className="file-preview-head">
          <span className={`file-preview-icon${currentData?.type === 'dir' ? ' dir' : ''}`}>
            {currentData?.type === 'dir' ? <IconFolder size={17} /> : IMAGE_EXT.has(extOf(path)) ? <IconImage size={17} /> : <IconFile size={17} />}
          </span>
          <div className="file-preview-title-wrap" title={path}>
            <div className="file-preview-title">
              <span className="ellipsis">{name}</span>
              {lineBadge && <span className="file-preview-line">{lineBadge}</span>}
            </div>
            <div className="file-preview-sub ellipsis">{sub}</div>
          </div>
          <div className="file-preview-actions">
            {isText && fileInfo && (
              <button
                type="button"
                className="icon-btn"
                title="Копировать содержимое"
                aria-label="Копировать содержимое"
                onClick={() => copyWithToast(fileInfo.text!, 'Содержимое скопировано')}
              >
                <IconCopy size={15} />
              </button>
            )}
            {fileInfo?.type === 'file' && (
              <button
                type="button"
                className="icon-btn"
                title="Скачать файл"
                aria-label="Скачать файл"
                onClick={() => downloadFile(fileInfo.path)}
              >
                <IconDownload size={15} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title="Открыть в файловом менеджере"
              aria-label="Открыть в файловом менеджере"
              onClick={() => navigate(filesUrl(path, active.line), false, active.find ? { find: active.find } : null)}
            >
              <IconExternal size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Закрыть (Esc)"
              aria-label="Закрыть предпросмотр"
              onClick={onClose}
            >
              <IconX size={16} />
            </button>
          </div>
        </header>
        {currentData && (
          <div className="file-preview-toolbar">
            {previewKind && (
              <div className="seg small">
                <button type="button" className={effectiveMode === 'preview' ? 'on' : ''} onClick={() => setMode('preview')}>
                  Просмотр
                </button>
                <button type="button" className={effectiveMode === 'code' ? 'on' : ''} onClick={() => setMode('code')}>
                  Код
                </button>
              </div>
            )}
            {isText && effectiveMode === 'code' && (
              <>
                <button
                  type="button"
                  className={`chip-btn file-preview-chip${wrap ? ' on' : ''}`}
                  aria-pressed={wrap}
                  onClick={toggleWrap}
                  title="Перенос длинных строк"
                >
                  Перенос
                </button>
                <button
                  type="button"
                  className="icon-btn tiny-toolbar"
                  title="Найти в файле (Ctrl+F)"
                  aria-label="Найти в файле"
                  onClick={() => editorRef.current?.openSearch()}
                >
                  <IconSearch size={14} />
                </button>
              </>
            )}
            <span className="files-facts ellipsis file-preview-facts">
              {currentData.type === 'dir'
                ? plural(currentData.entries.length, 'элемент', 'элемента', 'элементов')
                : `${bytes(currentData.size)} · ${relTime(currentData.mtime)}`}
            </span>
            <button
              type="button"
              className="icon-btn tiny-toolbar"
              title="Обновить"
              aria-label="Обновить файл"
              onClick={() => void load(true)}
            >
              <IconReset size={14} />
            </button>
          </div>
        )}
        {deleted && !stale && (
          <div className="files-banner" role="alert">
            <span>Файл удалён с диска.</span>
          </div>
        )}
        <div className="file-preview-body">{body}</div>
      </aside>
    </>
  );
}
