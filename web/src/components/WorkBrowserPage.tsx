import { useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../lib/api';
import { browserTextKeys } from '../lib/browserKeyboard';
import { copyText } from '../lib/markdown';
import { useRemoteBrowser } from '../lib/remoteBrowser';
import { toast } from '../lib/toast';
import { IconCopy, IconGlobe, IconMenu, IconReset } from './icons';

interface BrowserSession { id: string }
interface BrowserStatus { available: boolean; reason?: string; session?: BrowserSession }
const BASE = '/api/work-browser';

export function WorkBrowserPage({ onMenu }: { onMenu: () => void }) {
  const [status, setStatus] = useState<BrowserStatus>();
  const [session, setSession] = useState<BrowserSession>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [keyboard, setKeyboard] = useState(false);
  const [text, setText] = useState('');
  const [copying, setCopying] = useState(false);
  const [clipboardFallback, setClipboardFallback] = useState('');
  const [mobileHeight, setMobileHeight] = useState<number>();
  const input = useRef<HTMLInputElement>(null);
  const sent = useRef('');
  const composing = useRef(false);
  const { connected, screen, rfb, retry, error: remoteError } = useRemoteBrowser(session ? `${BASE}/${session.id}` : undefined);

  useEffect(() => {
    let active = true;
    api.get<BrowserStatus>(BASE).then(
      (s) => { if (active) { setStatus(s); setSession(s.session); } },
      (e) => { if (active) setError(e.message); },
    );
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const resize = () => setMobileHeight(window.innerWidth < 720 ? vv.height : undefined);
    resize();
    vv.addEventListener('resize', resize);
    return () => vv.removeEventListener('resize', resize);
  }, []);

  async function start() {
    setBusy(true);
    setError('');
    try {
      const narrow = window.innerWidth < 720;
      const s = await api.post<BrowserSession>(BASE, {
        width: narrow ? window.innerWidth : Math.min(window.innerWidth - 260, 1440),
        height: window.innerHeight - 120,
      });
      setSession(s);
      retry();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function close() {
    if (!session) return;
    setBusy(true);
    setError('');
    try {
      await api.post(`${BASE}/${session.id}/close`);
      setSession(undefined);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setSession(undefined);
      else setError((e as Error).message);
    } finally {
      setKeyboard(false);
      setClipboardFallback('');
      clearText();
      setBusy(false);
    }
  }

  async function copyFromBrowser() {
    if (!session || !connected || copying) return;
    setCopying(true);
    setClipboardFallback('');
    try {
      const request = api.post<{ text: string }>(`${BASE}/${session.id}/clipboard`);
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        // Safari requires the write to start during the click, before the server responds.
        const data = request.then(({ text }) => new Blob([text], { type: 'text/plain' }));
        void data.catch(() => {}); // The clipboard may reject before it consumes the data.
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': data })]);
          toast('Скопировано на устройство', 'ok');
          return;
        } catch { /* Use the fetched text below. */ }
      }
      const { text } = await request;
      if (await copyText(text)) toast('Скопировано на устройство', 'ok');
      else setClipboardFallback(text);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Не удалось получить текст из Chromium.', 'error');
    } finally {
      setCopying(false);
    }
  }

  function clearText() { sent.current = ''; setText(''); }
  function sendText(value: string) {
    setText(value);
    if (composing.current || !connected || !rfb.current) return;
    for (const key of browserTextKeys(sent.current, value)) rfb.current.sendKey(key);
    sent.current = value;
  }

  function focusKeyboard() {
    setKeyboard(true);
    // iOS only raises the keyboard when focus is synchronous with the tap.
    input.current?.focus({ preventScroll: true });
  }

  function focusAddress() {
    if (!rfb.current) return;
    rfb.current.sendKey(0xffe3, 'ControlLeft', true);
    rfb.current.sendKey(0x6c, 'KeyL');
    rfb.current.sendKey(0xffe3, 'ControlLeft', false);
    clearText();
    focusKeyboard();
  }

  const message = error || (session ? remoteError : '');
  return (
    <div className="page work-browser" style={mobileHeight ? { height: mobileHeight } : undefined}>
      <header className="chat-header">
        <div className="chat-header-main">
          <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню"><IconMenu /></button>
          <div className="chat-title-wrap">
            <h2 className="chat-title">Браузер</h2>
            <div className="chat-sub">{connected ? 'Chromium на сервере' : 'Рабочий профиль Chromium'}</div>
          </div>
          {session && <button className="btn btn-small" disabled={busy} onClick={() => void close()}>Завершить сеанс</button>}
        </div>
      </header>
      {message && <div className="login-browser-message" role="status">
        <span>{message}</span>
        {session && <button className="btn btn-small" disabled={busy} onClick={() => void start()}><IconReset size={14} /> Подключиться</button>}
      </div>}
      {session ? <>
        <div className="login-browser-viewport work-browser-viewport">
          {!connected && !message && <div className="login-browser-loading"><span className="spinner" /> Подключаемся…</div>}
          <div className="login-browser-screen" ref={screen} aria-label="Экран браузера на сервере" onPointerDownCapture={clearText} />
        </div>
        <div className="login-browser-tools work-browser-tools">
          <button className="btn btn-small" disabled={!connected} onClick={focusAddress}>Адрес</button>
          <button className={`btn btn-small${keyboard ? ' on' : ''}`} disabled={!connected} aria-expanded={keyboard} onClick={() => {
            if (keyboard) { input.current?.blur(); setKeyboard(false); } else focusKeyboard();
          }}>Клавиатура</button>
          <button className="btn btn-small" disabled={!connected || copying || busy} onClick={() => void copyFromBrowser()}
            title="Сначала скопируйте текст внутри Chromium">
            <IconCopy size={14} /> {copying ? 'Копируем…' : 'Скопировать на устройство'}
          </button>
          <div className={`work-browser-input${keyboard ? ' shown' : ''}`}>
            <input ref={input} type="text" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
              tabIndex={keyboard ? 0 : -1} aria-label="Ввод в удалённый браузер" placeholder="Введите или вставьте текст" value={text}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={(e) => { composing.current = false; sendText(e.currentTarget.value); }}
              onChange={(e) => sendText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') { e.preventDefault(); rfb.current?.sendKey(0xff0d); clearText(); }
                if (e.key === 'Backspace' && !text) { e.preventDefault(); rfb.current?.sendKey(0xff08); }
              }} />
          </div>
        </div>
        {clipboardFallback && <div className="login-browser-tools work-browser-clipboard">
          <label htmlFor="work-browser-copied-text">Выделите и скопируйте текст вручную</label>
          <button className="btn btn-small" onClick={() => setClipboardFallback('')}>Закрыть</button>
          <textarea id="work-browser-copied-text" readOnly rows={3} value={clipboardFallback} onFocus={(e) => e.currentTarget.select()} />
        </div>}
      </> : <div className="page-body narrow">
        <section className="card work-browser-start">
          <IconGlobe size={24} />
          <h3>Chromium на сервере</h3>
          <p>{status?.available === false ? status.reason : 'Открывайте AI-сайты и работайте с ними прямо здесь. Профиль сохраняет входы между запусками.'}</p>
          {status?.available && <button className="btn btn-primary" disabled={busy} onClick={() => void start()}>{busy ? 'Запускаем…' : 'Открыть браузер'}</button>}
          {!status && !error && <span className="spinner" role="status" aria-label="Проверяем доступность браузера" />}
        </section>
      </div>}
    </div>
  );
}
