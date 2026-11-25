import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { loadBootstrap, useStore } from '../lib/store';
import { toast } from '../lib/toast';
import { IconSparkle } from './icons';
import { ProviderInstallButton } from './ProviderInstallButton';

interface Login { id: string; state: 'starting' | 'code' | 'verifying' | 'success' | 'failed'; url?: string; error?: string }
interface Account { installed: boolean; loggedIn: boolean; plan?: string }

export function GeminiAccount() {
  const bootstrap = useStore((store) => store.bootstrap?.gemini);
  const [account, setAccount] = useState<Account>();
  const [login, setLogin] = useState<Login>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmLogout, setConfirmLogout] = useState(false);
  const loginId = login?.id;
  const loginState = login?.state;
  const installed = account?.installed ?? bootstrap?.configured;
  const loggedIn = account?.loggedIn ?? bootstrap?.loggedIn;
  const plan = account?.plan ?? bootstrap?.plan;

  useEffect(() => {
    let current = true;
    void api.get<Account>('/api/gemini/account').then((value) => { if (current) setAccount(value); }).catch(() => {});
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (!loginId || loginState === 'failed') return;
    let active = true;
    const timer = setInterval(() => {
      void api.get<Login>(`/api/gemini/login/${loginId}`).then((result) => {
        if (!active) return;
        if (result.state === 'success') {
          setLogin(undefined);
          setCode('');
          toast('Gemini подключён', 'ok');
          void refresh();
        } else setLogin(result);
      }).catch((cause) => { if (active) { setLogin(undefined); setCode(''); setError((cause as Error).message); } });
    }, 800);
    return () => { active = false; clearInterval(timer); };
  }, [loginId, loginState]);

  async function refresh() {
    try {
      setAccount(await api.get<Account>('/api/gemini/account'));
      await loadBootstrap();
    } catch (cause) { setError((cause as Error).message); }
  }

  const action = useCallback(async (run: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await run(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }, []);

  const startLogin = useCallback(() => action(async () => {
    setLogin(await api.post<Login>('/api/gemini/login'));
  }), [action]);
  const onInstalled = useCallback((openLogin: boolean) => {
    setAccount({ installed: true, loggedIn: false });
    if (openLogin) void startLogin();
    else void api.get<Account>('/api/gemini/account').then(setAccount).catch(() => {});
  }, [startLogin]);

  if (installed === undefined) return null;
  return <div className="settings-account">
    <div className="settings-account-main">
      <span className="settings-provider-mark gemini"><IconSparkle size={34} /></span>
      <div className="settings-account-copy"><strong>Gemini</strong>
        <div className={`settings-account-state ${loggedIn ? 'connected' : ''}`}>
          {loggedIn && <span className="dot dot-ok" />}
          {loggedIn ? plan || 'Подключён' : installed ? 'Не подключён' : 'Antigravity CLI не установлен'}
        </div>
      </div>
      {loggedIn && !login && <button className="btn btn-small" disabled={busy} onClick={() => setConfirmLogout(true)}>Выйти из Gemini</button>}
    </div>
    {!installed && <ProviderInstallButton provider="Gemini" onInstalled={onInstalled} />}
    {installed && !login && !confirmLogout && <button className={`btn ${loggedIn ? 'btn-small' : 'btn-primary'} settings-account-login`} disabled={busy} onClick={() => void startLogin()}>{loggedIn ? 'Сменить аккаунт' : 'Войти через Google'}</button>}
    {login && <div className="settings-account-login">
      {login.state === 'starting' && <p role="status">Запускаем вход через Google…</p>}
      {login.state === 'verifying' && <p role="status">Проверяем код…</p>}
      {login.state === 'failed' && <p role="alert">{login.error}</p>}
      {login.state === 'code' && <form onSubmit={(event) => {
        event.preventDefault();
        void action(async () => {
          await api.post(`/api/gemini/login/${login.id}/code`, { code });
          setCode('');
          setLogin({ ...login, state: 'verifying', url: undefined });
        });
      }}>
        <p><a href={login.url} target="_blank" rel="noopener noreferrer">Открыть вход Google</a></p>
        <p><label>Код или адрес страницы от Google <input type="password" autoComplete="off" value={code} onChange={(event) => setCode(event.target.value)} /></label></p>
        <button className="btn btn-small btn-primary" disabled={busy || !code.trim()}>Подтвердить</button>
      </form>}
      <button className="btn btn-small" disabled={busy} onClick={() => void action(async () => {
        await api.post(`/api/gemini/login/${login.id}/cancel`);
        setLogin(undefined);
        setCode('');
      })}>{login.state === 'failed' ? 'Закрыть' : 'Отмена'}</button>
    </div>}
    {confirmLogout && <div className="settings-account-confirm">
      <span>Выйти из Gemini?</span>
      <button className="btn btn-small btn-danger" disabled={busy} onClick={() => void action(async () => {
        await api.post('/api/gemini/logout');
        setConfirmLogout(false);
        await refresh();
      })}>Выйти</button>
      <button className="btn btn-small" onClick={() => setConfirmLogout(false)}>Отмена</button>
    </div>}
    {error && <p className="settings-account-error" role="alert">{error}</p>}
  </div>;
}
