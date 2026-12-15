import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { CHAT_INDICATOR_LABELS, teamChatIndicator, type ChatIndicator } from '../lib/chatStatus';
import { ENGINE_NAMES, chatEngine } from '../lib/format';
import { navigate, useRoute } from '../lib/router';
import { useStore } from '../lib/store';
import type { Engine, SessionItem } from '../lib/types';
import type { SharedSummary, TeamRepo } from '../../../server/src/team/project-types';
import { IconClaude, IconFolder, IconOpenAI, IconPlus, IconSparkle, IconTeam } from './icons';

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

export function teamChatEngine(
  chat: { engine?: Engine | null; localId?: string },
  sessions: Map<string, SessionItem>,
): Engine | undefined {
  if (chat.engine === 'claude' || chat.engine === 'codex' || chat.engine === 'gemini') return chat.engine;
  if (chat.localId) {
    const local = sessions.get(chat.localId);
    if (local) return chatEngine(local);
  }
  return undefined;
}

export function TeamChatEngine({ engine, size = 14 }: { engine?: Engine | null; size?: number }) {
  if (engine !== 'claude' && engine !== 'codex' && engine !== 'gemini') return null;
  const Mark = engine === 'gemini' ? IconSparkle : engine === 'codex' ? IconOpenAI : IconClaude;
  return (
    <span className={`session-engine ${engine}`} role="img" aria-label={ENGINE_NAMES[engine]} title={`Чат ${ENGINE_NAMES[engine]}`}>
      <Mark size={size} />
    </span>
  );
}

export function ChatStatusDot({ status }: { status: ChatIndicator }) {
  if (!status) return null;
  const label = CHAT_INDICATOR_LABELS[status];
  return <span className={`chat-status-dot ${status}`} role="status" aria-label={label} title={label} />;
}

const TeamSpace = createContext<{
  active: boolean; project?: Project; teamBaseline: number; setup: boolean; error: string; refresh: () => void;
}>({ active: false, teamBaseline: 0, setup: false, error: '', refresh: () => {} });
export const useTeamSpace = () => useContext(TeamSpace);

export function TeamSpaceProvider({ children }: { children: ReactNode }) {
  const route = useRoute();
  const shared = useStore(s => route.name === 'session' && s.sessions.get(route.id)?.teamChat);
  const active = route.name === 'team' || !!shared;
  const [project, setProject] = useState<Project>();
  const [teamBaseline, setTeamBaseline] = useState(0);
  const [error, setError] = useState('');
  const [setup, setSetup] = useState(false);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!active) {
      setProject(undefined);
      setTeamBaseline(0);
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
        const normalized = { ...data, repos: data.repos ?? [] };
        setProject(normalized);
        setTeamBaseline((prev) => prev || Math.max(Date.now(), ...normalized.chats.map((c) => c.updated)));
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
  return <TeamSpace.Provider value={{ active, project, teamBaseline, setup, error, refresh }}>{children}</TeamSpace.Provider>;
}

export function TeamSidebar() {
  const { project, teamBaseline, error, setup } = useTeamSpace();
  const sessions = useStore(s => s.sessions);
  const activity = useStore(s => s.activity);
  const computerPending = useStore(s => s.computerPending);
  const seen = useStore(s => s.chatSeen);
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
          {chats.map(c => {
            const isCurrent = current === c.id || Boolean(local && c.localId === local);
            const status = teamChatIndicator(c, { activity, computerPending, seen, teamBaseline, active: isCurrent });
            return <button key={c.id} className={'team-nav-chat' + (isCurrent ? ' on' : '')}
              onClick={() => navigate(c.localId ? '/s/' + c.localId : '/team?chat=' + c.id)}>
              <span className="team-nav-chat-title">
                <TeamChatEngine engine={teamChatEngine(c, sessions)} />
                <span className="ellipsis">{c.title}</span>
                <ChatStatusDot status={status} />
              </span>
              <small>{c.author === project.me ? 'Вы' : c.author} · {c.count} сообщ.</small>
            </button>;
          })}
        </section>;
      })}
      <button className="team-add-link" onClick={() => navigate('/team?add=1')}><IconPlus size={15} /> Добавить репозиторий</button>
    </> : <p>{setup ? 'Создайте команду или войдите по приглашению.' : error || 'Загрузка…'}</p>}
  </div>;
}
