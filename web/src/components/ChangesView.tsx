import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { ChatPageHeader } from './ChatHeader';
import { IconChevron, IconFolder, IconReset } from './icons';

interface ChangedFile { path: string; original?: string; index: string; worktree: string }
interface Repository { root: string; scope?: string; branch: string | null; commit: string | null; total: number; files: ChangedFile[] }
interface WorkspaceChanges { repo: Repository | null; nested?: Repository[]; scanTruncated?: boolean }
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

function FileDiff({ endpoint, path, scope }: { endpoint: string; path: string; scope?: string }) {
  const [patches, setPatches] = useState<Patch[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ file: path, ...(scope ? { repo: scope } : {}) });
    api.get<{ patches: Patch[] }>(`${endpoint}?${params}`, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setPatches(value.patches); },
      (e) => { if (!controller.signal.aborted) setError(e.message); },
    );
    return () => controller.abort();
  }, [endpoint, path, scope]);
  return (
    <div className="git-file-diff" aria-live="polite">
      {error ? <p className="git-note">{error}</p>
        : !patches ? <p className="git-note"><span className="spinner" /> Загружаем diff…</p>
        : patches.length ? patches.map((patch) => <PatchBody key={patch.label} patch={patch} />)
        : <p className="git-note">Текстовых изменений для этого файла нет.</p>}
    </div>
  );
}

function RepositoryChanges({ repo, endpoint, revision }: { repo: Repository; endpoint: string; revision: number }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="git-repository" aria-label={repo.scope || 'Основной репозиторий'}>
      <div className="git-summary">
        <div className="git-repo">
          {repo.scope && <span className="git-repo-name">{repo.scope}</span>}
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
              {expanded && <FileDiff key={revision} endpoint={endpoint} path={file.path} scope={repo.scope} />}
            </li>
          );
        })}
      </ul>}
      {repo.total > repo.files.length && <p className="git-note">Показано {repo.files.length} из {repo.total} файлов.</p>}
    </section>
  );
}

export function ChangesView({ id, onMenu }: { id: string; onMenu: () => void }) {
  const [changes, setChanges] = useState<WorkspaceChanges>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const endpoint = `/api/sessions/${id}/changes`;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api.get<WorkspaceChanges>(endpoint, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setChanges(value); },
      (e) => { if (!controller.signal.aborted) setError(e.message); },
    ).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [endpoint, revision]);

  const repos = [...(changes?.repo ? [changes.repo] : []), ...(changes?.nested ?? [])];
  repos.sort((a, b) => Number(b.total > 0) - Number(a.total > 0));
  return (
    <div className="page">
      <ChatPageHeader id={id} onMenu={onMenu} tab="changes" label="Изменения">
        <button className="icon-btn" onClick={() => setRevision((r) => r + 1)} disabled={loading} title="Обновить изменения" aria-label="Обновить изменения"><IconReset /></button>
      </ChatPageHeader>
      <div className="page-body narrow git-body">
        {error && <p className="git-note" role="alert">{error}</p>}
        {loading && !changes && <p className="git-note" role="status"><span className="spinner" /> Загружаем изменения…</p>}
        {!loading && !error && !repos.length && <p className="git-note">В рабочей папке чата не найдено Git-репозиториев.</p>}
        {repos.map((repo) => <RepositoryChanges key={repo.root} repo={repo} endpoint={endpoint} revision={revision} />)}
        {changes?.scanTruncated && <p className="git-note">Проверена часть вложенных папок. Для отдельного репозитория откройте чат в его папке.</p>}
      </div>
    </div>
  );
}
