import { useCallback, useEffect, useRef, useState } from 'react';
import { MobileDevices } from './MobileDevices';
import { ComputerSettings } from './ComputerSettings';
import { desktopMode, nativeTheme } from '../lib/desktop';
import { api } from '../lib/api';
import { ENGINE_NAMES, fmtDateTime, relTime } from '../lib/format';
import { loadBootstrap, saveBusySendMode, useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { BusySendMode, Engine } from '../lib/types';
import { IconLogout, IconMenu, IconMoon, IconSun, IconChevron } from './icons';
import { LoginBrowser, loginProviderIcons } from './LoginBrowser';
import { GeminiCodeLogin } from './GeminiAccount';
import { Connectors } from './Connectors';
import { GitHubAccount } from './GitHubAccount';
import { TelegramSettings } from './TelegramSettings';
import { UpdateSettings } from './UpdateSettings';
import { ProviderInstallButton } from './ProviderInstallButton';
interface WebSession { id: string; ip: string; device: string; createdAt: number; lastSeenAt: number; current: boolean }
interface Account {
  installed: boolean;
  loggedIn: boolean;
  plan?: string;
  version?: string;
  activeVersion?: string;
  reloadPending?: boolean;
  canUpdate?: boolean;
}
const providers = ['claude', 'codex', 'gemini'] as const;
const busySendAltKey = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘Enter' : 'Ctrl+Enter';
const busySendOptions: { value: BusySendMode; title: string; hint: string }[] = [
  {
    value: 'steer',
    title: 'Сразу корректировать работу',
    hint: 'Claude и Codex получат уточнение во время работы. Gemini прервёт текущий ответ и продолжит с учётом уточнения.',
  },
  {
    value: 'queue',
    title: 'Добавлять в очередь',
    hint: 'Сообщение ждёт завершения текущего ответа и уходит следующим ходом',
  },
];

function accountStatus(provider: Engine, account: Account | null, error?: string) {
  if (!account) return error ? 'Не удалось проверить вход' : 'Проверяем подключение…';
  if (!account.installed) return provider === 'gemini' ? 'Antigravity CLI не установлен' : 'Не установлен';
  const cli = account.version
    ? account.reloadPending && account.activeVersion && account.activeVersion !== account.version
      ? `CLI v${account.activeVersion} → v${account.version}`
      : `CLI v${account.version}`
    : '';
  if (!account.loggedIn) return cli ? `Не подключён · ${cli}` : 'Не подключён';
  const plan = account.plan ? `${account.plan.charAt(0).toUpperCase()}${account.plan.slice(1)}` : '';
  return ['Подключён', plan, cli].filter(Boolean).join(' · ');
}

export function getTheme(): 'dark' | 'light' | 'system' {
  const desktop = nativeTheme();
  if (desktop) return desktop;
  try {
    return (localStorage.getItem('theme') as any) || 'system';
  } catch {
    return 'system';
  }
}

/** The browser bar / installed-app title bar takes the page background, also when the theme is forced against the system one. */
export function syncThemeColor() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (bg && meta) meta.content = bg;
}

export function applyTheme(t: 'dark' | 'light' | 'system') {
  t = nativeTheme() ?? t;
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  syncThemeColor();
  try {
    if (!nativeTheme()) localStorage.setItem('theme', t);
  } catch {
    /* ignore */
  }
}


function DevicesIcon() {
  return <svg width="30" height="30" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="2" y="4" width="22" height="16" rx="2" /><path d="M8 26h10M13 20v6" /><rect x="22" y="13" width="8" height="16" rx="1.5" /></svg>;
}
export function SettingsPage({ onMenu, onLogout, mobile = false }: { mobile?: boolean; onMenu: () => void; onLogout: () => void }) {
  const [sessions, setSessions] = useState<WebSession[]>([]);
  const [deviceRevision, setDeviceRevision] = useState(0);
  const [sessionError, setSessionError] = useState('');
  const [theme, setTheme] = useState(getTheme());
  const [accounts, setAccounts] = useState<Record<Engine, Account | null>>({ claude: null, codex: null, gemini: null });
  const [errors, setErrors] = useState<Partial<Record<Engine, string>>>({});
  const [browserReason, setBrowserReason] = useState('');
  const [login, setLogin] = useState<{ provider: Engine; manual?: boolean } | null>(null);
  const [confirmOut, setConfirmOut] = useState<Engine | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [updatingCodex, setUpdatingCodex] = useState(false);
  const codexLoggedIn = useStore((s) => s.bootstrap?.codex?.loggedIn);
  const gemini = useStore((s) => s.bootstrap?.gemini);
  const busySendMode = useStore((s) => s.busySendMode);
  const [savingSendMode, setSavingSendMode] = useState(false);
  const accountRequest = useRef<AbortController>();
  const refreshAccounts = useCallback(async () => {
    accountRequest.current?.abort();
    const request = new AbortController();
    accountRequest.current = request;
    await Promise.allSettled(providers.map(async (provider) => {
      try {
        const a = await api.get<Account>(`/api/${provider}/account`, request.signal);
        if (request.signal.aborted) return;
        setAccounts((old) => ({ ...old, [provider]: a }));
        setErrors((old) => ({ ...old, [provider]: undefined }));
      } catch (e) {
        if (!request.signal.aborted) setErrors((old) => ({ ...old, [provider]: (e as Error).message }));
      }
    }));
    if (request.signal.aborted) return;
    try {
      const a = await api.get<{ available: boolean; reason?: string }>('/api/login-browser', request.signal);
      if (!request.signal.aborted) setBrowserReason(a.available ? '' : a.reason || 'Браузер временно недоступен');
    } catch {}
  }, []);
  const loadSessions = useCallback(async () => {
    try { const r = await api.get<{ sessions: WebSession[] }>('/api/auth/sessions'); setSessions(r.sessions); setSessionError(''); }
    catch (e) { setSessionError((e as Error).message); }
  }, []);
  const onInstalled = useCallback((provider: 'codex' | 'gemini', openLogin: boolean) => {
    setAccounts((previous) => ({ ...previous, [provider]: { installed: true, loggedIn: false } }));
    if (openLogin) setLogin((current) => current ?? { provider });
    void refreshAccounts();
    void loadBootstrap().catch(() => {});
  }, [refreshAccounts]);
  useEffect(() => {
    void refreshAccounts();
    return () => accountRequest.current?.abort();
  }, [refreshAccounts, codexLoggedIn]);
  useEffect(() => { void loadSessions(); }, [loadSessions]);
  async function revoke(id: string) {
    setBusy(true);
    try { await api.post('/api/auth/revoke', { id }); toast('Вход на устройстве завершён', 'ok'); setDeviceRevision(n => n + 1); await loadSessions(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  async function revokeAll() {
    setBusy(true);
    try { await api.post('/api/auth/revoke', { all: true }); onLogout(); }
    catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  async function logout() {
    try { await api.post('/api/auth/logout'); onLogout(); } catch (e) { toast((e as Error).message, 'error'); }
  }
  async function disconnect(provider: Engine) {
    setBusy(true);
    try { await api.post(`/api/${provider}/logout`); setConfirmOut(null); await refreshAccounts(); void loadBootstrap().catch(() => {}); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  async function updateCodexCli() {
    setUpdatingCodex(true);
    try {
      const r = await api.post<{ version?: string; updated: boolean; reloadPending?: boolean }>('/api/codex/update');
      await refreshAccounts();
      void loadBootstrap().catch(() => {});
      if (r.updated) {
        toast(
          r.reloadPending
            ? `Codex CLI обновлён до v${r.version} — применится после завершения активного ответа`
            : `Codex CLI обновлён до v${r.version}`,
          'ok',
        );
      } else {
        toast(r.version ? `Установлена актуальная версия Codex CLI (v${r.version})` : 'Codex CLI актуален', 'ok');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setUpdatingCodex(false);
    }
  }
  const others = sessions.filter((s) => !s.current).length;
  return <div className={'page' + (desktopMode().settings ? ' desktop-settings-page' : '')}>
    <header className="chat-header"><div className="chat-header-main"><button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню"><IconMenu /></button><h2 className="chat-title">Настройки</h2></div></header>
    <div className="page-body narrow settings-page">
      <ComputerSettings />
      <section className="settings-section" aria-labelledby="settings-accounts">
        <h3 id="settings-accounts">Аккаунты</h3><p className="settings-description">Подключения для работы с чатами</p>
        <div className="settings-accounts card">{providers.map((provider) => {
          const name = ENGINE_NAMES[provider];
          const ProviderIcon = loginProviderIcons[provider];
          const account = accounts[provider] ?? (provider === 'gemini' && gemini ? { installed: gemini.configured, loggedIn: gemini.loggedIn, plan: gemini.plan } : null);
          const error = errors[provider];
          return <div className="settings-account" key={provider}>
            <div className="settings-account-main">
              <span className={`settings-provider-mark ${provider}`}><ProviderIcon size={34} /></span>
              <div className="settings-account-copy">
                <strong>{name}</strong>
                <div className={`settings-account-state ${account?.loggedIn ? 'connected' : ''}`}>
                  {account?.loggedIn && <span className="dot dot-ok" />}
                  {accountStatus(provider, account, error)}
                </div>
              </div>
              {account?.loggedIn && <details className="settings-account-menu"><summary aria-label={`Действия аккаунта ${name}`}>•••</summary><div><button onClick={(e) => { e.currentTarget.closest('details')!.open = false; setLogin({ provider }); }}>Сменить аккаунт</button><button onClick={(e) => { e.currentTarget.closest('details')!.open = false; setConfirmOut(provider); }}>Выйти из {name}</button></div></details>}
            </div>
            {account && !account.loggedIn && account.installed && <button className="btn btn-primary settings-account-login" disabled={busy} onClick={() => setLogin({ provider })}>{provider === 'gemini' ? 'Войти через Google' : `Войти в ${name}`}</button>}
            {provider !== 'claude' && account && !account.installed && <ProviderInstallButton provider={provider} onInstalled={onInstalled} />}
            {provider === 'claude' && account?.installed && <button className="link-btn" disabled={busy} onClick={() => setLogin({ provider, manual: true })}>Войти по коду в своём браузере</button>}
            {provider === 'codex' && account?.installed && account.canUpdate && <button className="link-btn" disabled={busy || updatingCodex} onClick={() => void updateCodexCli()}>{updatingCodex ? 'Проверяем обновление Codex CLI…' : 'Проверить обновление CLI'}</button>}
            {provider === 'gemini' && account?.installed && <GeminiCodeLogin onSuccess={refreshAccounts} />}
            {error && <div className="settings-account-error"><span>{error}</span><button className="link-btn" onClick={() => void refreshAccounts()}>Повторить</button></div>}
            {confirmOut === provider && <div className="settings-account-confirm"><span>Выйти из {name}?</span><button className="btn btn-small btn-danger" disabled={busy} onClick={() => void disconnect(provider)}>Выйти</button><button className="btn btn-small" onClick={() => setConfirmOut(null)}>Отмена</button></div>}
          </div>;
        })}<GitHubAccount /></div>
        {browserReason && <p className="footnote settings-browser-note">{browserReason}</p>}
      </section>
      <Connectors />
      <section className="settings-section" aria-labelledby="settings-busy-send">
        <h3 id="settings-busy-send">Сообщения во время работы агента</h3>
        <p className="settings-description">Как реагировать на обычную отправку, пока агент отвечает. Второй вариант всегда доступен по {busySendAltKey} или долгому нажатию на кнопку отправки.</p>
        <div className="settings-choices card" role="radiogroup" aria-labelledby="settings-busy-send">
          {busySendOptions.map((option) => {
            const selected = busySendMode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`settings-choice${selected ? ' selected' : ''}`}
                disabled={savingSendMode}
                onClick={async () => {
                  if (selected || savingSendMode) return;
                  setSavingSendMode(true);
                  try { await saveBusySendMode(option.value); }
                  finally { setSavingSendMode(false); }
                }}
              >
                <span className="settings-choice-copy">
                  <strong>{option.title}</strong>
                  <span>{option.hint}</span>
                </span>
                <span className="settings-choice-radio" aria-hidden="true">{selected ? '✓' : ''}</span>
              </button>
            );
          })}
        </div>
      </section>
      <TelegramSettings />
      <UpdateSettings />
      {!desktopMode().desktop && <section className="settings-section" aria-labelledby="settings-appearance"><h3 id="settings-appearance">Оформление</h3><div className="settings-themes" role="group" aria-label="Тема оформления">{(['system', 'light', 'dark'] as const).map((t) => <button key={t} className={`settings-theme ${theme === t ? 'selected' : ''}`} aria-pressed={theme === t} onClick={() => { setTheme(t); applyTheme(t); }}><span className={`settings-theme-preview preview-${t}`} aria-hidden="true"><span className="theme-window"><span className="theme-dots"><i /><i /><i /></span><span className="theme-sidebar"><i /><i /><i /></span><span className="theme-content"><i /><i /><i /></span></span></span><span className="settings-theme-label">{t === 'system' ? 'Системная' : t === 'light' ? <><IconSun size={14} /> Светлая</> : <><IconMoon size={14} /> Тёмная</>}</span>{theme === t && <span className="settings-theme-check" aria-hidden="true">✓</span>}</button>)}</div></section>}
      <section className="settings-section" aria-labelledby="settings-devices"><h3 id="settings-devices">Устройства</h3>
        {!mobile && <MobileDevices key={deviceRevision} refresh={loadSessions} />}
        <details className="settings-devices card"><summary><span className="settings-device-mark"><DevicesIcon /></span><span className="settings-device-heading"><strong>Активные устройства</strong><span>{sessionError ? 'Не удалось загрузить' : others ? `Это устройство и ещё ${others}` : 'Это устройство'}</span></span><IconChevron size={20} /></summary>
        {sessionError && <p className="settings-account-error">{sessionError}<button className="link-btn" onClick={() => void loadSessions()}>Повторить</button></p>}
        <ul className="web-sessions">{sessions.map((s) => <li key={s.id}><div><div className="ws-device">{s.device} {s.current && <span className="badge ok">это устройство</span>}</div><div className="muted small">{s.ip} · вход {fmtDateTime(s.createdAt)} · активность {relTime(s.lastSeenAt)}</div></div>{!s.current && <button className="btn btn-small" disabled={busy} onClick={() => void revoke(s.id)}>Завершить</button>}</li>)}</ul>
        {confirmAll ? <div className="settings-actions"><span className="small">Завершить все входы и отозвать доступ всех подключённых телефонов?</span><button className="btn btn-small btn-danger" disabled={busy} onClick={() => void revokeAll()}>Завершить все</button><button className="btn btn-small" onClick={() => setConfirmAll(false)}>Отмена</button></div> : <button className="link-btn" onClick={() => setConfirmAll(true)}>Завершить все входы…</button>}
      </details></section>
      <button className="settings-logout" onClick={() => void logout()}><IconLogout size={20} /> {mobile ? 'Выйти и отвязать устройство' : 'Выйти из AI-web'}</button>
    </div>
    {login && <LoginBrowser provider={login.provider} manual={login.manual} onClose={() => { setLogin(null); void refreshAccounts(); }} onSuccess={() => { setLogin(null); toast(`${ENGINE_NAMES[login.provider]} подключён`, 'ok'); void refreshAccounts(); void loadBootstrap().catch(() => {}); }} />}
  </div>;
}
