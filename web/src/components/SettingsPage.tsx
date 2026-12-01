import { useCallback, useEffect, useState } from 'react';
import { ComputerSettings } from './ComputerSettings';
import { desktopMode, nativeTheme } from '../lib/desktop';
import { api } from '../lib/api';
import { fmtDateTime, relTime } from '../lib/format';
import { loadBootstrap, useStore } from '../lib/store';
import { toast } from '../lib/toast';
import { IconClaude, IconOpenAI, IconLogout, IconMenu, IconMoon, IconSun, IconChevron } from './icons';
import { LoginBrowser, type LoginProvider } from './LoginBrowser';
import { GeminiAccount } from './GeminiAccount';
import { GitHubAccount } from './GitHubAccount';
import { TelegramSettings } from './TelegramSettings';
import { ProviderInstallButton } from './ProviderInstallButton';
interface WebSession { id: string; ip: string; device: string; createdAt: number; lastSeenAt: number; current: boolean }
interface Account { installed: boolean; loggedIn: boolean; plan?: string }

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
export function SettingsPage({ onMenu, onLogout }: { onMenu: () => void; onLogout: () => void }) {
  const [sessions, setSessions] = useState<WebSession[]>([]);
  const [sessionError, setSessionError] = useState('');
  const [theme, setTheme] = useState(getTheme());
  const [accounts, setAccounts] = useState<Record<LoginProvider, Account | null>>({ claude: null, codex: null });
  const [errors, setErrors] = useState<Partial<Record<LoginProvider, string>>>({});
  const [browserReason, setBrowserReason] = useState('');
  const [loginProvider, setLoginProvider] = useState<LoginProvider | null>(null);
  const [confirmOut, setConfirmOut] = useState<LoginProvider | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const codexLoggedIn = useStore((s) => s.bootstrap?.codex?.loggedIn);
  const refreshAccounts = useCallback(async () => {
    await Promise.allSettled((['claude', 'codex'] as const).map(async (provider) => {
      try {
        const a = await api.get<Account>(`/api/${provider}/account`);
        setAccounts((old) => ({ ...old, [provider]: a }));
        setErrors((old) => ({ ...old, [provider]: undefined }));
      } catch (e) { setErrors((old) => ({ ...old, [provider]: (e as Error).message })); }
    }));
    try { const a = await api.get<{ available: boolean; reason?: string }>('/api/login-browser'); setBrowserReason(a.available ? '' : a.reason || 'Браузер временно недоступен'); } catch {}
  }, []);
  const loadSessions = useCallback(async () => {
    try { const r = await api.get<{ sessions: WebSession[] }>('/api/auth/sessions'); setSessions(r.sessions); setSessionError(''); }
    catch (e) { setSessionError((e as Error).message); }
  }, []);
  const codexInstalled = useCallback((openLogin: boolean) => {
    setAccounts((previous) => ({ ...previous, codex: { installed: true, loggedIn: false } }));
    if (openLogin) setLoginProvider('codex');
    void refreshAccounts();
    void loadBootstrap().catch(() => {});
  }, [refreshAccounts]);
  useEffect(() => { void refreshAccounts(); }, [refreshAccounts, codexLoggedIn]);
  useEffect(() => { void loadSessions(); }, [loadSessions]);
  async function revoke(id: string) {
    setBusy(true);
    try { await api.post('/api/auth/revoke', { id }); toast('Вход на устройстве завершён', 'ok'); await loadSessions(); }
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
  async function disconnect(provider: LoginProvider) {
    setBusy(true);
    try { await api.post(`/api/${provider}/logout`); setConfirmOut(null); await refreshAccounts(); void loadBootstrap().catch(() => {}); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  const others = sessions.filter((s) => !s.current).length;
  return <div className={'page' + (desktopMode().settings ? ' desktop-settings-page' : '')}>
    <header className="chat-header"><div className="chat-header-main"><button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню"><IconMenu /></button><h2 className="chat-title">Настройки</h2></div></header>
    <div className="page-body narrow settings-page">
      <ComputerSettings />
      <section className="settings-section" aria-labelledby="settings-accounts">
        <h3 id="settings-accounts">Аккаунты</h3><p className="settings-description">Подключения для работы с чатами</p>
        <div className="settings-accounts card">{(['claude', 'codex'] as const).map((provider) => {
          const name = provider === 'claude' ? 'Claude' : 'Codex', account = accounts[provider], error = errors[provider];
          return <div className="settings-account" key={provider}>
            <div className="settings-account-main"><span className={`settings-provider-mark ${provider}`}>{provider === 'claude' ? <IconClaude size={34} /> : <IconOpenAI size={34} />}</span><div className="settings-account-copy"><strong>{name}</strong><div className={`settings-account-state ${account?.loggedIn ? 'connected' : ''}`}>{account?.loggedIn && <span className="dot dot-ok" />}{account === null ? error ? 'Не удалось проверить вход' : 'Проверяем подключение…' : !account.installed ? 'Не установлен' : account.loggedIn ? `Подключён${account.plan ? ` · ${account.plan.charAt(0).toUpperCase()}${account.plan.slice(1)}` : ''}` : 'Не подключён'}</div></div>
              {account?.loggedIn && <details className="settings-account-menu"><summary aria-label={`Действия аккаунта ${name}`}>•••</summary><div><button onClick={(e) => { e.currentTarget.closest('details')!.open = false; setLoginProvider(provider); }}>Сменить аккаунт</button><button onClick={(e) => { e.currentTarget.closest('details')!.open = false; setConfirmOut(provider); }}>Выйти из {name}</button></div></details>}
            </div>
            {account && !account.loggedIn && account.installed && <button className="btn btn-primary settings-account-login" disabled={busy} onClick={() => setLoginProvider(provider)}>Войти в {name}</button>}
            {provider === 'codex' && account && !account.installed && <ProviderInstallButton provider="Codex" onInstalled={codexInstalled} />}
            {error && <div className="settings-account-error"><span>{error}</span><button className="link-btn" onClick={() => void refreshAccounts()}>Повторить</button></div>}
            {confirmOut === provider && <div className="settings-account-confirm"><span>Выйти из {name}?</span><button className="btn btn-small btn-danger" disabled={busy} onClick={() => void disconnect(provider)}>Выйти</button><button className="btn btn-small" onClick={() => setConfirmOut(null)}>Отмена</button></div>}
          </div>;
        })}<GeminiAccount /><GitHubAccount /></div>
        {browserReason && <p className="footnote settings-browser-note">{browserReason}</p>}
      </section>
      <TelegramSettings />
      {!desktopMode().desktop && <section className="settings-section" aria-labelledby="settings-appearance"><h3 id="settings-appearance">Оформление</h3><div className="settings-themes" role="group" aria-label="Тема оформления">{(['system', 'light', 'dark'] as const).map((t) => <button key={t} className={`settings-theme ${theme === t ? 'selected' : ''}`} aria-pressed={theme === t} onClick={() => { setTheme(t); applyTheme(t); }}><span className={`settings-theme-preview preview-${t}`} aria-hidden="true"><span className="theme-window"><span className="theme-dots"><i /><i /><i /></span><span className="theme-sidebar"><i /><i /><i /></span><span className="theme-content"><i /><i /><i /></span></span></span><span className="settings-theme-label">{t === 'system' ? 'Системная' : t === 'light' ? <><IconSun size={14} /> Светлая</> : <><IconMoon size={14} /> Тёмная</>}</span>{theme === t && <span className="settings-theme-check" aria-hidden="true">✓</span>}</button>)}</div></section>}
      <section className="settings-section" aria-labelledby="settings-devices"><h3 id="settings-devices">Устройства</h3><details className="settings-devices card"><summary><span className="settings-device-mark"><DevicesIcon /></span><span className="settings-device-heading"><strong>Активные устройства</strong><span>{sessionError ? 'Не удалось загрузить' : others ? `Это устройство и ещё ${others}` : 'Это устройство'}</span></span><IconChevron size={20} /></summary>
        {sessionError && <p className="settings-account-error">{sessionError}<button className="link-btn" onClick={() => void loadSessions()}>Повторить</button></p>}
        <ul className="web-sessions">{sessions.map((s) => <li key={s.id}><div><div className="ws-device">{s.device} {s.current && <span className="badge ok">это устройство</span>}</div><div className="muted small">{s.ip} · вход {fmtDateTime(s.createdAt)} · активность {relTime(s.lastSeenAt)}</div></div>{!s.current && <button className="btn btn-small" disabled={busy} onClick={() => void revoke(s.id)}>Завершить</button>}</li>)}</ul>
        {confirmAll ? <div className="settings-actions"><span className="small">Завершить все входы, включая этот?</span><button className="btn btn-small btn-danger" disabled={busy} onClick={() => void revokeAll()}>Завершить все</button><button className="btn btn-small" onClick={() => setConfirmAll(false)}>Отмена</button></div> : <button className="link-btn" onClick={() => setConfirmAll(true)}>Завершить все входы…</button>}
      </details></section>
      <button className="settings-logout" onClick={() => void logout()}><IconLogout size={20} /> Выйти из Claude Web</button>
    </div>
    {loginProvider && <LoginBrowser provider={loginProvider} onClose={() => { setLoginProvider(null); void refreshAccounts(); }} onSuccess={() => { const name = loginProvider === 'claude' ? 'Claude' : 'Codex'; setLoginProvider(null); toast(`${name} подключён`, 'ok'); void refreshAccounts(); void loadBootstrap().catch(() => {}); }} />}
  </div>;
}
