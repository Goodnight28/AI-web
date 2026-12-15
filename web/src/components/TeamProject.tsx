import { SearchSteps, useSearchTarget } from './HistorySearch';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { teamChatIndicator } from '../lib/chatStatus';
import { navigate, type Route } from '../lib/router';
import { fmtDateTime } from '../lib/format';
import { markChatSeen, useStore } from '../lib/store';
import type { SharedChat, TeamRepo } from '../../../server/src/team/project-types';
import { IconMenu, IconPlus, IconChevron, IconTeam, IconFolder } from './icons';
import { NewChat } from './NewChat';
import { TeamSettings } from './TeamSettings';
import { TeamArchiveTabs, TeamChatRow, ChatStatusDot, TeamChatEngine, newTeamChat, projectPath, teamChatEngine, useTeamSpace } from './TeamSpace';
import { TeamRepository } from './TeamRepository';
import './TeamProject.css';

export function TeamProject({ onMenu, route }: { onMenu: () => void; route: Extract<Route, { name: 'team' }> }) {
  const { archive, project, teamBaseline, setup, error: networkError, refresh } = useTeamSpace();
  const sessions = useStore(s => s.sessions);
  const activity = useStore(s => s.activity);
  const computerPending = useStore(s => s.computerPending);
  const seen = useStore(s => s.chatSeen);
  const { creating, from } = route;
  const selected = creating ? from : route.chat;
  const summary = project?.chats.find(c => c.id === selected);
  const [editing, setEditing] = useState<TeamRepo>();
  const [chat, setChat] = useState<SharedChat>();
  const target = useSearchTarget(!!chat);
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const [cloningId, setCloningId] = useState('');
  const [retry, setRetry] = useState(0);
  const missing = project && selected && !summary;
  const error = missing ? 'Чат удалён из команды.' : failure || networkError;

  useEffect(() => {
    if (!selected || summary?.updated === undefined) return;
    let disposed = false;
    api.post<{ chat: SharedChat }>(projectPath, { action: 'read', id: selected }).then(data => {
      if (!disposed) {
        setChat(data.chat);
        setFailure('');
        markChatSeen('team:' + data.chat.id, data.chat.updated);
      }
    }).catch(e => { if (!disposed) setFailure(e.message); });
    return () => { disposed = true; };
  }, [selected, summary?.updated, retry]);

  function back() { navigate('/team'); }
  async function remove() {
    setBusy(true);
    try {
      await api.post(projectPath, { action: 'delete', id: chat?.id });
      refresh();
      back();
    } catch (e) { setFailure((e as Error).message); }
    finally { setBusy(false); }
  }
  async function cloneRepo(id: string) {
    if (!project) return;
    setCloningId(id);
    setFailure('');
    try {
      await api.post<TeamRepo>(projectPath, { action: 'cloneRepo', projectKey: project.projectKey, id });
      refresh();
    } catch (e) { setFailure((e as Error).message); }
    finally { setCloningId(''); }
  }
  if (creating && project && (!from || (summary && chat))) {
    return <NewChat key={project.projectKey} onMenu={onMenu} team={{ key: project.projectKey, name: project.name, source: chat, repos: project.repos, repo: route.repo || chat?.repo || undefined }} />;
  }
  const localId = summary?.localId;
  const filter = project?.repos.find(r => r.id === route.repo);
  const chats = project?.chats.filter(c => !!c.archived === archive && (!filter || c.repo === filter.id)) ?? [];
  const repoName = (id?: string | null) => project?.repos.find(r => r.id === id)?.name || 'Без репозитория';
  return <div className="page">
    <header className="chat-header"><div className="chat-header-main">
      <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню"><IconMenu /></button>
      <h2 className="chat-title">Команда</h2>
    </div></header>
    {route.line && <div className="message-context-bar"><SearchSteps/><button className="btn btn-small" onClick={() => navigate('/team?chat=' + route.chat)}>К началу чата</button></div>}
    <div key={chat?.id ?? 'list'} className="page-body narrow team-project">
      {setup && <TeamSettings onReady={refresh} />}
      {error && <div className="team-project-error" role="alert">
        <span>{error}</span>
        <button className="link-btn" onClick={() => { setRetry(n => n + 1); refresh(); }}>Повторить</button>
        {!project && <button className="link-btn" onClick={() => navigate(creating ? '/team' : '/settings')}>{creating ? 'К проекту' : 'Настройки команды'}</button>}
      </div>}
      {!setup && !project && !error && <span className="spinner team-loading" role="status" aria-label="Загрузка проекта" />}
      {project && <>
        {project.delayed > 0 && <p role="status">Не удалось обновить чаты ({project.delayed}). AI-web повторит синхронизацию автоматически.</p>}
        {selected && <div><button className="link-btn" disabled={busy} onClick={back}>← {project.name}</button></div>}
        {missing ? null : chat ? <>
          <h3 className="team-chat-title">
            <TeamChatEngine engine={teamChatEngine({ engine: chat.engine ?? summary?.engine, localId }, sessions)} size={16} />
            <span>{chat.title}</span>
          </h3>
          <p>{repoName(chat.repo)} · {chat.author === project.me ? 'Вы' : chat.author} · {fmtDateTime(chat.updated)} · {chat.count} сообщ.</p>
          <div className="settings-actions">
            {localId && <button className="btn btn-primary" onClick={() => navigate('/s/' + localId)}>Открыть свой чат</button>}
            <button className={localId ? 'btn' : 'btn btn-primary'} onClick={() => navigate('/team/new?from=' + encodeURIComponent(chat.id))}>Продолжить в новом чате</button>
            {(project.owner || project.me === chat.author) && <button className="btn" onClick={() => setDeleting(true)}>Удалить</button>}
          </div>
          {deleting && <div className="card"><p>Убрать чат из проекта и прекратить синхронизацию? У автора сохранится локальная история. Продолжения останутся в проекте.</p>
            <div className="settings-actions"><button className="btn btn-danger" disabled={busy} onClick={remove}>Удалить из проекта</button>
              <button className="btn" onClick={() => setDeleting(false)}>Отмена</button></div></div>}
          {chat.messages.map((line, i) => <div key={i} ref={route.line === String(i) ? target : undefined}
            className={'team-line ' + line.role + (route.line === String(i) ? ' message-context-match' : '')}>
            <strong>{line.role === 'user' ? 'Пользователь' : 'Агент'}</strong>
            <pre>{line.text}</pre>
          </div>)}
        </> : selected ? <span className="spinner" /> : <>
          <div className="team-project-head"><h3>{project.name}</h3>
            <button className="btn btn-primary" onClick={() => navigate(newTeamChat(filter?.id))}><IconPlus size={16}/> Новый чат команды</button>
          </div>
          <p>Все участники видят сообщения и ответы агентов. Чаты бота по команде /task остаются личными.</p>
          <div className="team-project-head"><strong>Репозитории</strong>
            {!route.add && <button className="link-btn" onClick={() => navigate('/team?add=1')}>+ Добавить репозиторий</button>}
          </div>
          {(route.add || editing) && <TeamRepository key={editing?.id || 'add'} projectKey={project.projectKey} repo={editing}
            onCancel={() => route.add ? back() : setEditing(undefined)}
            onBound={repo => { setEditing(undefined); navigate('/team?repo=' + repo.id); }}/>}
          {!project.repos.length && !route.add && <p>Добавьте репозиторий по ссылке Git или выберите локальную папку — у участников команды он склонируется автоматически.</p>}
          {!!project.repos.length && <div className="card team-repos">
            {project.repos.map(r => <div key={r.id} className="team-repo-row">
              <div>
                <strong><IconFolder size={15}/> {r.name}</strong>
                {r.clone?.status === 'cloning'
                  ? <small className="team-repo-status" role="status"><span className="spinner" /> Клонируется в папку команды…</small>
                  : r.cwd
                    ? <small>{r.cwd}</small>
                    : r.clone?.status === 'error'
                      ? <small className="team-repo-error" role="alert">{r.clone.error}</small>
                      : r.remoteUrl
                        ? <small>Ожидает клонирования · {r.remoteUrl}</small>
                        : <small>Копия на этом сервере не выбрана</small>}
              </div>
              <div className="team-repo-actions">
                {r.clone?.status === 'error' && <>
                  <button className="link-btn" onClick={() => cloneRepo(r.id)} disabled={cloningId === r.id}>Повторить</button>
                  {r.clone.needsGitHub && <button className="link-btn" onClick={() => navigate('/settings')}>Подключить GitHub</button>}
                </>}
                {!r.cwd && r.remoteUrl && !r.clone && (
                  <button className="link-btn" onClick={() => cloneRepo(r.id)} disabled={cloningId === r.id}>Склонировать</button>
                )}
                <button className="link-btn" onClick={() => setEditing(r)} disabled={route.add}>{r.cwd ? 'Изменить папку' : 'Выбрать папку'}</button>
                <button className="btn" onClick={() => navigate(newTeamChat(r.id))}><IconPlus size={14}/> Чат</button>
              </div>
            </div>)}
          </div>}
          <div className="team-project-head"><strong>{filter ? 'Чаты · ' + filter.name : 'Чаты команды'}</strong>
            {filter && <button className="link-btn" onClick={back}>Все чаты</button>}
          </div>
          <TeamArchiveTabs/>
          <div className="card team-project-list">
            {!chats.length && <div className="empty-note"><IconTeam size={18} /> {archive ? 'Архив пуст' : 'Пока нет общих чатов'}</div>}
            {chats.map(c => {
              const status = teamChatIndicator(c, { activity, computerPending, seen, teamBaseline, active: false });
              return <TeamChatRow key={c.id} chat={c}><button onClick={() => navigate(c.localId ? '/s/' + c.localId : '/team?chat=' + c.id)}>
                <span className="team-project-chat">
                  <strong className="team-chat-title">
                    <TeamChatEngine engine={teamChatEngine(c, sessions)} />
                    <span>{c.title}</span>
                  </strong>
                  <small>{repoName(c.repo)} · {c.author === project.me ? 'Вы' : c.author} · {fmtDateTime(c.updated)} · {c.count} сообщ.</small>
                </span>
                <span className="team-project-chat-end">
                  <ChatStatusDot status={status} />
                  <IconChevron size={18}/>
                </span>
              </button></TeamChatRow>;
            })}
          </div>
        </>}
      </>}
    </div>
  </div>;
}
