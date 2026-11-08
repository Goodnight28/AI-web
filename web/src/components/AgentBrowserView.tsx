import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { copyWithToast } from '../lib/markdown';
import { useRemoteBrowser } from '../lib/remoteBrowser';
import { ChatPageHeader } from './ChatHeader';
import { IconBot, IconCopy, IconReset } from './icons';

interface BrowserStatus { available: boolean; reason?: string; active: boolean }

export function AgentBrowserView({ id, onMenu }: { id: string; onMenu: () => void }) {
  const endpoint = `/api/sessions/${id}/browser`;
  const [status, setStatus] = useState<BrowserStatus>();
  const [error, setError] = useState('');
  const remote = useRemoteBrowser(status?.active ? endpoint : undefined, true);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const next = await api.get<BrowserStatus>(endpoint, controller.signal);
        if (!controller.signal.aborted) { setStatus(next); setError(''); }
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 2500);
      }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [endpoint]);

  return (
    <div className="page">
      <ChatPageHeader id={id} onMenu={onMenu} tab="browser" label="Браузер агента" />
      {status?.active ? (
        <>
          <div className="message-context-bar" role="status">
            <span>{remote.connected ? 'Прямой эфир · экран агента' : 'Подключаем экран агента…'}</span>
            {remote.error && <button className="btn btn-small" onClick={remote.retry}><IconReset size={14} /> Подключиться</button>}
          </div>
          {remote.error && <div className="login-browser-message" role="status">{remote.error}</div>}
          <div className="login-browser-viewport work-browser-viewport">
            <div className="login-browser-screen" ref={remote.screen} aria-label="Экран браузера агента" />
          </div>
        </>
      ) : (
        <div className="page-body narrow">
          <section className="card work-browser-start">
            <IconBot size={24} />
            <h3>Браузер агента</h3>
            {status?.available ? <>
              <p>Попросите агента открыть браузер этого чата. Когда Chromium запустится, здесь появится его экран.</p>
              <button className="btn btn-small" onClick={() => void copyWithToast(
                `Открой наблюдаемый браузер этого чата командой claude-web browser open ${id} и используй его для задачи.`,
                'Подсказка для агента скопирована',
              )}><IconCopy size={14} /> Скопировать подсказку</button>
            </> : <p role="status">{error || status?.reason || 'Проверяем доступность браузера…'}</p>}
          </section>
        </div>
      )}
    </div>
  );
}
