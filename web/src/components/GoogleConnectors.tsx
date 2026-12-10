import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import { LoginBrowser, type GoogleLogin } from './LoginBrowser';
import './GoogleConnectors.css';

type Status = { sheets: boolean; remember: boolean; configured: boolean; connected: boolean; write: boolean };
const endpoint = '/api/connectors/google';

function Service({ docs, write, sheets }: { docs?: boolean; write?: boolean; sheets?: boolean }) {
  if (sheets) return <div className="google-service">
    <span className="settings-provider-mark"><svg width="31" height="34" viewBox="0 0 28 34" aria-hidden="true">
      <path fill="#188038" d="M5 1h12l9 9v20a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V4a3 3 0 0 1 3-3Z" />
      <path fill="#81c995" d="M17 1v9h9z" />
      <path fill="none" stroke="white" strokeWidth="1.5" d="M7 15h14v11H7zM7 20.5h14M14 15v11" />
    </svg></span>
    <div className="settings-account-copy"><strong>Google Sheets</strong>
      <div className="settings-account-state">{write ? 'Чтение и правка таблиц' : 'Доступ не выдан'}</div>
    </div>
  </div>;
  return <div className="google-service">
    <span className="settings-provider-mark">
      {docs ? <svg width="31" height="34" viewBox="0 0 28 34" aria-hidden="true">
        <path fill="#4285f4" d="M5 1h12l9 9v20a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V4a3 3 0 0 1 3-3Z" />
        <path fill="#a8c7fa" d="M17 1v9h9z" /><path stroke="white" strokeWidth="1.6" d="M8 15h12M8 19h12M8 23h8" />
      </svg> : <svg width="34" height="32" viewBox="0 0 36 32" aria-hidden="true">
        <path fill="#34a853" d="M12 1h12L6 31 0 21z" /><path fill="#fbbc04" d="M12 1h12l12 20-6 10z" />
        <path fill="#4285f4" d="M0 21h36l-6 10H6z" /><path fill="#188038" d="m12 1 6 10 6-10z" />
        <path fill="#1967d2" d="m0 21 6 10 6-10z" /><path fill="#ea4335" d="m24 21 6 10 6-10z" />
      </svg>}
    </span>
    <div className="settings-account-copy"><strong>{docs ? 'Google Docs' : 'Google Drive'}</strong>
      <div className="settings-account-state">{docs ? (write ? 'Чтение, создание и правка документов' : 'Чтение документов') : 'Поиск и чтение файлов'}</div>
    </div>
  </div>;
}

export function GoogleConnectors() {
  const [status, setStatus] = useState<Status>();
  const [email, setEmail] = useState('');
  const [write, setWrite] = useState(false);
  const [sheets, setSheets] = useState(false);
  const [login, setLogin] = useState<GoogleLogin>();
  const [confirm, setConfirm] = useState(false);
  const [forget, setForget] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController>();
  const refresh = useCallback(async () => {
    request.current?.abort();
    const { signal } = request.current = new AbortController();
    setError('');
    setEmail('');
    try {
      const next = await api.get<Status>(endpoint, signal);
      if (!signal.aborted) { setStatus(next); setWrite(next.connected && next.write); setSheets(next.connected && !!next.sheets); }
      if (next.connected && !signal.aborted) {
        const account = await api.get<{ email: string }>(endpoint + '/account', signal).catch(() => undefined);
        if (!signal.aborted) setEmail(account?.email || 'Не удалось проверить адрес. Обновите настройки перед работой с документами.');
      }
    } catch (e) { if (!signal.aborted) setError((e as Error).message); }
  }, []);
  useEffect(() => { void refresh(); return () => request.current?.abort(); }, [refresh]);

  async function rememberLogin(remember: boolean) {
    setBusy(true);
    setError('');
    try {
      const result = await api.post<{ remember: boolean }>(endpoint + '/profile', { remember });
      setStatus(current => current && { ...current, remember: result.remember });
      setForget(false);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function disconnect() {
    setBusy(true);
    setError('');
    try {
      await api.post(endpoint + '/disconnect');
      setConfirm(false);
      await refresh();
      toast('Настройки Google удалены с VPS', 'ok');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const close = () => { setLogin(undefined); if (login !== 'google-sheets-setup') void refresh(); };
  const changed = write !== status?.write || sheets !== !!status?.sheets;
  const grant: GoogleLogin = sheets ? (write ? 'google-sheets-write' : 'google-sheets-read') : (write ? 'google-write' : 'google-read');
  return <>
    <div className="card google-connectors">
      <div className="google-services"><Service /><Service docs write={status?.connected && status.write} /><Service sheets write={status?.connected && status.sheets} /></div>
      <p className="google-description">Выбранные права действуют во всех чатах на VPS. Для документов и таблиц доступ настраивается отдельно.</p>
      {status && <div className="google-controls">
        <div className="google-status">
          {status.connected && <span className="dot dot-ok" />}
          {status.connected ? 'Аккаунт подключён' : status.configured ? 'Клиент Google готов. Осталось разрешить доступ.' : 'Сначала создайте клиент в Google Cloud. Это нужно сделать один раз.'}
        </div>
        {status.connected && <strong style={{ overflowWrap: 'anywhere' }}>{email || 'Проверяем адрес аккаунта…'}</strong>}
        {confirm ? <div className="settings-account-confirm">
          <span>Удалить настройки Google и сохранённый профиль браузера с VPS? Все чаты на сервере потеряют доступ. Для повторного подключения понадобится клиент Google Cloud.</span>
          <button className="btn btn-danger" disabled={busy} onClick={() => void disconnect()}>Удалить настройки</button>
          <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Отмена</button>
        </div> : <>
          <div>
            {status.remember
              ? <>Профиль входа Google сохраняется на VPS. {forget
                ? <div className="google-actions">Удалить профиль браузера? Доступ чатов к Google сохранится.
                  <button className="btn btn-danger" disabled={busy} onClick={() => void rememberLogin(false)}>Удалить профиль</button>
                  <button className="btn" disabled={busy} onClick={() => setForget(false)}>Отмена</button>
                </div>
                : <button className="link-btn" disabled={busy} onClick={() => setForget(true)}>Забыть вход</button>}</>
              : <><button className="link-btn" disabled={busy} onClick={() => void rememberLogin(true)}>Запоминать вход в Google на VPS</button>
                <div className="muted small">Сейчас каждое окно входа открывается с чистым профилем. Сохранённым входом смогут воспользоваться все, у кого есть доступ к настройкам AI-web.</div></>}
          </div>
          {status.configured && <label className="google-write"><input type="checkbox" checked={write} onChange={e => setWrite(e.target.checked)} /> Разрешить создание и редактирование Google Docs</label>}
          {status.configured && <label className="google-write"><input type="checkbox" checked={sheets} onChange={e => setSheets(e.target.checked)} /> Разрешить чтение, создание и редактирование Google Sheets</label>}
          {sheets && <div className="google-api-help">
            <span>Если сервисы ещё выключены, выберите в Google Cloud проект этого подключения и включите Sheets API и Sheets MCP.</span>{' '}
            <button className="link-btn" disabled={busy || forget} onClick={() => setLogin('google-sheets-setup')}>Открыть Google Cloud на VPS</button>
          </div>}
          <div className="google-actions">
            {!status.configured ? <button className="btn btn-primary" disabled={busy || forget} onClick={() => setLogin('google-setup')}>Настроить Google на VPS</button>
              : (!status.connected || changed) && <button className="btn btn-primary" disabled={busy || forget} onClick={() => setLogin(grant)}>{status.connected ? 'Подтвердить права в Google' : 'Подключить Google'}</button>}
            {status.connected && !changed && <button className="btn" disabled={busy || forget} onClick={() => setLogin(grant)}>Войти заново</button>}
            {status.configured && <button className="link-btn" onClick={() => setConfirm(true)}>{status.connected ? 'Отключить' : 'Сбросить настройку'}</button>}
          </div>
        </>}
      </div>}
      {!status && !error && <p role="status">Проверяем подключение…</p>}
      {error && <p role="alert" className="settings-account-error">{error} <button className="link-btn" onClick={() => void refresh()}>Повторить</button></p>}
    </div>
    {login && <LoginBrowser provider={login} onClose={close} onSuccess={() => { close(); toast(login === 'google-setup' ? 'Клиент сохранён. Теперь подключите Google.' : 'Права Google обновлены', 'ok'); }} />}
  </>;
}
