import { useEffect, useRef, useState } from 'react';
import type { TeamRepo } from '../../../server/src/team/project-types';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { repoNameFromUrl } from '../lib/shared-chat';
import { useStore } from '../lib/store';
import { FolderPicker } from './FolderPicker';
import { IconFolder } from './icons';
import { projectPath, useTeamSpace } from './TeamSpace';

export function TeamRepository({ projectKey, repo, onBound, onCancel }: {
  projectKey: string; repo?: TeamRepo; onBound: (repo: TeamRepo) => void; onCancel: () => void;
}) {
  const form = useRef<HTMLElement>(null);
  useEffect(() => { form.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const boot = useStore(s => s.bootstrap);
  const { refresh, project } = useTeamSpace();
  const last = boot?.lastUsed?.cwd;
  const [mode, setMode] = useState<'url' | 'folder'>(repo ? 'folder' : 'url');
  const [remoteUrl, setRemoteUrl] = useState(repo?.remoteUrl || '');
  const [cwd, setCwd] = useState(repo?.cwd || (!repo && last !== boot?.telegramLinearFolder && last !== boot?.home ? last : '') || '');
  const [name, setName] = useState<string>();
  const derivedName = mode === 'url'
    ? repoNameFromUrl(remoteUrl)
    : cwd.split('/').filter(Boolean).pop() ?? '';
  const label = name ?? derivedName;
  const [browse, setBrowse] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const canSave = repo
    ? Boolean(cwd.trim() || (!repo.remoteUrl && remoteUrl.trim()))
    : mode === 'url'
      ? Boolean(remoteUrl.trim() && label.trim())
      : Boolean(cwd.trim() && label.trim());

  async function save() {
    if (!repo && project?.repos.some(r => r.name.toLowerCase() === label.trim().toLowerCase())) {
      setError('Такой репозиторий уже есть в команде. Выберите его в списке и настройте копию.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const expandedCwd = cwd.trim() ? cwd.trim().replace(/^~(?=\/|$)/, boot?.home || '~') : undefined;
      const payload = repo
        ? {
            action: 'bindRepo',
            projectKey,
            id: repo.id,
            cwd: expandedCwd,
            remoteUrl: remoteUrl.trim() || undefined,
          }
        : mode === 'url'
          ? {
              action: 'bindRepo',
              projectKey,
              name: label.trim(),
              remoteUrl: remoteUrl.trim(),
            }
          : {
              action: 'bindRepo',
              projectKey,
              name: label.trim(),
              cwd: expandedCwd,
              remoteUrl: remoteUrl.trim() || undefined,
            };
      const bound = await api.post<TeamRepo>(projectPath, payload);
      refresh();
      onBound(bound);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function cloneToTeamFolder() {
    if (!repo?.remoteUrl) return;
    setBusy(true);
    setError('');
    try {
      const updated = await api.post<TeamRepo>(projectPath, {
        action: 'cloneRepo',
        projectKey,
        id: repo.id,
      });
      refresh();
      onBound(updated);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return <section ref={form} className="card team-repo-form">
    <strong>{repo ? 'Ваша копия · ' + repo.name : 'Добавить репозиторий'}</strong>
    {!repo && (
      <div className="seg team-repo-mode" role="group" aria-label="Способ добавления репозитория">
        <button type="button" className={mode === 'url' ? 'on' : ''} aria-pressed={mode === 'url'} disabled={busy}
          onClick={() => { setMode('url'); setBrowse(false); setError(''); }}>По ссылке Git</button>
        <button type="button" className={mode === 'folder' ? 'on' : ''} aria-pressed={mode === 'folder'} disabled={busy}
          onClick={() => { setMode('folder'); setError(''); }}>Папка на сервере</button>
      </div>
    )}

    {repo?.remoteUrl && (
      <div className="team-repo-auto">
        <div className="team-repo-url">{repo.remoteUrl}</div>
        {repo.clone?.status === 'error' && (
          <div className="team-project-error" role="alert">
            <span>{repo.clone.error}</span>
            {repo.clone.needsGitHub && <button type="button" className="link-btn" onClick={() => navigate('/settings')}>Подключить GitHub</button>}
          </div>
        )}
        <div className="settings-actions">
          <button type="button" className="btn btn-primary" disabled={busy || repo.clone?.status === 'cloning'} onClick={cloneToTeamFolder}>
            {repo.clone?.status === 'cloning' ? 'Клонируется…' : 'Склонировать в папку команды'}
          </button>
        </div>
      </div>
    )}

    {(!repo && mode === 'url') && (
      <label className="field">Ссылка на Git-репозиторий
        <input
          value={remoteUrl}
          onChange={e => setRemoteUrl(e.target.value)}
          placeholder="https://github.com/org/repo.git"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          disabled={busy}
        />
      </label>
    )}

    {(repo || mode === 'folder') && (
      <>
        <div className="field">
          <label htmlFor="team-folder">{repo ? 'Или выберите существующую папку Git на этом сервере' : 'Папка Git на этом сервере'}</label>
          <div className="cwd-row">
            <input id="team-folder" value={cwd} onChange={e => setCwd(e.target.value)} placeholder="/home/dev/project" spellCheck={false} disabled={busy} />
            <button type="button" className="btn" aria-expanded={browse} onClick={() => setBrowse(!browse)}><IconFolder size={15} /> Обзор</button>
          </div>
        </div>
        {browse && <FolderPicker value={cwd} onPick={setCwd} onClose={() => setBrowse(false)} />}
        {(!repo || !repo.remoteUrl) && (
          <label className="field">{repo ? 'Git URL для автоклонирования команды' : 'Git URL для команды (необязательно)'}
            <input
              value={remoteUrl}
              onChange={e => setRemoteUrl(e.target.value)}
              placeholder={repo ? 'https://github.com/org/repo.git' : 'Автоматически из git origin'}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              disabled={busy}
            />
          </label>
        )}
      </>
    )}

    {!repo && <label className="field">Название для команды
      <input value={label} maxLength={80} onChange={e => setName(e.target.value)} disabled={busy} placeholder="Название репозитория" />
    </label>}

    <span className="field-hint">
      {repo
        ? 'Можно склонировать репозиторий автоматически в папку проектов команды или указать свою локальную копию. Код обновляйте через Git.'
        : mode === 'url'
          ? 'AI-web сохранит ссылку для команды и автоматически склонирует репозиторий в папку проектов команды на вашем сервере и у участников.'
          : 'Ссылка из git origin сохранится для команды, чтобы у остальных репозиторий склонировался сам. Путь останется на этом сервере.'}
    </span>
    {error && <span role="alert" className="team-project-error">{error}</span>}
    <div className="settings-actions">
      <button type="button" className="btn btn-primary" onClick={save} disabled={busy || !canSave}>
        {busy ? 'Сохраняем…' : repo ? (cwd.trim() ? 'Сохранить папку' : 'Сохранить ссылку и склонировать') : mode === 'url' ? 'Добавить и склонировать' : 'Добавить'}
      </button>
      <button type="button" className="btn" onClick={onCancel} disabled={busy}>Отмена</button>
    </div>
  </section>;
}
