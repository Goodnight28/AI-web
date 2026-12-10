import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { EngineContext } from '../lib/engine';
import { useFileLinks } from '../lib/files';
import { modelLabel } from '../lib/format';
import { mergeSubagentWindow, subagentWindowQuery } from '../lib/subagents';
import type { Engine, SubagentInfo, WindowResult } from '../lib/types';
import { MessageRow } from './MessageRow';
import { IconBot, IconX } from './icons';

const LABEL: Record<SubagentInfo['status'], string> = { running: 'Работает', waiting: 'Ожидает', completed: 'Готов', stopped: 'Остановлен', failed: 'Ошибка', unknown: 'Статус неизвестен' };
const active = (a: SubagentInfo) => a.status === 'running' || a.status === 'waiting';

function SubagentChat({ parentId, agent, agentId, engine, cwd, onClose }: { parentId: string; agent?: SubagentInfo; agentId: string; engine: Engine; cwd?: string | null; onClose(): void }) {
  const base = `/api/sessions/${parentId}/subagents/${encodeURIComponent(agentId)}`;
  const [data, setData] = useState<WindowResult | null>(null);
  const dataRef = useRef<WindowResult | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  const [older, setOlder] = useState(false);
  const retry = useRef<() => void>(() => {});
  const scroll = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  useFileLinks(scrollEl, cwd);
  const sticky = useRef(true);
  const restore = useRef<{ height: number; top: number } | null>(null);

  function accept(w: WindowResult) {
    const next = mergeSubagentWindow(dataRef.current, w);
    dataRef.current = next; setData(next); setVersion((n) => n + 1);
  }
  useEffect(() => {
    let canceled = false, busy = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (canceled || busy) return;
      busy = true;
      let catchup = false;
      try {
        if (!document.hidden) {
          const current = dataRef.current;
          let w = await api.get<WindowResult>(`${base}/messages?${subagentWindowQuery(current)}`);
          if (canceled) return;
          if (current && (w.epoch !== current.epoch || w.total < current.total)) w = await api.get<WindowResult>(`${base}/messages?tail=80`);
          if (!canceled) {
            accept(w); setError('');
            catchup = (w.items.at(-1)?.seq ?? -1) < w.total - 1;
          }
        }
      } catch (err) { if (!canceled) setError((err as Error).message || 'Не удалось прочитать чат'); }
      finally { busy = false; if (!canceled) timer = setTimeout(() => void poll(), catchup ? 0 : 2000); }
    }
    retry.current = () => { clearTimeout(timer); void poll(); };
    void poll();
    return () => { canceled = true; clearTimeout(timer); };
  }, [base]);

  useLayoutEffect(() => {
    const el = scroll.current; if (!el) return;
    if (restore.current) { el.scrollTop = restore.current.top + el.scrollHeight - restore.current.height; restore.current = null; }
    else if (sticky.current) el.scrollTop = el.scrollHeight;
  }, [version]);

  async function loadOlder() {
    const current = dataRef.current;
    if (!current?.start || older) return;
    setOlder(true);
    try {
      const w = await api.get<WindowResult>(`${base}/messages?before=${current.start}&limit=80`);
      if (dataRef.current && (w.epoch !== dataRef.current.epoch || w.total < dataRef.current.total)) return;
      if (scroll.current) restore.current = { height: scroll.current.scrollHeight, top: scroll.current.scrollTop };
      sticky.current = false; accept(w); setError('');
    } catch (err) { setError((err as Error).message); }
    finally { setOlder(false); }
  }
  const results = useMemo(() => new Map(Object.entries(data?.toolResults ?? {})), [data]);
  const running = agent ? active(agent) : false;
  return (
    <section className="subagent-conversation" aria-label="Чат сабагента">
      <div className="subagent-chat-head">
        <div className="subagent-chat-title"><strong>{agent?.name || 'Сабагент'}</strong><span className={`subagent-status ${agent?.status || 'unknown'}`}>{agent ? LABEL[agent.status] : 'Просмотр'}</span></div>
        <button className="icon-btn" onClick={onClose} aria-label="Закрыть чат сабагента"><IconX size={17} /></button>
      </div>
      {agent?.task && <div className="subagent-chat-task">{agent.task}</div>}
      {error && <div className="subagent-error" role="alert">{error} <button className="link-btn" onClick={() => retry.current()}>Повторить</button></div>}
      <div
        className="subagent-messages"
        ref={(node) => {
          scroll.current = node;
          setScrollEl(node);
        }}
        onScroll={() => { const el = scroll.current; if (el) sticky.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
      >
        {data?.start ? <button className="link-btn subagent-older" disabled={older} onClick={() => void loadOlder()}>{older ? 'Загрузка…' : 'Показать раньше'}</button> : null}
        {!data && !error && <div className="subagent-empty"><span className="spinner" /> Загрузка чата…</div>}
        {data && !data.items.length && <div className="subagent-empty">Сообщений пока нет</div>}
        <EngineContext.Provider value={engine}>
          {data?.items.map((item, i) => <MessageRow key={item.uuid} item={item} prevKind={data.items[i - 1]?.kind} sessionId={parentId} cwd={cwd ?? null} results={results} resultsVersion={version} running={running} apiBase={base} />)}
        </EngineContext.Provider>
      </div>
    </section>
  );
}

export function SubagentsPanel({ parentId, engine, cwd }: { parentId: string; engine: Engine; cwd?: string | null }) {
  const [desktop, setDesktop] = useState(() => window.matchMedia('(min-width: 861px)').matches);
  const [agents, setAgents] = useState<SubagentInfo[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const media = window.matchMedia('(min-width: 861px)');
    const change = () => setDesktop(media.matches);
    media.addEventListener('change', change); return () => media.removeEventListener('change', change);
  }, []);
  useEffect(() => {
    if (!desktop) return;
    let canceled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        if (!document.hidden) {
          const r = await api.get<{ agents: SubagentInfo[] }>(`/api/sessions/${parentId}/subagents`);
          if (!canceled) { setAgents(r.agents); setError(''); }
        }
      } catch { if (!canceled) setError('Список сабагентов временно недоступен'); }
      finally { if (!canceled) timer = setTimeout(() => void poll(), 2000); }
    }
    void poll();
    return () => { canceled = true; clearTimeout(timer); };
  }, [desktop, parentId]);
  const sorted = useMemo(() => [...agents].sort((a, b) => Number(active(b)) - Number(active(a)) || b.updatedAt - a.updatedAt), [agents]);
  if (!desktop || (!agents.length && !error)) return null;
  return (
    <aside className="subagents-panel" aria-label="Сабагенты">
      <div className="subagents-title"><IconBot size={17} /><strong>Сабагенты</strong><span className="muted">{agents.filter(active).length}/{agents.length}</span></div>
      {error && <div className="subagent-error" role="alert">{error}</div>}
      <div className="subagents-list">
        {sorted.map((a) => <button key={a.id} className={`subagent-item${selected === a.id ? ' selected' : ''}`} onClick={() => setSelected(a.id)} aria-label={`Открыть чат: ${a.name}`}>
          <span className="subagent-item-head"><strong className="ellipsis">{a.name}</strong><span className={`subagent-status ${a.status}`}>{LABEL[a.status]}</span></span>
          {a.task && <span className="subagent-task">{a.task}</span>}
          {a.model && <span className="subagent-model">{modelLabel(a.model)}</span>}
        </button>)}
      </div>
      {selected && <SubagentChat key={`${parentId}:${selected}`} parentId={parentId} agentId={selected} agent={agents.find((a) => a.id === selected)} engine={engine} cwd={cwd} onClose={() => setSelected(null)} />}
    </aside>
  );
}
