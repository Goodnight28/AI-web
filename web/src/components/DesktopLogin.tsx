import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { IconSparkle } from './icons';

type Info = { name: string; code: string; expiresAt: number; state: string };
export function DesktopLogin({ request }: { request: string }) {
  const [info, setInfo] = useState<Info>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    let active = true;
    if (!/^[A-Za-z0-9_-]{43}$/.test(request)) { setError('Некорректная ссылка. Начните вход из приложения AI-web'); return; }
    void api.get<Info>('/api/auth/desktop/' + request).then(value => { if (active) setInfo(value); }).catch(problem => { if (active) setError(problem.message); });
    return () => { active = false; };
  }, [request]);
  useEffect(() => {
    if (!info || info.state !== 'pending') return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, info.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [info]);
  async function respond(approve: boolean) {
    if (!info || busy || expired) return;
    setBusy(true); setError('');
    try {
      await api.post('/api/auth/desktop/' + request + (approve ? '/approve' : '/deny'), approve ? { code: info.code } : {});
      setInfo({ ...info, state: approve ? 'approved' : 'denied' });
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Не удалось подтвердить вход');
      if (problem instanceof ApiError && problem.status === 410) setExpired(true);
    } finally { setBusy(false); }
  }
  const approved = info?.state === 'approved';
  const denied = info?.state === 'denied';
  return <div className="login"><section className="login-card desktop-login-card" aria-labelledby="desktop-login-title">
    <div className="login-brand"><span className="brand-mark"><IconSparkle size={18} /></span><h1>AI-web</h1></div>
    <h2 id="desktop-login-title">{approved ? 'Вход в приложение разрешён' : denied ? 'Вход отменён' : expired ? 'Время входа истекло' : 'Войти в настольный AI-web?'}</h2>
    {info?.state === 'pending' && !expired && <><p>Подтвердите вход только в том случае, если вы начали его в приложении и коды совпадают.</p><strong className="login-match-code" aria-label="Код подтверждения">{info.code}</strong><div className="desktop-login-device"><span>Компьютер</span><strong>{info.name}</strong></div><button className="btn btn-primary btn-block" disabled={busy} onClick={() => void respond(true)}>{busy ? 'Подтверждаю…' : 'Подтвердить вход'}</button><button className="btn btn-block" disabled={busy} onClick={() => void respond(false)}>Отмена</button></>}
    {approved && <><p>Приложение откроет ваши чаты. Эту вкладку можно закрыть.</p><a className="btn btn-primary btn-block" href={'aiweb://auth/complete/' + request}>Вернуться в AI-web</a></>}
    {(denied || expired) && <p>Начните новый вход в приложении AI-web.</p>}
    {!info && !error && <p role="status">Проверяем запрос входа…</p>}
    {error && <p className="login-error" role="alert">{error}</p>}
  </section></div>;
}
