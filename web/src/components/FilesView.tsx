import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from '../lib/api';
import { compactDiff } from '../lib/diff';
import { useFileDrag } from '../lib/fileDrag';
import {
  cancelUpload,
  crumbs,
  downloadFile,
  fileBatch,
  filesUrl,
  freeName,
  joinPath,
  lastFolder,
  nameOf,
  parentOf,
  rawUrl,
  rememberFolder,
  startUpload,
  trashPath,
  trashPaths,
  useFileLinks,
  useUpload,
  useUploadTick,
  type DirListing,
  type FileEntry,
  type FileInfo,
  type FileOperationResult,
  type UploadItem,
} from '../lib/files';
import { bytes, fmtDateTime, plural, relTime } from '../lib/format';
import { copyWithToast, handleMarkdownClick, renderMarkdown } from '../lib/markdown';
import { navigate, setLeaveGuard } from '../lib/router';
import { useStore } from '../lib/store';
import { openTerminal } from '../lib/terminals';
import { toast } from '../lib/toast';
import { CodeEditor, type EditorHandle } from './CodeEditor';
import { FileMoveDialog, FileOperationErrors } from './FileMoveDialog';
import {
  IconBack,
  IconCheck,
  IconCopy,
  IconDownload,
  IconEdit,
  IconExternal,
  IconFile,
  IconFolder,
  IconImage,
  IconMenu,
  IconMore,
  IconPlus,
  IconReset,
  IconSearch,
  IconTerminal,
  IconTrash,
  IconUpload,
} from './icons';

const coarse = typeof matchMedia !== 'undefined' && matchMedia('(hover: none)').matches;
const extOf = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] || '').toLowerCase();
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg', 'heic', 'heif']);

function useStoredFlag(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(() => {
    try {
      const s = localStorage.getItem(key);
      return s === null ? initial : s === '1';
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (n: boolean) => {
      setV(n);
      try {
        localStorage.setItem(key, n ? '1' : '0');
      } catch {
        /* storage unavailable */
      }
    },
    [key],
  );
  return [v, set];
}

// ---------- small building blocks ----------

function Modal({ title, onClose, wide, dismissible = true, children }: { title: string; onClose: () => void; wide?: boolean; dismissible?: boolean; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && dismissible && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose, dismissible]);
  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => dismissible && e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <h3 className="modal-title">{title}</h3>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function NameDialog({ title, initial = '', action, onSubmit, onClose }: {
  title: string;
  initial?: string;
  action: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf('.');
    el.setSelectionRange(0, dot > 0 ? dot : initial.length); // the name without its extension
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      await onSubmit(n);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal title={title} onClose={onClose}>
      <form className="modal-form" onSubmit={submit}>
        <input
          ref={input}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError('');
          }}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        {error && <div className="fp-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            Отмена
          </button>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>
            {action}
          </button>
        </div>
      </form>
    </Modal>
  );
}

interface At {
  x: number;
  y: number;
  /** the menu's right edge at x (a ⋯ button), not its left (a right click) */
  right?: boolean;
  /** where to put the menu's bottom when it doesn't fit below */
  flipY?: number;
}

const atButton = (el: HTMLElement): At => {
  const r = el.getBoundingClientRect();
  return { x: r.right, y: r.bottom + 4, right: true, flipY: r.top - 4 };
};

/** A menu in a fixed layer: rows scroll, and iOS doesn't like buttons drawn over a scrolling box. */
function PopMenu({ at, owner, onClose, children }: { at: At; owner?: Element | null; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(8, Math.min(at.right ? at.x - w : at.x, window.innerWidth - w - 8));
    let top = at.y;
    if (top + h > window.innerHeight - 8) top = (at.flipY ?? at.y) - h;
    setPos({ left, top: Math.max(8, top) });
  }, [at]);
  useEffect(() => {
    const inside = (t: EventTarget | null) => !!t && (ref.current?.contains(t as Node) || !!owner?.contains(t as Node));
    const down = (e: PointerEvent) => !inside(e.target) && onClose();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const scroll = (e: Event) => !ref.current?.contains(e.target as Node) && onClose();
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose, owner]);
  return createPortal(
    <div ref={ref} className="menu pop-menu" role="menu" style={pos || { left: 0, top: 0, visibility: 'hidden' }} onClick={onClose}>
      {children}
    </div>,
    document.body,
  );
}

function Item({ icon, children, onClick, danger, checked }: { icon?: React.ReactNode; children: React.ReactNode; onClick: () => void; danger?: boolean; checked?: boolean }) {
  return (
    <button role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={checked} className={danger ? 'danger' : ''} onClick={onClick}>
      <span className="menu-icon">{checked ? <IconCheck size={14} /> : icon}</span>
      {children}
    </button>
  );
}

function FilesHeader({ path, onMenu, disabled, children }: { path: string; onMenu: () => void; disabled?: boolean; children?: React.ReactNode }) {
  const home = useStore((s) => s.bootstrap?.home);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollLeft = ref.current.scrollWidth;
  }, [path]);
  const parent = path === '/' ? null : parentOf(path);
  const all = crumbs(path, home);
  return (
    <header className="chat-header files-header">
      <div className="chat-header-main">
        <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
          <IconMenu />
        </button>
        <button className="icon-btn" data-file-drop={parent || undefined} disabled={!parent || disabled} onClick={() => parent && navigate(filesUrl(parent))} aria-label="Папка выше" title="Папка выше">
          <IconBack size={18} />
        </button>
        <div className="fp-crumbs files-crumbs" ref={ref}>
          {all.map((c, i) => (
            <Fragment key={c.path}>
              {i > 0 && all[i - 1].path !== '/' && <span className="fp-sep">/</span>}
              <button className={i === all.length - 1 ? 'here' : ''} data-file-drop={c.path} disabled={disabled} onClick={() => i < all.length - 1 && navigate(filesUrl(c.path))}>
                {c.label}
              </button>
            </Fragment>
          ))}
        </div>
        {children}
      </div>
    </header>
  );
}

function UploadBar() {
  const up = useUpload();
  if (!up) return null;
  const pct = up.total ? Math.floor((up.sent / up.total) * 100) : 100;
  return (
    <div className="upload-bar" role="status">
      <div className="upload-info">
        <span className="ellipsis">
          {up.names.length > 1 ? `${up.index + 1} из ${up.names.length} · ` : ''}
          {up.names[up.index]}
        </span>
        <span className="upload-pct">{pct}%</span>
        <button className="link-btn" onClick={cancelUpload}>
          Отменить
        </button>
      </div>
      <div className="meter-track">
        <div className="meter-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

// ---------- folder ----------

type ConflictMode = 'replace' | 'copy' | 'skip';
type Dialog = { kind: 'rename'; entry: FileEntry } | { kind: 'create'; dir: boolean } | { kind: 'move'; paths: string[] } | { kind: 'conflict'; names: string[]; resolve: (m: ConflictMode | null) => void };

function DirView({ listing, loading, hidden, setHidden, reload, onMenu }: {
  listing: DirListing;
  loading: boolean;
  hidden: boolean;
  setHidden: (v: boolean) => void;
  reload: () => void;
  onMenu: () => void;
}) {
  const [rowMenu, setRowMenu] = useState<{ entry: FileEntry; at: At; owner: Element | null } | null>(null);
  const [headMenu, setHeadMenu] = useState<At | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [operationResults, setOperationResults] = useState<FileOperationResult[]>([]);
  const [drag, setDrag] = useState(false);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const uploading = !!useUpload();
  const dir = listing.path;
  const selectedPaths = listing.entries.filter((e) => selected.has(e.name)).map((e) => joinPath(dir, e.name));
  const allSelected = !!listing.entries.length && selectedPaths.length === listing.entries.length;
  const fileDrag = useFileDrag({ directory: dir, selected: selectedPaths, disabled: busy || loading || !!dialog, list: listRef, onDrop: (paths, destination) => void moveDropped(paths, destination) });

  useLayoutEffect(() => {
    listRef.current?.scrollTo(0, 0);
  }, [dir]);

  const closeRowMenu = useCallback(() => setRowMenu(null), []);
  const closeHeadMenu = useCallback(() => setHeadMenu(null), []);
  const closeDialog = useCallback(() => setDialog(null), []);
  const pathOf = (e: FileEntry) => joinPath(dir, e.name);

  function toggleSelection(name: string) {
    if (busy || loading) return;
    setSelected((old) => {
      const next = new Set(old);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function stopSelection() {
    setSelecting(false);
    setSelected(new Set());
    setOperationResults([]);
  }

  function acceptResults(results: FileOperationResult[], verb: string) {
    const done = new Set(results.filter((r) => r.ok).map((r) => nameOf(r.path)));
    setSelected((old) => new Set([...old].filter((n) => !done.has(n))));
    setOperationResults(results);
    if (done.size) toast(`${verb}: ${done.size}`, 'ok');
    reload();
  }

  async function trashSelected() {
    if (!selectedPaths.length || busy || !window.confirm(`Отправить в корзину ${plural(selectedPaths.length, 'выбранный элемент', 'выбранных элемента', 'выбранных элементов')}?`)) return;
    setBusy(true);
    setOperationResults([]);
    try {
      acceptResults(await trashPaths(selectedPaths), 'Удалено');
    } catch (err) {
      toast((err as Error).message, 'error');
      reload();
    } finally {
      setBusy(false);
    }
  }

  async function moveDropped(paths: string[], destination: string) {
    if (busy || loading) return;
    setBusy(true);
    setOperationResults([]);
    try {
      const results = await fileBatch('move', paths, destination);
      acceptResults(results, 'Перенесено');
      const failed = results.filter((r) => !r.ok);
      if (failed.length) {
        setSelecting(true);
        setSelected((old) => new Set([...old, ...failed.map((r) => nameOf(r.path))]));
      }
    } catch (err) {
      toast((err as Error).message, 'error');
      reload();
    } finally {
      setBusy(false);
    }
  }

  async function addFiles(files: File[]) {
    if (!files.length) return;
    if (busy || loading || dialog) {
      toast('Сначала завершите текущее действие');
      return;
    }
    if (uploading) {
      toast('Дождитесь конца текущей загрузки');
      return;
    }
    const names = new Set(listing.entries.map((e) => e.name));
    const clashes = files.filter((f) => names.has(f.name)).map((f) => f.name);
    let mode: ConflictMode | null = 'replace';
    if (clashes.length) {
      mode = await new Promise<ConflictMode | null>((resolve) => setDialog({ kind: 'conflict', names: clashes, resolve }));
      setDialog(null);
      if (!mode) return;
    }
    const taken = new Set(names);
    const items: UploadItem[] = [];
    for (const file of files) {
      let name = file.name;
      let overwrite = false;
      if (names.has(name)) {
        if (mode === 'skip') continue;
        if (mode === 'replace') overwrite = true;
        else name = freeName(name, taken);
      } else if (taken.has(name)) name = freeName(name, taken); // the same name twice in one drop
      taken.add(name);
      items.push({ file, name, overwrite });
    }
    void startUpload(dir, items);
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    dragDepth.current = 0;
    setDrag(false);
    if (fileDrag.drop(e)) return;
    if (!hasFiles(e)) return;
    const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file');
    const isDir = items.map((i) => !!i.webkitGetAsEntry?.()?.isDirectory);
    const files = [...e.dataTransfer.files].filter((_, k) => !isDir[k]);
    if (isDir.some(Boolean)) toast('Папки целиком не загружаются — только файлы');
    void addFiles(files);
  }

  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');

  return (
    <div
      className={`page files-page${fileDrag.dragging ? ' files-dragging' : ''}`}
      onDragEnter={(e) => {
        if (!hasFiles(e) || busy || loading || dialog) return;
        e.preventDefault();
        dragDepth.current++;
        setDrag(true);
      }}
      onDragOver={(e) => {
        if (!fileDrag.dragOver(e) && hasFiles(e)) {
          e.preventDefault();
          if (busy || loading || dialog) e.dataTransfer.dropEffect = 'none';
        }
      }}
      onDragLeave={() => {
        if (--dragDepth.current <= 0) {
          dragDepth.current = 0;
          setDrag(false);
        }
      }}
      onDrop={onDrop}
    >
      <FilesHeader path={dir} onMenu={onMenu} disabled={busy}>
        <button className="btn btn-small files-select" disabled={busy || loading} aria-pressed={selecting} onClick={() => selecting ? stopSelection() : setSelecting(true)}>
          {selecting ? 'Готово' : 'Выбрать'}
        </button>
        <button className="btn btn-small files-upload" onClick={() => fileInput.current?.click()} disabled={uploading || busy || loading || !!dialog} title="Загрузить файлы в эту папку">
          <IconUpload size={15} />
          <span className="files-upload-label">Загрузить</span>
        </button>
        <button ref={moreBtn} className="icon-btn" disabled={busy || loading} onClick={(e) => setHeadMenu(headMenu ? null : atButton(e.currentTarget))} aria-label="Ещё" aria-expanded={!!headMenu}>
          <IconMore />
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) void addFiles([...e.target.files]);
            e.target.value = '';
          }}
        />
      </FilesHeader>
      <UploadBar />
      {selecting && (
        <div className="files-selection-bar" role="toolbar" aria-label="Действия с выбранными файлами">
          <span className="files-selected-count" role="status">Выбрано: {selectedPaths.length}</span>
          <button className="btn btn-small" disabled={busy || loading || !listing.entries.length} onClick={() => setSelected(allSelected ? new Set() : new Set(listing.entries.map((e) => e.name)))}>
            {allSelected ? 'Снять выбор' : 'Выбрать всё'}
          </button>
          <button className="btn btn-small" disabled={busy || loading || !selectedPaths.length} onClick={() => setDialog({ kind: 'move', paths: selectedPaths })}>
            <IconFolder size={15} /> Перенести
          </button>
          <button className="btn btn-small files-trash" disabled={busy || loading || !selectedPaths.length} onClick={() => void trashSelected()}>
            <IconTrash size={15} /> В корзину
          </button>
          <button className="link-btn" disabled={busy} onClick={stopSelection}>Отмена</button>
          {coarse && <span className="files-selection-hint">Удерживайте файл, чтобы перетащить</span>}
        </div>
      )}
      {!dialog && <FileOperationErrors results={operationResults} />}
      <div className={`files-list${loading ? ' loading' : ''}`} ref={listRef}>
        {listing.entries.map((e) => (
          <div
            key={e.name}
            className={`files-row${e.broken ? ' broken' : ''}${selecting ? ' selectable' : ''}${selecting && selected.has(e.name) ? ' selected' : ''}`}
            role={selecting ? 'checkbox' : 'button'}
            aria-checked={selecting ? selected.has(e.name) : undefined}
            aria-disabled={busy || loading}
            data-file-drop={e.dir && !e.broken ? pathOf(e) : undefined}
            draggable={!busy && !loading && !dialog}
            onMouseDown={(ev) => { ev.currentTarget.draggable = !busy && !loading && !dialog; }}
            onDragStart={(ev) => fileDrag.dragStart(ev, pathOf(e))}
            onDragEnd={fileDrag.cancel}
            onTouchStart={(ev) => fileDrag.touchStart(ev, pathOf(e))}
            tabIndex={0}
            onClick={() => { if (!busy && !loading) { if (selecting) toggleSelection(e.name); else navigate(filesUrl(pathOf(e))); } }}
            onKeyDown={(ev) => {
              if (ev.target !== ev.currentTarget || busy || loading) return;
              if (ev.key === 'Enter' || (selecting && ev.key === ' ')) {
                ev.preventDefault();
                if (selecting) toggleSelection(e.name);
                else navigate(filesUrl(pathOf(e)));
              }
            }}
            onContextMenu={(ev) => {
              if (coarse || fileDrag.dragging) { ev.preventDefault(); return; }
              ev.preventDefault();
              setRowMenu({ entry: e, at: { x: ev.clientX, y: ev.clientY }, owner: null });
            }}
          >
            {selecting && <span className="files-checkbox" aria-hidden="true">{selected.has(e.name) && <IconCheck size={14} />}</span>}
            <span className={`files-icon${e.dir ? ' dir' : ''}`}>
              {e.dir ? <IconFolder size={18} /> : IMAGE_EXT.has(extOf(e.name)) ? <IconImage size={18} /> : <IconFile size={18} />}
            </span>
            <span className="files-name">
              <span className="ellipsis">{e.name}</span>
              {e.link && (
                <span className="files-link" title={e.broken ? 'Ссылка ведёт в никуда' : 'Символическая ссылка'}>
                  ↗
                </span>
              )}
            </span>
            <span className="files-meta">
              {!e.dir && <span className="files-size">{bytes(e.size)}</span>}
              {e.mtime > 0 && (
                <span className="files-date" title={fmtDateTime(e.mtime)}>
                  {relTime(e.mtime)}
                </span>
              )}
            </span>
            <button
              className="icon-btn files-more"
              disabled={busy || loading}
              onClick={(ev) => {
                ev.stopPropagation();
                const owner = ev.currentTarget;
                setRowMenu(rowMenu?.entry.name === e.name ? null : { entry: e, at: atButton(owner), owner });
              }}
              aria-label={`Действия: ${e.name}`}
            >
              <IconMore size={16} />
            </button>
          </div>
        ))}
        {!listing.entries.length && (
          <div className="files-note-empty">
            {listing.hidden ? `Здесь только скрытые файлы (${listing.hidden})` : 'Папка пуста'}
            {!coarse && <div className="muted small">Перетащите сюда файлы, чтобы загрузить</div>}
          </div>
        )}
        {listing.truncated && <div className="files-note-empty">Показаны не все файлы — их слишком много</div>}
      </div>
      {drag && (
        <div className="drop-overlay">
          <IconUpload size={28} />
          Загрузить в «{nameOf(dir)}»
        </div>
      )}

      {headMenu && (
        <PopMenu at={headMenu} owner={moreBtn.current} onClose={closeHeadMenu}>
          <Item icon={<IconPlus size={14} />} onClick={() => setDialog({ kind: 'create', dir: false })}>
            Новый файл
          </Item>
          <Item icon={<IconFolder size={14} />} onClick={() => setDialog({ kind: 'create', dir: true })}>
            Новая папка
          </Item>
          <Item checked={hidden} icon={<span />} onClick={() => setHidden(!hidden)}>
            Скрытые файлы{!hidden && listing.hidden ? ` (${listing.hidden})` : ''}
          </Item>
          <Item icon={<IconReset size={14} />} onClick={reload}>
            Обновить
          </Item>
          <Item icon={<IconTerminal size={14} />} onClick={() => void openTerminal(dir)}>
            Терминал в этой папке
          </Item>
          <Item icon={<IconCopy size={14} />} onClick={() => copyWithToast(dir, 'Путь скопирован')}>
            Скопировать путь
          </Item>
        </PopMenu>
      )}

      {rowMenu && (
        <PopMenu at={rowMenu.at} owner={rowMenu.owner} onClose={closeRowMenu}>
          <Item icon={<IconEdit size={14} />} onClick={() => setDialog({ kind: 'rename', entry: rowMenu.entry })}>
            Переименовать
          </Item>
          <Item icon={<IconFolder size={14} />} onClick={() => setDialog({ kind: 'move', paths: [pathOf(rowMenu.entry)] })}>
            Перенести
          </Item>
          {!rowMenu.entry.dir && !rowMenu.entry.broken && (
            <Item icon={<IconDownload size={14} />} onClick={() => downloadFile(pathOf(rowMenu.entry))}>
              Скачать
            </Item>
          )}
          {rowMenu.entry.dir && (
            <Item icon={<IconTerminal size={14} />} onClick={() => void openTerminal(pathOf(rowMenu.entry))}>
              Терминал в этой папке
            </Item>
          )}
          <Item icon={<IconCopy size={14} />} onClick={() => copyWithToast(pathOf(rowMenu.entry), 'Путь скопирован')}>
            Скопировать путь
          </Item>
          <Item danger icon={<IconTrash size={14} />} onClick={() => void trashPath(pathOf(rowMenu.entry)).then((ok) => ok && reload())}>
            В корзину
          </Item>
        </PopMenu>
      )}

      {dialog?.kind === 'move' && (
        <Modal title="Перенести" onClose={closeDialog} dismissible={!busy}>
          <FileMoveDialog paths={dialog.paths} folder={dir} onClose={closeDialog} onBusy={setBusy} onMoved={(r) => acceptResults(r, 'Перенесено')} />
        </Modal>
      )}

      {dialog?.kind === 'rename' && (
        <NameDialog
          title={dialog.entry.dir ? 'Переименовать папку' : 'Переименовать файл'}
          initial={dialog.entry.name}
          action="Переименовать"
          onClose={closeDialog}
          onSubmit={async (name) => {
            await api.post('/api/files/rename', { path: pathOf(dialog.entry), name });
            reload();
          }}
        />
      )}
      {dialog?.kind === 'create' && (
        <NameDialog
          title={dialog.dir ? 'Новая папка' : 'Новый файл'}
          action="Создать"
          onClose={closeDialog}
          onSubmit={async (name) => {
            const r = await api.post<{ path: string }>('/api/files/create', { parent: dir, name, dir: dialog.dir });
            if (dialog.dir) reload();
            else navigate(filesUrl(r.path));
          }}
        />
      )}
      {dialog?.kind === 'conflict' && (
        <Modal title={dialog.names.length > 1 ? 'Такие файлы уже есть' : 'Такой файл уже есть'} onClose={() => dialog.resolve(null)}>
          <p className="modal-text">
            {dialog.names.slice(0, 5).map((n) => `«${n}»`).join(', ')}
            {dialog.names.length > 5 ? ` и ещё ${dialog.names.length - 5}` : ''} — уже {dialog.names.length > 1 ? 'лежат' : 'лежит'} в этой папке.
          </p>
          <div className="modal-actions wrap">
            <button className="btn" onClick={() => dialog.resolve(null)}>
              Отмена
            </button>
            <button className="btn" onClick={() => dialog.resolve('skip')}>
              Пропустить
            </button>
            <button className="btn" onClick={() => dialog.resolve('copy')}>
              Сохранить копией
            </button>
            <button className="btn btn-primary" onClick={() => dialog.resolve('replace')}>
              Заменить
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------- file ----------

function DiffView({ disk, mine }: { disk: string; mine: string }) {
  const rows = useMemo(() => compactDiff(disk, mine), [disk, mine]);
  if (!rows.length) return <p className="modal-text muted">Текст совпадает с тем, что на диске.</p>;
  return (
    <>
      <div className="diff-legend">
        <span className="del">− на диске</span>
        <span className="add">+ ваши правки</span>
      </div>
      <pre className="diff files-diff">
        {rows.map((r, k) =>
          'skip' in r ? (
            <div key={k} className="diff-skip">
              ⋯ {plural(r.skip, 'строка', 'строки', 'строк')} без изменений
            </div>
          ) : (
            <div key={k} className={r.t === '+' ? 'add' : r.t === '-' ? 'del' : ''}>
              <span className="diff-sign">{r.t}</span>
              {r.s || ' '}
            </div>
          ),
        )}
      </pre>
    </>
  );
}

function MdPreview({ text, base }: { text: string; base: string }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFileLinks(root, base);
  return (
    <div className="files-preview" ref={setRoot}>
      <div className="md" onClick={handleMarkdownClick} dangerouslySetInnerHTML={{ __html: renderMarkdown(text, false) }} />
    </div>
  );
}

function SvgPreview({ text }: { text: string }) {
  // a blob shows unsaved edits too; an <img> never runs the SVG's scripts
  const url = useMemo(() => URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' })), [text]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <div className="files-media checker">
      <img src={url} alt="" />
    </div>
  );
}

function FileCard({ info, note, children }: { info: FileInfo; note?: string; children?: React.ReactNode }) {
  return (
    <div className="files-card">
      <IconFile size={36} />
      <div className="files-card-name">{nameOf(info.path)}</div>
      <div className="muted small">
        {bytes(info.size)} · изменён {fmtDateTime(info.mtime)}
      </div>
      {note && <p className="files-card-note">{note}</p>}
      <div className="files-card-actions">{children}</div>
    </div>
  );
}

function FileView({ info: initial, line, onMenu }: { info: FileInfo; line?: number; onMenu: () => void }) {
  const [info, setInfo] = useState(initial);
  const isText = typeof initial.text === 'string';
  const ext = extOf(info.path);
  const previewKind = isText ? (ext === 'md' || ext === 'markdown' ? 'md' : ext === 'svg' ? 'svg' : null) : null;
  // an edit's new text, handed over by a chat link (history.state survives reloads)
  const find = useMemo(() => (typeof history.state?.find === 'string' ? (history.state.find as string) : undefined), []);
  const [mode, setMode] = useState<'preview' | 'code'>(previewKind && !line && !find ? 'preview' : 'code');
  const [previewText, setPreviewText] = useState(initial.text || '');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [onDisk, setOnDisk] = useState<null | 'changed' | 'deleted'>(null);
  const [conflict, setConflict] = useState(false);
  const [diff, setDiff] = useState<{ disk: string; mine: string } | null>(null);
  const [wrap, setWrap] = useStoredFlag('cw-files-wrap', coarse);
  const [menu, setMenu] = useState<At | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [broken, setBroken] = useState(false);
  const editor = useRef<EditorHandle>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  /** the version the editor's saved state matches */
  const version = useRef(initial.version);
  /** the newest version seen on disk */
  const seen = useRef(initial.version);
  const busy = useRef(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const path = info.path;
  const name = nameOf(path);
  const closeMenu = useCallback(() => setMenu(null), []);

  // unsaved edits: ask before leaving
  useEffect(() => {
    if (!dirty) return;
    setLeaveGuard(() => window.confirm('Есть несохранённые изменения. Уйти без сохранения?'));
    const bu = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', bu);
    return () => {
      setLeaveGuard(null);
      window.removeEventListener('beforeunload', bu);
    };
  }, [dirty]);

  /** Brings in what's on disk; with unsaved edits only reports it, unless `force`. */
  const pull = useCallback(
    async (force: boolean) => {
      let r: FileInfo;
      try {
        r = await api.get<FileInfo>(`/api/files?path=${encodeURIComponent(path)}`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) setOnDisk('deleted');
        else toast((err as Error).message, 'error');
        return;
      }
      seen.current = r.version;
      if (isText && typeof r.text === 'string') {
        if (dirtyRef.current && !force) {
          setOnDisk('changed');
          return;
        }
        editor.current?.replaceText(r.text);
        setPreviewText(r.text);
        if (!force) toast('Файл изменился на диске — показана новая версия', 'info', 2500);
      }
      version.current = r.version;
      setInfo(isText ? { ...r, text: initial.text } : r);
      setOnDisk(null);
      setConflict(false);
      setDiff(null);
    },
    [path, isText, initial.text],
  );

  // someone else (Claude, a terminal) may change the file meanwhile
  useEffect(() => {
    if (info.type !== 'file') return;
    let stop = false;
    const check = async () => {
      if (stop || document.hidden || busy.current) return;
      try {
        const st = await api.get<{ version: string }>(`/api/files/stat?path=${encodeURIComponent(path)}`);
        if (stop || busy.current) return;
        if (st.version !== seen.current) {
          busy.current = true;
          await pull(false).finally(() => (busy.current = false));
        } else setOnDisk((d) => (d === 'deleted' ? null : d));
      } catch (err) {
        if (!stop && err instanceof ApiError && err.status === 404) setOnDisk('deleted');
      }
    };
    const timer = setInterval(() => void check(), 3000);
    const onVisible = () => !document.hidden && void check();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stop = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [path, info.type, pull]);

  async function save(force = false) {
    const ed = editor.current;
    if (!ed || busy.current || !info.writable) return;
    const snap = ed.snapshot();
    busy.current = true;
    setSaving(true);
    try {
      const r = await api.post<{ version: string; size: number; mtime: number }>('/api/files/save', {
        path,
        content: snap.text,
        ...(force ? {} : { version: version.current }),
      });
      version.current = seen.current = r.version;
      setInfo((i) => ({ ...i, version: r.version, size: r.size, mtime: r.mtime }));
      ed.markSaved(snap.doc);
      setPreviewText(snap.text);
      setOnDisk(null);
      setConflict(false);
      setDiff(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (err.data?.version === null) setOnDisk('deleted');
        setConflict(true);
      } else toast((err as Error).message, 'error');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  async function compare() {
    setConflict(true);
    const mine = editor.current?.snapshot().text ?? '';
    try {
      const r = await api.get<FileInfo>(`/api/files?path=${encodeURIComponent(path)}`);
      setDiff({ disk: typeof r.text === 'string' ? r.text : '', mine });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setDiff({ disk: '', mine });
      else toast((err as Error).message, 'error');
    }
  }

  function switchMode(m: 'preview' | 'code') {
    if (m === 'preview' && editor.current) setPreviewText(editor.current.snapshot().text);
    setMode(m);
  }

  async function toTrash() {
    if (!(await trashPath(path))) return;
    setLeaveGuard(null);
    navigate(filesUrl(parentOf(path)), true);
  }

  let body: React.ReactNode;
  if (isText) {
    body = (
      <>
        <CodeEditor
          ref={editor}
          path={path}
          text={initial.text!}
          readOnly={!info.writable}
          wrap={wrap}
          reveal={line || find ? { line, find } : undefined}
          hidden={mode === 'preview'}
          onDirty={setDirty}
          onSave={() => void save()}
        />
        {mode === 'preview' && previewKind === 'md' && <MdPreview text={previewText} base={parentOf(path)} />}
        {mode === 'preview' && previewKind === 'svg' && <SvgPreview text={previewText} />}
      </>
    );
  } else if (info.media === 'image' && !broken) {
    body = (
      <div className="files-media checker">
        <img src={rawUrl(path, { v: info.version })} alt={name} onError={() => setBroken(true)} />
      </div>
    );
  } else if (info.media === 'video' && !broken) {
    body = (
      <div className="files-media">
        <video src={rawUrl(path, { v: info.version })} controls playsInline preload="metadata" onError={() => setBroken(true)} />
      </div>
    );
  } else if (info.media === 'audio' && !broken) {
    body = (
      <div className="files-media">
        <audio src={rawUrl(path, { v: info.version })} controls preload="metadata" onError={() => setBroken(true)} />
      </div>
    );
  } else {
    const note =
      info.media === 'pdf'
        ? undefined
        : broken
          ? 'Браузер не умеет показывать этот формат'
          : info.type === 'other'
            ? 'Это не обычный файл (устройство, сокет или канал)'
            : info.tooLarge
              ? 'Текстовый файл больше 5 МБ — редактор его не откроет'
              : 'Двоичный файл — показать нечего';
    body = (
      <FileCard info={info} note={note}>
        {info.type === 'file' && (
          <>
            {info.media === 'pdf' && (
              <a className="btn btn-primary" href={rawUrl(path)} target="_blank" rel="noopener">
                <IconExternal size={15} /> Открыть
              </a>
            )}
            <button className={`btn${info.media === 'pdf' ? '' : ' btn-primary'}`} onClick={() => downloadFile(path)}>
              <IconDownload size={15} /> Скачать
            </button>
          </>
        )}
      </FileCard>
    );
  }

  return (
    <div className="page files-page">
      <FilesHeader path={path} onMenu={onMenu}>
        {isText && info.writable && (
          <button className={`btn btn-small files-save${dirty ? ' btn-primary' : saving ? '' : ' clean'}`} disabled={!dirty || saving} onClick={() => void save()} title={coarse ? undefined : 'Сохранить (Ctrl+S)'}>
            {saving ? 'Сохраняю…' : dirty ? 'Сохранить' : 'Сохранено'}
          </button>
        )}
        <button ref={moreBtn} className="icon-btn" onClick={(e) => setMenu(menu ? null : atButton(e.currentTarget))} aria-label="Ещё" aria-expanded={!!menu}>
          <IconMore />
        </button>
      </FilesHeader>
      <UploadBar />
      <div className="files-toolbar">
        {previewKind && (
          <div className="seg small">
            <button className={mode === 'preview' ? 'on' : ''} onClick={() => switchMode('preview')}>
              Просмотр
            </button>
            <button className={mode === 'code' ? 'on' : ''} onClick={() => switchMode('code')}>
              Код
            </button>
          </div>
        )}
        <span className="files-facts ellipsis">
          {bytes(info.size)} · изменён {relTime(info.mtime)}
          {!info.writable && info.type === 'file' && ' · только чтение'}
        </span>
      </div>
      {onDisk && (
        <div className="files-banner" role="alert">
          <span>{onDisk === 'deleted' ? 'Файл удалён с диска.' : 'Файл изменился на диске, пока вы его редактировали.'}</span>
          {isText && (
            <span className="files-banner-actions">
              {onDisk === 'changed' && (
                <>
                  <button className="link-btn" onClick={() => void compare()}>
                    Сравнить
                  </button>
                  <button className="link-btn" onClick={() => void pull(true)}>
                    Взять с диска
                  </button>
                </>
              )}
              {onDisk === 'deleted' && info.writable && (
                <button className="link-btn" onClick={() => void save(true)}>
                  Сохранить заново
                </button>
              )}
            </span>
          )}
        </div>
      )}
      <div className="files-body">{body}</div>

      {menu && (
        <PopMenu at={menu} owner={moreBtn.current} onClose={closeMenu}>
          {isText && mode === 'code' && (
            <Item icon={<IconSearch size={14} />} onClick={() => editor.current?.openSearch()}>
              Найти и заменить
            </Item>
          )}
          {isText && (
            <Item checked={wrap} icon={<span />} onClick={() => setWrap(!wrap)}>
              Перенос строк
            </Item>
          )}
          {info.type === 'file' && (
            <Item icon={<IconDownload size={14} />} onClick={() => downloadFile(path)}>
              Скачать
            </Item>
          )}
          {info.media && (
            <Item icon={<IconExternal size={14} />} onClick={() => window.open(rawUrl(path), '_blank', 'noopener')}>
              Открыть в новой вкладке
            </Item>
          )}
          <Item
            icon={<IconEdit size={14} />}
            onClick={() => (dirty ? toast('Сначала сохраните изменения') : setRenaming(true))}
          >
            Переименовать
          </Item>
          <Item icon={<IconCopy size={14} />} onClick={() => copyWithToast(path, 'Путь скопирован')}>
            Скопировать путь
          </Item>
          <Item danger icon={<IconTrash size={14} />} onClick={() => void toTrash()}>
            В корзину
          </Item>
        </PopMenu>
      )}

      {renaming && (
        <NameDialog
          title="Переименовать файл"
          initial={name}
          action="Переименовать"
          onClose={() => setRenaming(false)}
          onSubmit={async (n) => {
            const r = await api.post<{ path: string }>('/api/files/rename', { path, name: n });
            navigate(filesUrl(r.path), true);
          }}
        />
      )}

      {conflict && (
        <Modal
          title={onDisk === 'deleted' ? 'Файл удалён с диска' : 'Файл изменился на диске'}
          wide={!!diff}
          onClose={() => {
            setConflict(false);
            setDiff(null);
          }}
        >
          <p className="modal-text">
            {onDisk === 'deleted'
              ? 'Пока вы редактировали, файл удалили. Сохранить ваш текст заново?'
              : 'Пока вы редактировали, файл изменил кто-то другой — например, Claude в чате. Что сделать с вашими правками?'}
          </p>
          {diff && <DiffView disk={diff.disk} mine={diff.mine} />}
          <div className="modal-actions wrap">
            {onDisk !== 'deleted' && !diff && (
              <button className="btn" onClick={() => void compare()}>
                Сравнить
              </button>
            )}
            {onDisk !== 'deleted' && (
              <button className="btn" onClick={() => void pull(true)}>
                Взять с диска
              </button>
            )}
            <button className="btn btn-primary" onClick={() => void save(true)}>
              {onDisk === 'deleted' ? 'Сохранить заново' : 'Перезаписать своими'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------- page ----------

export default function FilesView({ path, line, onMenu }: { path: string | null; line?: number; onMenu: () => void }) {
  const home = useStore((s) => s.bootstrap?.home);
  const [hidden, setHidden] = useStoredFlag('cw-files-hidden', false);
  const [data, setData] = useState<DirListing | FileInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const dataRef = useRef(data);
  dataRef.current = data;
  const tick = useUploadTick();

  // /files: the last folder, or home
  useEffect(() => {
    if (path !== null) return;
    const last = lastFolder();
    if (last) navigate(filesUrl(last), true);
    else
      api
        .get<DirListing>('/api/files')
        .then((r) => navigate(filesUrl(r.path), true))
        .catch((err) => setError((err as Error).message));
  }, [path]);

  const load = useCallback(
    async (quiet = false) => {
      if (!path) return;
      const n = ++seq.current;
      if (!quiet) setLoading(true);
      try {
        const r = await api.get<DirListing | FileInfo>(`/api/files?path=${encodeURIComponent(path)}${hidden ? '&hidden=1' : ''}`);
        if (n !== seq.current) return;
        setData(r);
        setError(null);
        if (r.type === 'dir') rememberFolder(r.path);
      } catch (err) {
        if (n === seq.current) setError((err as Error).message);
      } finally {
        if (n === seq.current) setLoading(false);
      }
    },
    [path, hidden],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // new uploads, or back to the tab: refresh a folder
  useEffect(() => {
    if (tick && dataRef.current?.type === 'dir') void load(true);
  }, [tick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const f = () => !document.hidden && dataRef.current?.type === 'dir' && void load(true);
    document.addEventListener('visibilitychange', f);
    window.addEventListener('focus', f);
    return () => {
      document.removeEventListener('visibilitychange', f);
      window.removeEventListener('focus', f);
    };
  }, [load]);

  const stale = !data || data.path !== path;
  if (error && !loading && stale) {
    const p = path || home || '/';
    return (
      <div className="page files-page">
        <FilesHeader path={p} onMenu={onMenu} />
        <div className="files-card">
          <IconFolder size={36} />
          <p className="files-card-note">{error === 'Не найдено' ? 'Такого файла или папки нет' : error}</p>
          <div className="files-card-actions">
            {p !== '/' && (
              <button className="btn" onClick={() => navigate(filesUrl(parentOf(p)))}>
                Папка выше
              </button>
            )}
            {home && (
              <button className="btn" onClick={() => navigate(filesUrl(home))}>
                Домой
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="page files-page">
        <FilesHeader path={path || home || '/'} onMenu={onMenu} />
        <div className="empty-note">
          <span className="spinner" /> Загрузка…
        </div>
      </div>
    );
  }
  if (data.type === 'dir') {
    return <DirView key={data.path} listing={data} loading={loading || stale} hidden={hidden} setHidden={setHidden} reload={() => void load(true)} onMenu={onMenu} />;
  }
  return <FileView key={data.path} info={data} line={stale ? undefined : line} onMenu={onMenu} />;
}
