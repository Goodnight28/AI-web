import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { loadBootstrap } from '../lib/store';
import { toast } from '../lib/toast';

interface Login { id: string; state: 'starting' | 'code' | 'verifying' | 'success' | 'failed'; url?: string; error?: string }

export function GeminiCodeLogin({ onSuccess }: { onSuccess: () => Promise<void> }) {
  const [login, setLogin] = useState<Login>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const loginId = login?.id;
  const loginState = login?.state;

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
  }, [loginId, loginState, onSuccess]);

  async function refresh() {
    try {
      await onSuccess();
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
  return <>
    {!login && <button className="link-btn" disabled={busy} onClick={() => void startLogin()}>Войти по коду в своём браузере</button>}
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
    {error && <p className="settings-account-error" role="alert">{error}</p>}
  </>;
}
