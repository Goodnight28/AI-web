import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib/api';
import { browserTextKeys } from '../lib/browserKeyboard';
import { ENGINE_NAMES } from '../lib/format';
import type { Engine } from '../lib/types';
import { useRemoteBrowser } from '../lib/remoteBrowser';
import { IconFile, IconClaude, IconOpenAI, IconSparkle, IconX, IconReset } from './icons';

export const loginProviderIcons = { claude: IconClaude, codex: IconOpenAI, gemini: IconSparkle } satisfies Record<Engine, typeof IconClaude>;
export type GoogleLogin = 'google-setup' | 'google-read' | 'google-write' | 'google-sheets-read' | 'google-sheets-write' | 'google-sheets-setup';
type Provider = Engine | GoogleLogin | 'connector';
interface LoginStatus {
  id: string;
  provider: Provider;
  connectorId?: string;
  state: 'starting' | 'pending' | 'success' | 'failed' | 'canceled';
  error?: string;
  requestId?: string;
  manual?: boolean;
  codeSubmitted?: boolean;
  googleClientIdReady?: boolean;
}
function GoogleSetup({ session }: { session: LoginStatus | null }) {
  const [manual, setManual] = useState<boolean>();
  const [copiedId, setCopiedId] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hasId = copiedId || session?.googleClientIdReady;
  const clipboard = manual ?? !!hasId;
  async function transfer(field: 'download' | 'id' | 'secret') {
    if (busy || session?.state !== 'pending') return;
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/login-browser/${session.id}/google-client`, { field });
      if (field === 'id') { setCopiedId(true); setBusy(false); }
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }
  return <div className="login-browser-code google-setup">
    <p>{clipboard
      ? hasId ? 'Client ID сохранён. Скопируйте Client Secret в браузере выше.' : 'Скопируйте Client ID в браузере выше. Оба значения останутся на VPS.'
      : 'В Google Cloud создайте клиент типа Desktop app с отметкой для AI agent. Скачайте JSON в папку загрузок браузера выше.'}</p>
    <button className="btn btn-primary" disabled={busy || session?.state !== 'pending'}
      onClick={() => void transfer(!clipboard ? 'download' : hasId ? 'secret' : 'id')}>
      {busy ? 'Сохраняем…' : !clipboard ? 'Импортировать JSON с VPS' : hasId ? 'Взять Client Secret из буфера VPS' : 'Взять Client ID из буфера VPS'}
    </button>
    <button className="link-btn" disabled={busy} onClick={() => { setError(''); setManual(!clipboard); }}>
      {clipboard ? 'Использовать JSON' : 'Взять данные из буфера VPS'}
    </button>
    {error && <span role="alert">{error}</span>}
  </div>;
}

function ClaudeLoginForm({ session }: { session: LoginStatus | null }) {
  const [sending, setSending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const checking = submitted || session?.codeSubmitted;

  async function submit() {
    if (sending || checking || session?.state !== 'pending') return;
    setSending(true);
    setError('');
    try {
      if (session.manual) {
        await api.post(`/api/login-browser/${session.id}/code`, { code: code.trim() });
        setCode('');
      } else await api.post(`/api/login-browser/${session.id}/clipboard-code`, {});
      setSubmitted(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  return <div className="login-browser-code">
    {checking ? <p role="status">Проверяем подключение к Claude…</p> : session?.manual ? <>
      {session.state === 'pending' ? <>
        <a href={`/api/login-browser/${session.id}/authorization-url`} target="_blank" rel="noopener noreferrer">Открыть Claude в новой вкладке</a>
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} aria-label="Код из Claude" placeholder="Вставьте код из Claude" value={code} onChange={(event) => setCode(event.target.value)} />
          <button className="btn btn-primary" disabled={sending || !code.trim()}>Подтвердить</button>
        </form>
      </> : <p role="status">Готовим ссылку для входа…</p>}
      {error && <span role="alert">{error}</span>}
    </> : <>
      <p>Когда Claude покажет код, нажмите «Copy» в браузере выше. Затем подключите аккаунт здесь.</p>
      <button className="btn btn-primary" disabled={session?.state !== 'pending' || sending} onClick={() => void submit()}>
        {sending ? 'Передаём код на VPS…' : 'Подключить Claude'}
      </button>
      {error && <span role="alert">{error}</span>}
    </>}
  </div>;
}

type LoginProps = { manual?: boolean; onClose: () => void; onSuccess: () => void } & (
  | { provider: Engine | GoogleLogin; connectorId?: never; connectorName?: never }
  | { provider: 'connector'; connectorId: string; connectorName: string }
);
export function LoginBrowser({ provider, manual = false, connectorId, connectorName, onClose, onSuccess }: LoginProps) {
  const [session, setSession] = useState<LoginStatus | null>(null);
  const [error, setError] = useState('');
  const [keyboard, setKeyboard] = useState(false);
  const [text, setText] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [viewport, setViewport] = useState<{ height: number; top: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    const update = () => setViewport(window.innerWidth < 720 && vv ? { height: vv.height, top: vv.offsetTop } : null);
    update(); vv?.addEventListener('resize', update); vv?.addEventListener('scroll', update);
    return () => { vv?.removeEventListener('resize', update); vv?.removeEventListener('scroll', update); };
  }, []);
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const manualMode = provider === 'claude' && (session ? !!session.manual : manual);
  const remote = useRemoteBrowser(!manualMode && session?.state === 'pending' ? `/api/login-browser/${session.id}` : undefined);
  const { connected, screen, rfb } = remote;
  const id = useRef<string>();
  const lastText = useRef('');
  const composing = useRef(false);
  const callbacks = useRef({ onClose, onSuccess });
  callbacks.current = { onClose, onSuccess };
  const google = provider === 'google-setup' || provider === 'google-read' || provider === 'google-write' || provider === 'google-sheets-read' || provider === 'google-sheets-write' || provider === 'google-sheets-setup';
  const name = provider === 'connector' ? connectorName : google ? 'Google' : ENGINE_NAMES[provider];
  const ProviderIcon = google || provider === 'connector' ? IconFile : loginProviderIcons[provider];
  const hint = provider === 'google-setup' ? 'Шаг 1 из 2 · Настройте клиент в браузере на VPS'
    : provider === 'google-sheets-setup' ? 'Выберите существующий проект, включите сервисы Таблиц и закройте это окно'
    : google ? 'Выберите аккаунт и подтвердите запрошенные права в браузере на VPS'
    : 'Войдите в аккаунт в браузере на VPS';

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
        if (existing.session?.provider === provider && existing.session.connectorId === connectorId) { adopt(existing.session); return; }
        // Match the actual embedded viewport, including the space reserved for the code button.
        const bounds = screen.current?.getBoundingClientRect();
        posted = true;
        const s = await api.post<LoginStatus>('/api/login-browser', {
          provider, ...(manual && provider === 'claude' ? { manual: true } : {}), connectorId, requestId, width: bounds?.width || 1000, height: bounds?.height || 740,
          devicePixelRatio: window.devicePixelRatio || 1,
        });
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
    return () => { alive = false; clearTimeout(timer); window.removeEventListener('pagehide', cancel); cancel(); id.current = undefined; };
  }, [provider, manual, connectorId, attempt]);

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
  const [closing, setClosing] = useState(false);
  async function finishSetup() {
    setClosing(true);
    try {
      if (id.current) await api.post(`/api/login-browser/${id.current}/cancel`);
      id.current = undefined;
      onClose();
    } catch { setClosing(false); setError('Не удалось закрыть окно. Повторите попытку.'); }
  }
  const pending = session?.state === 'pending';
  const displayError = error || (pending ? remote.error : '');
  return createPortal(
    <div className="login-browser-backdrop" style={viewport ? { height: viewport.height, top: viewport.top, bottom: 'auto' } : undefined}>
      <div className={`login-browser-dialog${manualMode ? ' manual' : ''}`} role="dialog" aria-modal="true" aria-labelledby="browser-login-title" tabIndex={-1} ref={dialog}>
        <header className="login-browser-head">
          <span className={`settings-provider-mark ${provider}`}><ProviderIcon size={25} /></span>
          <div><h2 id="browser-login-title">{provider === 'google-sheets-setup' ? 'Включить Google Sheets' : provider === 'google-setup' ? 'Настроить Google Cloud' : `Войти в ${name}`}</h2>{!error && <p>{manualMode ? 'Войдите в своём браузере и вставьте полученный код.' : connected ? hint : 'Подключение к браузеру на VPS…'}</p>}</div>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть вход"><IconX size={20} /></button>
        </header>
        {displayError && <div className="login-browser-message" role="status"><span>{displayError}</span>{pending && <button className="btn btn-small" onClick={() => { setError(''); remote.retry(); }}><IconReset size={15} /> Подключиться</button>}</div>}
        {!manualMode && <>
        <div className="login-browser-viewport">
          {!connected && !displayError && <div className="login-browser-loading"><span className="spinner" /> Открываем страницу входа…</div>}
          <div className="login-browser-screen" ref={screen} aria-label={`Браузер для входа в ${name}`} />
        </div>
        <div className="login-browser-tools">
          <button className={`btn btn-small ${keyboard ? 'on' : ''}`} disabled={!connected} onClick={() => { setKeyboard(!keyboard); if (!keyboard) requestAnimationFrame(() => input.current?.focus()); }}>Клавиатура / вставка</button>
          <span className="muted small">Вставить с устройства — ⌘V или Ctrl+V. Из буфера VPS — через меню правой кнопки.</span>
          <button className="btn btn-small" disabled={!connected} onClick={() => remoteKey(0xff09)}>Tab</button>
          <button className="btn btn-small" disabled={!connected} onClick={() => remoteKey(0xff08)} aria-label="Удалить символ">⌫</button>
          <button className="btn btn-small" disabled={!connected} onClick={() => remoteKey(0xff0d)}>↵</button>
          <button className="link-btn login-browser-cancel" disabled={closing} onClick={provider === 'google-sheets-setup' ? finishSetup : onClose}>{provider === 'google-sheets-setup' ? 'Готово' : 'Отмена'}</button>
        </div>
        {keyboard && <div className="login-browser-keyboard"><label htmlFor="browser-keyboard">Сначала выберите поле на странице выше</label><input id="browser-keyboard" ref={input} type="password" maxLength={4096} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={text} placeholder="Введите или вставьте текст" onCompositionStart={() => { composing.current = true; }} onCompositionEnd={(e) => { composing.current = false; sendText(e.currentTarget.value); }} onChange={(e) => sendText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); remoteKey(0xff0d); } else if (e.key === 'Backspace' && !text) { e.preventDefault(); remoteKey(0xff08); } }} /></div>}
        </>}
        {provider === 'google-setup' && !error && <GoogleSetup key={session?.id} session={session} />}
        {provider === 'claude' && !error && (manualMode && !session ? <p role="status" className="login-browser-code">Готовим ссылку для входа…</p> : <ClaudeLoginForm key={session?.id} session={session} />)}
        {!pending && error && <div className="login-browser-failed"><button className="btn" onClick={() => {
          setSession(null);
          setError('');
          setAttempt(n => n + 1);
        }}>Начать заново</button></div>}
      </div>
    </div>, document.body,
  );
}
