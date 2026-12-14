import { useEffect, useRef, useState } from 'react';
import type { TeamRepo } from '../../../server/src/team/project-types';
import { api } from '../lib/api';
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
  const [cwd, setCwd] = useState(repo?.cwd || (!repo && last !== boot?.telegramLinearFolder && last !== boot?.home ? last : '') || '');
  const [name, setName] = useState<string>();
  const label = name ?? cwd.split('/').filter(Boolean).pop() ?? '';
  const [browse, setBrowse] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    if (!repo && project?.repos.some(r => r.name.toLowerCase() === label.trim().toLowerCase())) {
      setError('Такой репозиторий уже есть в команде. Выберите его в списке и укажите свою папку.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const bound = await api.post<TeamRepo>(projectPath, {
        action: 'bindRepo', projectKey, id: repo?.id, name: repo ? undefined : label.trim(),
        cwd: cwd.trim().replace(/^~(?=\/|$)/, boot?.home || '~'),
      });
      refresh();
      onBound(bound);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section ref={form} className="card team-repo-form">
    <strong>{repo ? 'Ваша копия · ' + repo.name : 'Добавить репозиторий'}</strong>
    <div className="field">
      <label htmlFor="team-folder">Папка Git на этом сервере</label>
      <div className="cwd-row">
        <input id="team-folder" value={cwd} onChange={e => setCwd(e.target.value)} placeholder="/home/dev/project" spellCheck={false} disabled={busy}/>
        <button className="btn" aria-expanded={browse} onClick={() => setBrowse(!browse)}><IconFolder size={15}/> Обзор</button>
      </div>
    </div>
    {browse && <FolderPicker value={cwd} onPick={setCwd} onClose={() => setBrowse(false)} />}
    {!repo && <label className="field">Название для команды
      <input value={label} maxLength={80} onChange={e => setName(e.target.value)} disabled={busy} placeholder="Название репозитория"/>
    </label>}
    <span className="field-hint">Участники увидят название и выберут свои копии. Путь останется на этом сервере. Код обновляйте через Git.</span>
    {error && <span role="alert" className="team-project-error">{error}</span>}
    <div className="settings-actions">
      <button className="btn btn-primary" onClick={save} disabled={busy || !cwd.trim() || (!repo && !label.trim())}>{busy ? 'Проверяем…' : repo ? 'Сохранить папку' : 'Добавить'}</button>
      <button className="btn" onClick={onCancel} disabled={busy}>Отмена</button>
    </div>
  </section>;
}
