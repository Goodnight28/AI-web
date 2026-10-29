import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { crumbs, joinPath as join, parentOf } from '../lib/files';
import { plural } from '../lib/format';
import { useStore } from '../lib/store';
import { IconBack, IconChevron, IconFolder, IconPlus } from './icons';

interface Listing {
  path: string;
  parent: string | null;
  dirs: string[];
  truncated: boolean;
  hidden: number;
}

/** Browses the server's folders. Stepping into a folder selects it. */
export function FolderPicker({ value, onPick, onClose, onLoadingChange }: { value: string; onPick: (path: string) => void; onClose?: () => void; onLoadingChange?: (loading: boolean) => void }) {
  const home = useStore((s) => s.bootstrap?.home);
  const sessions = useStore((s) => s.sessions);
  const names = useStore((s) => s.projectNames);
  const [list, setList] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [newName, setNewName] = useState<string | null>(null);
  const seq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);

  useEffect(() => { onLoadingChange?.(loading || !list); }, [loading, list, onLoadingChange]);

  // Chats per folder, and every folder that has chats somewhere below it.
  const { chats, withChats } = useMemo(() => {
    const chats = new Map<string, number>();
    const withChats = new Set<string>();
    for (const s of sessions.values()) {
      if (!s.cwd) continue;
      chats.set(s.cwd, (chats.get(s.cwd) || 0) + 1);
      for (let p = s.cwd; p !== '/' && !withChats.has(p); p = parentOf(p)) withChats.add(p);
    }
    return { chats, withChats };
  }, [sessions]);

  const fetchDir = (p: string, showHidden: boolean) =>
    api.get<Listing>(`/api/dirs?path=${encodeURIComponent(p)}${showHidden ? '&hidden=1' : ''}`);

  async function go(p: string, select = true, showHidden = hidden) {
    const n = ++seq.current;
    setLoading(true);
    try {
      const r = await fetchDir(p, showHidden);
      if (n !== seq.current) return;
      setList(r);
      setError('');
      if (select) onPick(r.path);
    } catch (err) {
      if (n === seq.current) setError((err as Error).message);
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }

  // Open at the typed folder, or the nearest one above it that exists.
  useEffect(() => {
    const n = ++seq.current;
    const typed = value.trim().replace(/^~(?=\/|$)/, home || '~');
    void (async () => {
      let p = typed.startsWith('/') ? typed : home || '/';
      for (;;) {
        try {
          const r = await fetchDir(p, false);
          if (n === seq.current) setList(r);
          return;
        } catch (err) {
          if (n !== seq.current) return;
          if (p === '/' || !(err instanceof ApiError) || (err.status !== 404 && err.status !== 400)) {
            setError((err as Error).message);
            return;
          }
          p = parentOf(p);
        }
      }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
    if (crumbsRef.current) crumbsRef.current.scrollLeft = crumbsRef.current.scrollWidth;
  }, [list?.path]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const name = (newName || '').trim();
    if (!name || !list) return;
    try {
      const r = await api.post<{ path: string }>('/api/dirs', { parent: list.path, name });
      setNewName(null);
      await go(r.path);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="folder-picker">
      <div className="fp-head">
        <button className="icon-btn" disabled={!list?.parent} onClick={() => list?.parent && void go(list.parent)} aria-label="Папка выше" title="Папка выше">
          <IconBack size={16} />
        </button>
        <div className="fp-crumbs" ref={crumbsRef}>
          {list &&
            crumbs(list.path, home).map((c, i, all) => (
              <Fragment key={c.path}>
                {i > 0 && all[i - 1].path !== '/' && <span className="fp-sep">/</span>}
                <button className={i === all.length - 1 ? 'here' : ''} onClick={() => void go(c.path)}>
                  {c.label}
                </button>
              </Fragment>
            ))}
        </div>
        {onClose && <button className="btn btn-small" onClick={onClose}>Готово</button>}
      </div>
      {error && <div className="fp-error">{error}</div>}
      <div className={`fp-list${loading ? ' loading' : ''}`} ref={listRef}>
        {list?.dirs.map((name) => {
          const p = join(list.path, name);
          const n = chats.get(p);
          return (
            <button key={name} className={`fp-row${withChats.has(p) ? ' has-chats' : ''}`} onClick={() => void go(p)}>
              <IconFolder size={16} />
              <span className="fp-name">{name}</span>
              {names[p] && <span className="fp-tag">{names[p]}</span>}
              {n ? <span className="fp-count">{plural(n, 'чат', 'чата', 'чатов')}</span> : null}
              <IconChevron size={14} className="fp-chev" />
            </button>
          );
        })}
        {list && !list.dirs.length && <div className="fp-note">Подпапок нет</div>}
        {list?.truncated && <div className="fp-note">Показаны не все папки</div>}
      </div>
      <div className="fp-foot">
        {newName === null ? (
          <button className="link-btn" disabled={!list} onClick={() => setNewName('')}>
            <IconPlus size={14} /> Новая папка
          </button>
        ) : (
          <form className="fp-new" onSubmit={create}>
            <input
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                setError('');
              }}
              onKeyDown={(e) => e.key === 'Escape' && setNewName(null)}
              placeholder="Имя папки"
              spellCheck={false}
              autoFocus
            />
            <button className="btn btn-small btn-primary" type="submit" disabled={!newName.trim()}>
              Создать
            </button>
            <button className="btn btn-small" type="button" onClick={() => setNewName(null)}>
              Отмена
            </button>
          </form>
        )}
        {list && (hidden || list.hidden > 0) && newName === null && (
          <label className="fp-hidden">
            <input
              type="checkbox"
              checked={hidden}
              onChange={(e) => {
                setHidden(e.target.checked);
                void go(list.path, false, e.target.checked);
              }}
            />
            Скрытые{!hidden && ` (${list.hidden})`}
          </label>
        )}
      </div>
    </div>
  );
}
