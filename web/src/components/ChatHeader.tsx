import { useEffect, useRef, useState } from 'react';
import type { SharedSummary } from '../../../server/src/team/project-types';
import { useStore } from '../lib/store';
import { ENGINE_NAMES, chatEngine, compact, money, shortPath } from '../lib/format';
import { copyWithToast } from '../lib/markdown';
import { toast } from '../lib/toast';
import { filesUrl } from '../lib/files';
import { usesComputerFiles } from '../lib/computers';
import { navigate } from '../lib/router';
import { openTerminal } from '../lib/terminals';
import { ChatMoveDialog } from './ChatMoveDialog';
import { ComputerAccessModal } from './ChatComputers';
import { ScrollingTitle } from './ScrollingTitle';
import type { RunnerState, SessionItem } from '../lib/types';
import { IconArchive, IconClaude, IconCopy, IconEdit, IconFolder, IconMenu, IconMore, IconOpenAI, IconShield, IconSparkle, IconTerminal, IconUnarchive } from './icons';

export function ChatTabs({ id, tab }: { id: string; tab?: 'changes' | 'browser' }) {
  const mac = useStore((s) => s.sessions.get(id)?.target === 'mac' || usesComputerFiles(s.sessions.get(id)?.computer));
  if (mac && !tab) return null;
  return (
    <nav className="chat-tabs" aria-label="Разделы чата">
      <button type="button" aria-current={!tab ? 'page' : undefined} onClick={() => navigate(`/s/${id}`)}>Чат</button>
      {!mac && <button type="button" aria-current={tab === 'changes' ? 'page' : undefined} onClick={() => navigate(`/s/${id}/changes`)}>Изменения</button>}
      {!mac && <button type="button" aria-current={tab === 'browser' ? 'page' : undefined} onClick={() => navigate(`/s/${id}/browser`)}>Браузер</button>}
    </nav>
  );
}

export function ChatPageHeader({ id, onMenu, tab, label, children }: {
  id: string; onMenu: () => void; tab?: 'changes' | 'browser'; label: string; children?: React.ReactNode;
}) {
  const session = useStore((s) => s.sessions.get(id));
  return (
    <header className="chat-header">
      <div className="chat-header-main">
        <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню"><IconMenu /></button>
        <div className="chat-title-wrap">
          <h2 className="chat-title ellipsis">{session?.title || label}</h2>
          {session?.cwd && <div className="chat-sub ellipsis" title={session.cwd}>{session.cwd}</div>}
        </div>
        {children}
      </div>
      <ChatTabs id={id} tab={tab} />
    </header>
  );
}

interface Props {
  shared?: SharedSummary;
  onFork: () => void;
  id: string;
  onMenu: () => void;
  session?: SessionItem;
  onArchive: (archived: boolean) => void;
  onRename: (title: string) => Promise<void>;
  runner: RunnerState | null;
}

export function ChatHeader({ id, shared, onFork, onMenu, session, onArchive, onRename, runner }: Props) {
  const home = useStore((s) => s.bootstrap?.home);
  const names = useStore((s) => s.projectNames);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [menu, setMenu] = useState(false);
  const [move, setMove] = useState(false);
  const [attach, setAttach] = useState(false);
  const hasOnlineMac = useStore((state) => state.computers.some((item) => item.online && !item.disabled));
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menu]);

  const archived = session?.teamChat ? !!shared?.archived : session?.archived;
  const mac = session?.target === 'mac';
  const computer = session?.computer;
  const remote = mac || usesComputerFiles(computer);
  const canAttach = session && !shared && !session.teamChat && !mac && !computer;
  const online = useStore((s) => computer ? s.computers.find((item) => item.id === computer.computerId)?.online : false);
  const engine = chatEngine(session ?? runner);
  const Mark = engine === 'gemini' ? IconSparkle : engine === 'codex' ? IconOpenAI : IconClaude;
  const cost = mac || engine === 'gemini' ? null : session?.cost ?? runner?.lastResult?.costUsd ?? null;

  async function saveTitle() {
    const t = title.trim();
    setEditing(false);
    if (t && t !== session?.title) {
      try {
        await onRename(t);
      } catch (err) {
        toast((err as Error).message, 'error');
      }
    }
  }

  return (
    <header className="chat-header">
      <div className="chat-header-main">
        <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
          <IconMenu />
        </button>
        <span className={`session-engine ${engine}`} role="img" aria-label={ENGINE_NAMES[engine]} title={`Чат ${ENGINE_NAMES[engine]}`}>
          <Mark size={32} />
        </span>
        <div className="chat-title-wrap">
          {editing ? (
            <input
              className="title-input"
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={saveTitle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveTitle();
                if (e.key === 'Escape') setEditing(false);
              }}
            />
          ) : (
            <h2
              className="chat-title"
              title="Нажмите, чтобы переименовать"
              onClick={() => {
                setTitle(session?.title || '');
                setEditing(true);
              }}
            >
              <ScrollingTitle text={session?.title || 'Новый чат'} />
            </h2>
          )}
          <div className="chat-sub">
            {session?.teamChat && <span className="badge" title="Текст чата автоматически видят все участники">Команда</span>}
            {computer && computer.workspace !== 'vps' && <span className="badge" title={online ? 'Компьютер подключён' : 'Компьютер отключён'}>{computer.name}{(computer.targets?.length ?? 1) > 1 ? ` +${computer.targets.length - 1}` : online ? '' : ' · не в сети'}</span>}
            {computer?.workspace === 'vps' && <span className="badge" title="Рабочая папка на VPS">VPS</span>}
            {mac && <span className="badge" title="Команды и MCP выполняются на Mac">Мой Mac</span>}
            <span className="ellipsis" title={session?.cwd || runner?.cwd || ''}>{names[session?.cwd || runner?.cwd || ''] || shortPath(session?.cwd || runner?.cwd, home)}</span>
            {session?.live && (
              <span className="badge" title="Открыт в терминале">
                <IconTerminal size={11} /> терминал
              </span>
            )}
            {archived && <span className="badge">архив</span>}
          </div>
        </div>
        <div className="header-stats" title={session ? `Вход: ${compact(session.tokens.input)} · Выход: ${compact(session.tokens.output)} · Кеш чтение: ${compact(session.tokens.cacheRead)} · Кеш запись: ${compact(session.tokens.cacheWrite)}` : ''}>
          <span className="stat">{cost !== null ? money(cost) : ''}</span>
        </div>
        <div className="menu-wrap" ref={menuRef}>
          <button className="icon-btn" onClick={() => setMenu(!menu)} aria-label="Ещё" aria-expanded={menu}>
            <IconMore />
          </button>
          {menu && (
            <div className="menu" role="menu">
              <button role="menuitem" onClick={() => { setMenu(false); onFork(); }}>
                <IconCopy size={14} /> Создать форк
              </button>
              <button
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  setTitle(session?.title || '');
                  setEditing(true);
                }}
              >
                <IconEdit size={14} /> Переименовать
              </button>
              {session && !remote && (
                <button role="menuitem" onClick={() => { setMenu(false); setMove(true); }}>
                  <IconFolder size={14} /> Перенести в другую папку
                </button>
              )}
              {canAttach && hasOnlineMac && (
                <button role="menuitem" onClick={() => { setMenu(false); setAttach(true); }}>
                  <IconShield size={14} /> Подключить Mac
                </button>
              )}
              <button
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  onArchive(!archived);
                }}
              >
                {archived ? <IconUnarchive size={14} /> : <IconArchive size={14} />}
                {archived ? 'Вернуть из архива' : session?.teamChat ? 'В архив команды' : 'В архив'}
              </button>
              {engine === 'claude' && !mac && !computer && (
                <button
                  role="menuitem"
                  onClick={() => {
                    setMenu(false);
                    copyWithToast(`cd ${session?.cwd || '~'} && claude --resume ${id}`, 'Команда скопирована');
                  }}
                >
                  <IconTerminal size={14} /> Продолжить в терминале
                </button>
              )}
              {!remote && <button
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  void openTerminal(session?.cwd || runner?.cwd || undefined);
                }}
              >
                <IconTerminal size={14} /> Терминал в папке чата
              </button>}
              {!remote && (session?.cwd || runner?.cwd) && (
                <button
                  role="menuitem"
                  onClick={() => {
                    setMenu(false);
                    navigate(filesUrl((session?.cwd || runner?.cwd)!));
                  }}
                >
                  <IconFolder size={14} /> Файлы в папке чата
                </button>
              )}
              <button
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  copyWithToast(id, 'ID скопирован');
                }}
              >
                <IconCopy size={14} /> Скопировать ID
              </button>
            </div>
          )}
        </div>
      </div>
      <ChatTabs id={id} />
      {move && session && <ChatMoveDialog chats={[session]} onClose={() => setMove(false)} />}
      {attach && canAttach && <ComputerAccessModal key={id} id={id} onClose={() => setAttach(false)} />}
    </header>
  );
}
