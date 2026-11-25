import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { displayItems } from '../lib/chatDisplay';
import { buildRows } from '../lib/chatRows';
import { EngineContext } from '../lib/engine';
import { useFileLinks } from '../lib/files';
import { navigate } from '../lib/router';
import { useStore } from '../lib/store';
import { useChatFilePreview } from '../lib/useFilePreview';
import type { Engine, WindowResult } from '../lib/types';
import { ActivityGroup } from './ActivityGroup';
import { ChatPageHeader } from './ChatHeader';
import { MessageRow } from './MessageRow';

const FilePreviewPanel = lazy(() =>
  import('./FilePreviewPanel').catch((err) => {
    location.reload();
    throw err;
  }),
);

export function MessageContextView({ id, message, engine, onMenu }: { id: string; message: string; engine?: Engine; onMenu: () => void }) {
  const session = useStore((s) => s.sessions.get(id));
  const [history, setHistory] = useState<WindowResult & { matchMissing?: boolean }>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const target = useRef<HTMLDivElement>(null);
  useFileLinks(bodyEl, session?.cwd);
  const preview = useChatFilePreview(`${id}:${message}`);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ around: message });
    if (engine) params.set('engine', engine);
    api.get<WindowResult & { matchMissing?: boolean }>(`/api/sessions/${id}/messages?${params}`, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setHistory(result); },
      (e) => { if (!controller.signal.aborted) setError((e as Error).message); },
    );
    return () => controller.abort();
  }, [id, message, engine]);

  const results = useMemo(() => new Map(Object.entries(history?.toolResults ?? {})), [history]);
  const rows = useMemo(() => history ? buildRows(displayItems(history.items, null, history.start)) : [], [history]);
  useLayoutEffect(() => {
    target.current?.scrollIntoView({ block: 'start' });
  }, [rows]);

  return (
    <div className={`chat-layout${preview.active ? ' has-file-preview' : ''}`}>
    <div className="page">
      <ChatPageHeader id={id} onMenu={onMenu} label="Результат поиска" />
      <div className="message-context-bar">
        <span>Результат поиска</span>
        <button className="btn btn-small" onClick={() => navigate(`/s/${id}`)}>К последним сообщениям</button>
      </div>
      <div className="page-body message-context-body" ref={setBodyEl}>
        {error && <p className="git-note" role="alert">{error}</p>}
        {!history && !error && <p className="git-note" role="status"><span className="spinner" /> Загружаем сообщения…</p>}
        {history?.matchMissing && <p className="git-note">Совпадение не найдено в открытой истории. Показаны последние сообщения.</p>}
        <EngineContext.Provider value={session?.engine ?? engine ?? 'claude'}>
          {rows.map((row) => {
            const afterAssistant = row.prev?.kind === 'assistant' && !row.prev.synthetic;
            const props = { sessionId: id, cwd: session?.cwd, results, resultsVersion: 0, running: false };
            if (row.kind === 'group') {
              return <ActivityGroup key={row.key} items={row.items} showHead={!afterAssistant} open={open.has(row.key)} {...props} onToggle={() => {
                setOpen((prev) => {
                  const next = new Set(prev);
                  if (!next.delete(row.key)) next.add(row.key);
                  return next;
                });
              }} />;
            }
            const matched = row.item.uuid === message || row.item.itemId === message;
            return (
              <div key={row.key} ref={matched ? target : undefined} className={matched ? 'message-context-match' : undefined}>
                <MessageRow item={row.item} prevKind={afterAssistant ? 'assistant' : row.prev?.kind} expandText={matched} {...props} />
              </div>
            );
          })}
        </EngineContext.Provider>
      </div>
    </div>
    {preview.active && (
      <Suspense
        fallback={
          <aside className="file-preview-panel" aria-label="Загрузка предпросмотра">
            <div className="file-preview-state" role="status"><span className="spinner" /> Загрузка…</div>
          </aside>
        }
      >
        <FilePreviewPanel
          tabs={preview.tabs}
          active={preview.active}
          cwd={session?.cwd}
          onSelect={preview.select}
          onCloseTab={preview.closeTab}
          onClose={preview.close}
          onOpenPath={preview.open}
        />
      </Suspense>
    )}
    </div>
  );
}
