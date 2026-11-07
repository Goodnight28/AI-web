import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useStore } from '../lib/store';
import { ChatTabs } from './ChatHeader';
import { IconChevron, IconFolder, IconMenu, IconReset } from './icons';

interface ChangedFile { path: string; original?: string; index: string; worktree: string }
interface Repository { root: string; branch: string | null; commit: string | null; total: number; files: ChangedFile[] }
interface Patch { label: string; text: string; truncated: boolean }

const statuses: Record<string, string> = {
  '?': 'Новый', A: 'Добавлен', M: 'Изменён', D: 'Удалён', R: 'Переименован', C: 'Скопирован', T: 'Сменился тип',
};

function PatchBody({ patch }: { patch: Patch }) {
  const lines = patch.text.replace(/\n$/, '').split('\n');
  const compact = lines.some((line) => line.startsWith('@@')) && lines.filter((line) => line.startsWith('diff --')).length === 1;
  let inHunk = false;
  return (
    <section className="git-patch">
      <h3>{patch.label}</h3>
      {patch.text && <pre className="diff git-diff">{lines.map((line, index) => {
        if (/^diff --/.test(line)) inHunk = false;
        const hunk = line.startsWith('@@');
        if (hunk) inHunk = true;
        if (compact && !inHunk && /^(diff --|index |--- |\+\+\+ )/.test(line)) return null;
        const kind = hunk || !inHunk ? 'git-diff-meta' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : undefined;
        return <span className={kind} key={index}>{line || ' '}</span>;
      })}</pre>}
      {patch.truncated && <p className="git-note">Показано начало diff. Файл слишком большой для полного просмотра.</p>}
    </section>
  );
}

function FileDiff({ endpoint, path }: { endpoint: string; path: string }) {
  const [patches, setPatches] = useState<Patch[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.get<{ patches: Patch[] }>(`${endpoint}?${new URLSearchParams({ file: path })}`).then(
      (value) => { if (active) setPatches(value.patches); },
      (e) => { if (active) setError(e.message); },
    );
    return () => { active = false; };
  }, [endpoint, path]);
  return (
    <div className="git-file-diff" aria-live="polite">
      {error ? <p className="git-note">{error}</p>
        : !patches ? <p className="git-note"><span className="spinner" /> Загружаем diff…</p>
        : patches.length ? patches.map((patch) => <PatchBody key={patch.label} patch={patch} />)
        : <p className="git-note">Текстовых изменений для этого файла нет.</p>}
    </div>
  );
}

export function ChangesView({ id, onMenu }: { id: string; onMenu: () => void }) {
  const session = useStore((s) => s.sessions.get(id));
  const [repo, setRepo] = useState<Repository | null>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const endpoint = `/api/sessions/${id}/changes`;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    api.get<{ repo: Repository | null }>(endpoint).then(
      (value) => { if (active) setRepo(value.repo); },
      (e) => { if (active) setError(e.message); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [endpoint, revision]);

  return (
    <div className="page">
      <header className="chat-header">
        <div className="chat-header-main">
          <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню"><IconMenu /></button>
          <div className="chat-title-wrap">
            <h2 className="chat-title ellipsis">{session?.title || 'Изменения'}</h2>
            {session?.cwd && <div className="chat-sub ellipsis" title={session.cwd}>{session.cwd}</div>}
          </div>
          <button className="icon-btn" onClick={() => setRevision((r) => r + 1)} disabled={loading} title="Обновить изменения" aria-label="Обновить изменения"><IconReset /></button>
        </div>
        <ChatTabs id={id} changes />
      </header>
      <div className="page-body narrow git-body">
        {error && <p className="git-note" role="alert">{error}</p>}
        {loading && !repo && <p className="git-note" role="status"><span className="spinner" /> Загружаем изменения…</p>}
        {!loading && !error && repo === null && <p className="git-note">Рабочая папка чата вне Git-репозитория.</p>}
        {repo && <>
          <div className="git-summary">
            <div className="git-repo">
              <span className="git-branch">{repo.branch || `HEAD · ${repo.commit?.slice(0, 8) || '—'}`}</span>
              <span className="git-root" title={repo.root}><IconFolder size={14} />{repo.root}</span>
            </div>
            <span className="git-count">Файлов с изменениями · {repo.total}</span>
          </div>
          {!repo.files.length && <p className="git-note">Рабочая папка чистая.</p>}
          {repo.files.length > 0 && <ul className="git-files" aria-label="Изменённые файлы">
            {repo.files.map((file) => {
              const status = file.index + file.worktree;
              const conflict = status.includes('U') || status === 'AA' || status === 'DD';
              const kind = file.worktree === '.' ? file.index : file.worktree;
              const expanded = open === file.path;
              return (
                <li key={file.path}>
                  <button className="git-file" onClick={() => setOpen(expanded ? null : file.path)} aria-expanded={expanded}>
                    <IconChevron size={14} />
                    <span className="git-file-path">
                      <span>{file.path}</span>
                      {file.original && <small>Было · {file.original}</small>}
                    </span>
                    <span className={`git-status${conflict || kind === 'D' ? ' removed' : kind === '?' || kind === 'A' ? ' added' : ''}`}>{conflict ? 'Конфликт' : statuses[kind] || status}</span>
                  </button>
                  {expanded && <FileDiff key={revision} endpoint={endpoint} path={file.path} />}
                </li>
              );
            })}
          </ul>}
          {repo.total > repo.files.length && <p className="git-note">Показано {repo.files.length} из {repo.total} файлов.</p>}
        </>}
      </div>
    </div>
  );
}
