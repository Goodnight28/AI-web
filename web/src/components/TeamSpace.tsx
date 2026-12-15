import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { toast } from '../lib/toast';
import { useChatMenu } from './ChatMenu';
import { IconArchive, IconCopy, IconTrash, IconUnarchive } from './icons';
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
  archiveChat: (id: string, archived: boolean) => Promise<void>;
  archive: boolean; setArchive: (value: boolean) => void;
  active: boolean; project?: Project; teamBaseline: number; setup: boolean; error: string; refresh: () => void;
}>({ archiveChat: async () => {}, archive: false, setArchive: () => {}, active: false, teamBaseline: 0, setup: false, error: '', refresh: () => {} });
export const useTeamSpace = () => useContext(TeamSpace);

export function TeamSpaceProvider({ children }: { children: ReactNode }) {
  const route = useRoute();
  const shared = useStore(s => route.name === 'session' && s.sessions.get(route.id)?.teamChat);
  const active = route.name === 'team' || !!shared;
  const [archive, setArchive] = useState(false);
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
  async function archiveChat(id: string, archived: boolean) {
    try {
      const result = await api.post<{ archived?: boolean }>(projectPath, { action: archived ? 'archive' : 'unarchive', id });
      if (result.archived !== archived) throw new Error('Сервер не подтвердил изменение архива');
      setProject(prev => prev && prev.projectKey === project?.projectKey ? {
        ...prev, chats: prev.chats.map(c => c.id === id ? { ...c, archived: Number(archived) } : c),
      } : prev);
      refresh();
      toast(archived ? 'Чат в архиве команды' : 'Чат восстановлен', 'ok');
    } catch (e) {
      const message = (e as Error).message;
      toast(message === 'Неизвестное действие.' || (message === 'Нет доступа к изменению чата.' &&
        project?.chats.find(c => c.id === id)?.archived === undefined)
        ? 'Сервер команды ещё не поддерживает архив. Повторите после обновления сервера.'
        : 'Не удалось изменить архив команды. ' + message, 'error', 8000);
    }
  }
  return <TeamSpace.Provider value={{ archiveChat, archive, setArchive, active, project, teamBaseline, setup, error, refresh }}>{children}</TeamSpace.Provider>;
}

export function TeamArchiveTabs() {
  const { archive, setArchive, project } = useTeamSpace();
  return <div className="seg team-archive-tabs" role="group" aria-label="Чаты команды">
    <button className={!archive ? 'on' : ''} aria-pressed={!archive} onClick={() => setArchive(false)}>Активные</button>
    <button className={archive ? 'on' : ''} aria-pressed={archive} onClick={() => setArchive(true)}>Архив · {project?.chats.filter(c => c.archived).length ?? 0}</button>
  </div>;
}

export function TeamChatRow({ chat, children }: { chat: Project['chats'][number]; children: ReactNode }) {
  const { project, refresh, archiveChat } = useTeamSpace();
  const context = useChatMenu();
  const route = useRoute();
  async function remove() {
    if (!window.confirm('Удалить «' + chat.title + '» из команды навсегда? У автора сохранится локальная история. Форки останутся.')) return;
    try {
      await api.post(projectPath, { action: 'delete', id: chat.id });
      refresh();
      if ((route.name === 'team' && (route.chat === chat.id || route.from === chat.id)) ||
          (route.name === 'session' && route.id === chat.localId)) navigate('/team');
      toast('Чат удалён из команды', 'ok');
    } catch (e) { toast((e as Error).message, 'error'); }
  }
  return <div className="team-chat-row" onContextMenu={context.open}>
    {children}
    {context.trigger}
    {context.menu(<>
      <button onClick={() => navigate('/team?chat=' + chat.id)}><IconTeam size={15}/> Открыть общую историю</button>
      <button onClick={() => navigate('/team/new?from=' + chat.id)}><IconCopy size={15}/> Создать форк</button>
      {(project?.owner || project?.me === chat.author) && <>
        <button onClick={() => archiveChat(chat.id, !chat.archived)}>
          {chat.archived ? <IconUnarchive size={15}/> : <IconArchive size={15}/>}
          {chat.archived ? 'Вернуть из архива' : 'В архив команды'}
        </button>
        <button className="danger" onClick={remove}><IconTrash size={15}/> Удалить из команды</button>
      </>}
    </>)}
  </div>;
}

export function TeamSidebar() {
  const { archive, project, teamBaseline, error, setup } = useTeamSpace();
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
      <TeamArchiveTabs/>
      {archive && !project.chats.some(c => c.archived) && <p>Архив пуст</p>}
      {[...project.repos, { id: '', name: 'Без репозитория' }].map(repo => {
        const chats = project.chats.filter(c => !!c.archived === archive && (c.repo || '') === repo.id);
        if ((!repo.id || archive) && !chats.length) return null;
        return <section key={repo.id} className="team-navigation-group">
          <div>
            <button onClick={() => navigate(repo.id ? '/team?repo=' + repo.id : '/team')}><IconFolder size={14} /><span className="ellipsis">{repo.name}</span></button>
            {repo.id && <button className="icon-btn tiny" onClick={() => navigate(newTeamChat(repo.id))} aria-label={'Новый чат · ' + repo.name}><IconPlus size={15}/></button>}
          </div>
          {chats.map(c => {
            const isCurrent = current === c.id || Boolean(local && c.localId === local);
            const status = teamChatIndicator(c, { activity, computerPending, seen, teamBaseline, active: isCurrent });
            return <TeamChatRow key={c.id} chat={c}><button className={'team-nav-chat' + (isCurrent ? ' on' : '')}
              onClick={() => navigate(c.localId ? '/s/' + c.localId : '/team?chat=' + c.id)}>
              <span className="team-nav-chat-title">
                <TeamChatEngine engine={teamChatEngine(c, sessions)} />
                <span className="ellipsis">{c.title}</span>
                <ChatStatusDot status={status} />
              </span>
              <small>{c.author === project.me ? 'Вы' : c.author} · {c.count} сообщ.</small>
            </button></TeamChatRow>;
          })}
        </section>;
      })}
      <button className="team-add-link" onClick={() => navigate('/team?add=1')}><IconPlus size={15} /> Добавить репозиторий</button>
    </> : <p>{setup ? 'Создайте команду или войдите по приглашению.' : error || 'Загрузка…'}</p>}
  </div>;
}
