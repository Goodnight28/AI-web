import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import { IconGitHub } from './icons';

interface Account { installed: boolean; login?: string }
type DeviceLogin = { id: string } & (
  { state: 'starting' | 'finishing' | 'success' }
  | { state: 'code'; code: string }
  | { state: 'failed'; error: string }
);
const accountPath = '/api/github/account';
const loginPath = '/api/github/login';

export function GitHubAccount() {
  const [account, setAccount] = useState<Account>();
  const [login, setLogin] = useState<DeviceLogin>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const loginId = login?.id;
  const waiting = login !== undefined && login.state !== 'success' && login.state !== 'failed';

  useEffect(() => {
    const controller = new AbortController();
    void api.get<Account>(accountPath, controller.signal).then(setAccount).catch((cause: Error) => {
      if (!controller.signal.aborted) setError(cause.message);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!loginId || !waiting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await api.get<DeviceLogin>(`${loginPath}/${loginId}`, controller.signal);
        if (controller.signal.aborted) return;
        if (next.state === 'success') {
          const active = await api.get<Account>(accountPath, controller.signal);
          if (controller.signal.aborted) return;
          setAccount(active);
          setLogin(undefined);
          toast('GitHub подключён', 'ok');
        } else {
          setLogin(next);
          if (next.state !== 'failed') timer = setTimeout(() => void poll(), 1000);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setLogin(undefined);
          setError((cause as Error).message);
        }
      }
    }
    timer = setTimeout(() => void poll(), 500);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [loginId, waiting]);

  async function action(run: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await run(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <div className="settings-account">
    <div className="settings-account-main">
      <span className="settings-provider-mark"><IconGitHub size={32} /></span>
      <div className="settings-account-copy">
        <strong>GitHub</strong>
        <div className={`settings-account-state${account?.login ? ' connected' : ''}`}>
          {account?.login && <span className="dot dot-ok" />}
          {account?.login ? `@${account.login}` : account?.installed === true ? 'Не подключён' :
            account?.installed === false ? 'GitHub CLI не установлен на сервере' : error ? 'Статус недоступен' : 'Проверяем подключение…'}
        </div>
      </div>
      {account?.login && !confirm && <button className="btn btn-small" onClick={() => setConfirm(true)}>Отключить</button>}
    </div>
    {!account?.login && !login && account?.installed && <button className="btn btn-primary settings-account-login" disabled={busy}
      onClick={() => void action(async () => setLogin(await api.post<DeviceLogin>(loginPath)))}>Подключить GitHub</button>}
    {!account && error && <button className="link-btn" disabled={busy} onClick={() => void action(async () => setAccount(await api.get<Account>(accountPath)))}>Повторить</button>}
    {login && <div className="settings-account-login">
      {login.state === 'starting' && <p role="status">Получаем код GitHub…</p>}
      {login.state === 'finishing' && <p role="status">Настраиваем Git…</p>}
      {login.state === 'failed' && <p role="alert">{login.error}</p>}
      {login.state === 'code' && <>
        <p>Введите одноразовый код на GitHub и подтвердите подключение.</p>
        <p className="settings-account-confirm">
          <code className="settings-device-code">{login.code}</code>
          <button className="btn btn-small" onClick={() => void action(async () => {
            await navigator.clipboard.writeText(login.code);
            toast('Код скопирован', 'ok');
          })}>Скопировать код</button>
          <a className="btn btn-small btn-primary" href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">Открыть GitHub</a>
        </p>
      </>}
      {login.state !== 'finishing' && <button className="btn btn-small" disabled={busy} onClick={() => void action(async () => {
        if (login.state !== 'failed') await api.post(`${loginPath}/${login.id}/cancel`);
        setLogin(undefined);
        setAccount(await api.get<Account>(accountPath));
      })}>{login.state === 'failed' ? 'Закрыть' : 'Отмена'}</button>}
    </div>}
    {confirm && <div className="settings-account-confirm">
      <span>Отключить GitHub от сервера?</span>
      <button className="btn btn-small btn-danger" disabled={busy} onClick={() => void action(async () => {
        await api.post('/api/github/logout');
        setConfirm(false);
        setAccount(await api.get<Account>(accountPath));
      })}>Отключить</button>
      <button className="btn btn-small" disabled={busy} onClick={() => setConfirm(false)}>Отмена</button>
    </div>}
    {error && <p className="settings-account-error" role="alert">{error}</p>}
  </div>;
}
