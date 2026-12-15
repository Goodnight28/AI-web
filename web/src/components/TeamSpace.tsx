import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { navigate, useRoute } from '../lib/router';
import { useStore } from '../lib/store';
import type { SharedSummary, TeamRepo } from '../../../server/src/team/project-types';
import { IconFolder, IconPlus, IconTeam } from './icons';

export const projectPath = '/api/team/project';
export interface Project {
  name: string;
  teamId?: string;
  owner: boolean;
  me: number;
  projectKey: string;
  delayed: number;
  repos: TeamRepo[];
  chats: (SharedSummary & { localId?: string })[];
}
export const newTeamChat = (repo?: string | null) => repo ? '/team/new?repo=' + encodeURIComponent(repo) : '/team/new';

const TeamSpace = createContext<{
  active: boolean; project?: Project; setup: boolean; error: string; refresh: () => void;
}>({ active: false, setup: false, error: '', refresh: () => {} });
export const useTeamSpace = () => useContext(TeamSpace);

export function TeamSpaceProvider({ children }: { children: ReactNode }) {
  const route = useRoute();
  const shared = useStore(s => route.name === 'session' && s.sessions.get(route.id)?.teamChat);
  const active = route.name === 'team' || !!shared;
  const [project, setProject] = useState<Project>();
  const [error, setError] = useState('');
  const [setup, setSetup] = useState(false);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!active) {
      setProject(undefined);
      setSetup(false);
      setError('');
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function list() {
      try {
        const data = await api.post<Project>(projectPath, { action: 'list' });
        if (disposed) return;
        setProject({ ...data, repos: data.repos ?? [] });
        setSetup(false);
        setError('');
      } catch (e) {
        if (disposed) return;
        const status = await api.get<{ groupName?: string; confirm?: string }>('/api/team').catch(() => undefined);
        if (disposed) return;
        if (status && (!status.groupName || status.confirm)) {
          setSetup(true);
          setProject(undefined);
          setError('');
          return;
        }
        setError((e as Error).message);
      }
      if (!disposed) timer = setTimeout(list, 3000);
    }
    void list();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, version]);
  return <TeamSpace.Provider value={{ active, project, setup, error, refresh }}>{children}</TeamSpace.Provider>;
}

export function TeamSidebar() {
  const { project, error, setup } = useTeamSpace();
  const route = useRoute();
  const current = route.name === 'team' ? route.chat : undefined;
  const local = route.name === 'session' ? route.id : undefined;
  return <div className="team-navigation">
    <button className="team-overview" onClick={() => navigate('/team')}>
      <IconTeam size={17} /><span className="ellipsis">{project?.name || 'Команда'}</span>
    </button>
    {project ? <>
      {[...project.repos, { id: '', name: 'Без репозитория' }].map(repo => {
        const chats = project.chats.filter(c => (c.repo || '') === repo.id);
        if (!repo.id && !chats.length) return null;
        return <section key={repo.id} className="team-navigation-group">
          <div>
            <button onClick={() => navigate(repo.id ? '/team?repo=' + repo.id : '/team')}><IconFolder size={14} /><span className="ellipsis">{repo.name}</span></button>
            {repo.id && <button className="icon-btn tiny" onClick={() => navigate(newTeamChat(repo.id))} aria-label={'Новый чат · ' + repo.name}><IconPlus size={15}/></button>}
          </div>
          {chats.map(c => <button key={c.id} className={'team-nav-chat' + (current === c.id || (local && c.localId === local) ? ' on' : '')}
            onClick={() => navigate(c.localId ? '/s/' + c.localId : '/team?chat=' + c.id)}>
            <span className="ellipsis">{c.title}</span><small>{c.author === project.me ? 'Вы' : c.author} · {c.count} сообщ.</small>
          </button>)}
        </section>;
      })}
      <button className="team-add-link" onClick={() => navigate('/team?add=1')}><IconPlus size={15} /> Добавить репозиторий</button>
    </> : <p>{setup ? 'Создайте команду или войдите по приглашению.' : error || 'Загрузка…'}</p>}
  </div>;
}
