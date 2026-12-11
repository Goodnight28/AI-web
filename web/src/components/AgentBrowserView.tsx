import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useAgentBrowserControl } from '../lib/agentBrowserControl';
import { browserTextKeys } from '../lib/browserKeyboard';
import { copyWithToast } from '../lib/markdown';
import { useRemoteBrowser } from '../lib/remoteBrowser';
import { ChatPageHeader } from './ChatHeader';
import { IconBot, IconCopy, IconReset } from './icons';

export function AgentBrowserView({ id, onMenu }: { id: string; onMenu: () => void }) {
  const endpoint = `/api/sessions/${id}/browser`;
  const { status, phase, error, take, release, base } = useAgentBrowserControl(endpoint);
  const own = phase === 'controlling';
  const remote = useRemoteBrowser(status?.active ? (own ? base : endpoint) : undefined, !own, false, own ? release : undefined);
  const [keyboard, setKeyboard] = useState(false);
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const sent = useRef('');
  const composing = useRef(false);

  useEffect(() => {
    if (!own) {
      setKeyboard(false);
      setText('');
      sent.current = '';
      composing.current = false;
    } else if (remote.connected) remote.rfb.current?.focus({ preventScroll: true });
    else {
      const timer = window.setTimeout(() => void release('Истекло время подключения к экрану.'), 20000);
      return () => window.clearTimeout(timer);
    }
  }, [own, remote.connected, remote.rfb, release]);

  function sendText(value: string) {
    setText(value);
    if (composing.current || !own || !remote.connected || !remote.rfb.current) return;
    for (const key of browserTextKeys(sent.current, value)) remote.rfb.current.sendKey(key);
    sent.current = value;
  }
  function clearText() { sent.current = ''; setText(''); }
  function key(keysym: number) {
    if (!own || !remote.connected) return;
    remote.rfb.current?.sendKey(keysym);
    clearText();
  }

  return (
    <div className="page">
      <ChatPageHeader id={id} onMenu={onMenu} tab="browser" label="Браузер агента" />
      {status?.active ? (
        <>
          <div className="message-context-bar agent-browser-control">
            <span role="status">{phase === 'taking' ? 'Запрашиваем управление…'
              : phase === 'releasing' ? 'Возвращаем управление агенту…'
              : own ? (remote.connected ? 'Вы управляете браузером' : 'Подключаем ручное управление…')
              : status.control === 'human' ? 'Управление в другой вкладке · только просмотр'
              : remote.connected ? 'Экран агента · только просмотр' : 'Подключаем экран агента…'}</span>
            {own || phase === 'releaseFailed' ? <button className="btn btn-small" onClick={() => void release()}>
              {phase === 'releaseFailed' ? 'Повторить возврат' : 'Вернуть управление агенту'}
            </button> : status.control && <button className="btn btn-small" disabled={phase !== 'watching' || status.control !== 'agent'}
              onClick={() => void take()}>Взять управление</button>}
            {!own && remote.error && <button className="btn btn-small" onClick={remote.retry}><IconReset size={14} /> Подключиться</button>}
          </div>
          {(error || remote.error) && <div className="login-browser-message" role="status">{error || remote.error}</div>}
          <div className="login-browser-viewport work-browser-viewport">
            <div className="login-browser-screen" ref={remote.screen} aria-label="Экран браузера агента" onPointerDownCapture={e => {
              if (!own || !remote.rfb.current) return;
              clearText();
              const keepKeyboard = keyboard && e.pointerType === 'touch';
              remote.rfb.current.focusOnClick = !keepKeyboard;
              if (keepKeyboard) input.current?.focus({ preventScroll: true });
            }} />
          </div>
          {own && <div className="login-browser-tools work-browser-tools agent-browser-input">
            <button type="button" className="btn btn-small" disabled={!remote.connected}
              aria-expanded={keyboard} onClick={() => {
                if (keyboard) { clearText(); setKeyboard(false); remote.rfb.current?.focus(); }
                else { flushSync(() => setKeyboard(true)); input.current?.focus({ preventScroll: true }); }
              }}>Клавиатура</button>
            {keyboard && <>
              <input ref={input} type="password" aria-label="Ввод в браузер агента" placeholder="Введите или вставьте текст"
                autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={text}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={e => { composing.current = false; sendText(e.currentTarget.value); }}
                onChange={e => sendText(e.target.value)} onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter' || (e.key === 'Backspace' && !text)) {
                    e.preventDefault(); key(e.key === 'Enter' ? 0xff0d : 0xff08);
                  }
                }} />
              <button className="btn btn-small" disabled={!remote.connected} onClick={() => key(0xff09)}>Tab</button>
              <button className="btn btn-small" disabled={!remote.connected} onClick={() => key(0xff0d)}>Enter</button>
            </>}
          </div>}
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
