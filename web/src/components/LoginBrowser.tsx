import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib/api';
import { browserTextKeys } from '../lib/browserKeyboard';
import { useRemoteBrowser } from '../lib/remoteBrowser';
import { IconClaude, IconOpenAI, IconX, IconReset } from './icons';

export type LoginProvider = 'claude' | 'codex';
interface LoginStatus {
  id: string;
  provider: LoginProvider;
  state: 'starting' | 'pending' | 'success' | 'failed' | 'canceled';
  error?: string;
  requestId?: string;
}
export function LoginBrowser({ provider, onClose, onSuccess }: { provider: LoginProvider; onClose: () => void; onSuccess: () => void }) {
  const [session, setSession] = useState<LoginStatus | null>(null);
  const [error, setError] = useState('');
  const [keyboard, setKeyboard] = useState(false);
  const [text, setText] = useState('');
  const [code, setCode] = useState('');
  const [showCode, setShowCode] = useState(false);
  const [viewport, setViewport] = useState<{ height: number; top: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    const update = () => setViewport(window.innerWidth < 720 && vv ? { height: vv.height, top: vv.offsetTop } : null);
    update(); vv?.addEventListener('resize', update); vv?.addEventListener('scroll', update);
    return () => { vv?.removeEventListener('resize', update); vv?.removeEventListener('scroll', update); };
  }, []);
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const remote = useRemoteBrowser(session?.state === 'pending' ? `/api/login-browser/${session.id}` : undefined);
  const { connected, screen, rfb } = remote;
  const id = useRef<string>();
  const lastText = useRef('');
  const composing = useRef(false);
  const callbacks = useRef({ onClose, onSuccess });
  callbacks.current = { onClose, onSuccess };
  const name = provider === 'claude' ? 'Claude' : 'Codex';

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const cancel = () => {
      if (id.current) void fetch(`/api/login-browser/${id.current}/cancel`, { method: 'POST', headers: { 'x-cw': '1' }, credentials: 'same-origin', keepalive: true }).catch(() => {});
    };
    let failures = 0;
    const poll = async (loginId: string) => {
      if (!alive) return;
      try {
        const s = await api.get<LoginStatus>(`/api/login-browser/${loginId}`);
        if (!alive) return;
        failures = 0; setSession(s);
        if (s.state === 'success') { id.current = undefined; callbacks.current.onSuccess(); return; }
        if (s.state === 'failed' || s.state === 'canceled') { setError(s.error || 'Вход отменён'); return; }
      } catch (e) {
        if (!alive) return;
        if ((e as { status?: number }).status === 404 || ++failures >= 5) {
          setSession((old) => old ? { ...old, state: 'failed' } : old);
          setError('Не удалось проверить вход. Закройте окно и попробуйте ещё раз.'); return;
        }
      }
      if (alive) timer = setTimeout(() => void poll(loginId), 1000);
    };
    const requestId = crypto.randomUUID();
    const adopt = (s: LoginStatus) => {
      if (!alive) { void api.post(`/api/login-browser/${s.id}/cancel`).catch(() => {}); return; }
      id.current = s.id; setSession(s);
      if (s.state === 'success') { id.current = undefined; callbacks.current.onSuccess(); return; }
      if (s.state === 'failed' || s.state === 'canceled') setError(s.error || 'Вход не завершён');
      else void poll(s.id);
    };
    const start = async () => {
      let posted = false;
      try {
        // A previous POST may have succeeded even when its response was lost.
        const existing = await api.get<{ session?: LoginStatus }>('/api/login-browser').catch(() => ({} as { session?: LoginStatus }));
        if (!alive) return;
        if (existing.session?.provider === provider) { adopt(existing.session); return; }
        const mobile = window.innerWidth < 720;
        posted = true;
        const s = await api.post<LoginStatus>('/api/login-browser', { provider, requestId, width: mobile ? Math.max(360, window.innerWidth - 16) : 1000, height: mobile ? Math.max(480, window.innerHeight - 200) : 740 });
        adopt(s);
      } catch (e) {
        if (posted) {
          const recovered = await api.get<{ session?: LoginStatus }>('/api/login-browser').catch(() => ({} as { session?: LoginStatus }));
          if (recovered.session?.requestId === requestId) { adopt(recovered.session); return; }
        }
        if (alive) setError((e as Error).message);
      }
    };
    void start();
    window.addEventListener('pagehide', cancel);
    return () => { alive = false; clearTimeout(timer); window.removeEventListener('pagehide', cancel); cancel(); };
  }, [provider]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); callbacks.current.onClose(); }
      if (e.key === 'Tab') {
        const nodes = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, summary, [tabindex="0"]') ?? [])];
        if (!nodes.length) return;
        const first = nodes[0], last = nodes[nodes.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = overflow; previous?.focus(); };
  }, []);
  function sendText(value: string) {
    setText(value);
    if (composing.current || !rfb.current) return;
    for (const key of browserTextKeys(lastText.current, value)) rfb.current.sendKey(key);
    lastText.current = value;
  }
  function remoteKey(key: number) {
    rfb.current?.sendKey(key); lastText.current = ''; setText('');
    if (keyboard) input.current?.focus();
  }
  const pending = session?.state === 'pending';
  const displayError = error || (pending ? remote.error : '');
  return createPortal(
    <div className="login-browser-backdrop" style={viewport ? { height: viewport.height, top: viewport.top, bottom: 'auto' } : undefined}>
      <div className="login-browser-dialog" role="dialog" aria-modal="true" aria-labelledby="browser-login-title" tabIndex={-1} ref={dialog}>
        <header className="login-browser-head">
          <span className={`settings-provider-mark ${provider}`}>{provider === 'claude' ? <IconClaude size={25} /> : <IconOpenAI size={25} />}</span>
          <div><h2 id="browser-login-title">Войти в {name}</h2><p>{connected ? 'Войдите в аккаунт на странице ниже' : 'Подключение к браузеру…'}</p></div>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть вход"><IconX size={20} /></button>
        </header>
        {displayError && <div className="login-browser-message" role="status"><span>{displayError}</span>{pending && <button className="btn btn-small" onClick={() => { setError(''); remote.retry(); }}><IconReset size={15} /> Подключиться</button>}</div>}
        <div className="login-browser-viewport">
          {!connected && !displayError && <div className="login-browser-loading"><span className="spinner" /> Открываем страницу входа…</div>}
          <div className="login-browser-screen" ref={screen} aria-label={`Браузер для входа в ${name}`} />
        </div>
        <div className="login-browser-tools">
          <button className={`btn btn-small ${keyboard ? 'on' : ''}`} disabled={!connected} onClick={() => { setKeyboard(!keyboard); if (!keyboard) requestAnimationFrame(() => input.current?.focus()); }}>Клавиатура / вставка</button>
          <button className="btn btn-small" disabled={!connected} onClick={() => remoteKey(0xff09)}>Tab</button>
          <button className="btn btn-small" disabled={!connected} onClick={() => remoteKey(0xff08)} aria-label="Удалить символ">⌫</button>
          <button className="btn btn-small" disabled={!connected} onClick={() => remoteKey(0xff0d)}>↵</button>
          <button className="link-btn login-browser-cancel" onClick={onClose}>Отмена</button>
        </div>
        {keyboard && <div className="login-browser-keyboard"><label htmlFor="browser-keyboard">Сначала выберите поле на странице выше</label><input id="browser-keyboard" ref={input} type="password" maxLength={4096} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={text} placeholder="Введите или вставьте текст" onCompositionStart={() => { composing.current = true; }} onCompositionEnd={(e) => { composing.current = false; sendText(e.currentTarget.value); }} onChange={(e) => sendText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); remoteKey(0xff0d); } else if (e.key === 'Backspace' && !text) { e.preventDefault(); remoteKey(0xff08); } }} /></div>}
        {provider === 'claude' && pending && <div className="login-browser-code">
          <a className="link-btn" href={`/api/login-browser/${session.id}/authorization-url`} target="_blank" rel="noopener noreferrer" onClick={() => { setKeyboard(false); setShowCode(true); }}>Открыть Claude в новой вкладке</a>
          {!keyboard && <button className="link-btn" onClick={() => setShowCode(!showCode)}>Claude показал код подтверждения?</button>}
          {showCode && !keyboard && <form onSubmit={(e) => {
            e.preventDefault();
            void api.post(`/api/login-browser/${session.id}/code`, { code }).then(() => { setCode(''); setShowCode(false); }).catch((e) => setError(e.message));
          }}>
            <input autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Вставьте код из Claude" aria-label="Код из Claude" />
            <button className="btn" disabled={!code.trim()}>Подтвердить</button>
          </form>}
        </div>}
        {!pending && error && <div className="login-browser-failed"><button className="btn" onClick={onClose}>Закрыть</button></div>}
      </div>
    </div>, document.body,
  );
}
