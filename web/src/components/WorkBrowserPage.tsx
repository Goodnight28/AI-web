import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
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
  const [addressExpanded, setAddressExpanded] = useState(false);
  const [address, setAddress] = useState('');
  const [addressError, setAddressError] = useState('');
  const [openingAddress, setOpeningAddress] = useState(false);
  const [copying, setCopying] = useState(false);
  const [clipboardFallback, setClipboardFallback] = useState('');
  const [mobileHeight, setMobileHeight] = useState<number>();
  const input = useRef<HTMLInputElement>(null);
  const addressToggle = useRef<HTMLButtonElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const pendingAddress = useRef(false);
  const sent = useRef('');
  const composing = useRef(false);
  const { connected, screen, rfb, retry, error: remoteError } = useRemoteBrowser(session ? `${BASE}/${session.id}` : undefined, false, true);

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
    // Mount the viewer and its toolbar before measuring the space left for Chromium.
    flushSync(() => { setBusy(true); setError(''); });
    try {
      const viewport = screen.current!;
      const s = await api.post<BrowserSession>(BASE, {
        width: viewport.clientWidth,
        height: viewport.clientHeight,
        devicePixelRatio: window.devicePixelRatio,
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
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) {
        setError((e as Error).message);
        return;
      }
    } finally {
      setKeyboard(false);
      setClipboardFallback('');
      clearText();
      setBusy(false);
    }
    setSession(undefined);
    setAddressExpanded(false);
    setAddress('');
    setAddressError('');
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

  function collapseAddress() {
    setAddressExpanded(false);
    addressToggle.current?.focus({ preventScroll: true });
  }

  function toggleAddress() {
    if (addressExpanded) { collapseAddress(); return; }
    // Focus in the tap handler so the mobile keyboard opens with the panel.
    flushSync(() => setAddressExpanded(true));
    addressInput.current?.focus({ preventScroll: true });
    addressInput.current?.select();
  }

  async function openAddress(form: HTMLFormElement) {
    const url = address.trim();
    if (!session || !connected || busy || !url || pendingAddress.current) return;
    pendingAddress.current = true;
    setOpeningAddress(true);
    setAddressError('');
    try {
      await api.post(`${BASE}/${session.id}/navigate`, { url });
      setAddress('');
      setAddressExpanded(false);
      clearText();
      if (form.contains(document.activeElement) || document.activeElement === document.body) {
        rfb.current?.focus({ preventScroll: true });
      }
    } catch (e) {
      setAddressError(e instanceof ApiError ? e.message : 'Не удалось открыть сайт. Попробуйте ещё раз.');
    } finally {
      pendingAddress.current = false;
      setOpeningAddress(false);
    }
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
          {(session || busy) && <button className="btn btn-small" disabled={busy || openingAddress} onClick={() => void close()}>Завершить сеанс</button>}
        </div>
      </header>
      {message && <div className="login-browser-message" role="status">
        <span>{message}</span>
        {session && <button className="btn btn-small" disabled={busy} onClick={() => void start()}><IconReset size={14} /> Подключиться</button>}
      </div>}
      {session || busy ? <>
        {addressExpanded && <form id="work-browser-address" className="work-browser-address" aria-label="Открыть сайт" onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); collapseAddress(); }
        }} onSubmit={(e) => {
          e.preventDefault();
          void openAddress(e.currentTarget);
        }}>
          <input ref={addressInput} type="text" inputMode="url" enterKeyHint="go" aria-label="Адрес сайта"
            placeholder="Введите или вставьте адрес сайта" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            disabled={!connected || busy} readOnly={openingAddress} value={address}
            aria-invalid={!!addressError} aria-describedby={addressError ? 'work-browser-address-error' : undefined}
            onChange={(e) => { setAddress(e.target.value); setAddressError(''); }} />
          <button className="btn btn-small" type="submit" title="Открыть в новой вкладке Chromium"
            disabled={!connected || busy || openingAddress || !address.trim()}>{openingAddress ? 'Открываем…' : 'Перейти'}</button>
          {addressError && <span id="work-browser-address-error" role="alert">{addressError}</span>}
        </form>}
        <div className="login-browser-viewport work-browser-viewport">
          {!connected && !message && <div className="login-browser-loading"><span className="spinner" /> Подключаемся…</div>}
          <div className="login-browser-screen" ref={screen} aria-label="Экран браузера на сервере" onPointerDownCapture={(e) => {
            clearText();
            if (!rfb.current) return;
            // Keep the native keyboard available as the user taps between fields on the remote page.
            const touchTyping = keyboard && e.pointerType === 'touch';
            rfb.current.focusOnClick = !touchTyping;
            if (touchTyping) input.current?.focus({ preventScroll: true });
          }} />
        </div>
        <div className="login-browser-tools work-browser-tools">
          <button ref={addressToggle} className={`btn btn-small${addressExpanded ? ' on' : ''}`} disabled={!connected || busy}
            aria-expanded={addressExpanded} aria-controls={addressExpanded ? 'work-browser-address' : undefined}
            onClick={toggleAddress}>Адрес</button>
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
