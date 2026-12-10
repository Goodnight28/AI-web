import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { ENGINE_NAMES } from '../lib/format';

type Install = { state: 'idle' | 'installing' | 'installed' | 'failed'; error?: string };
type InstallableProvider = 'codex' | 'gemini';

export function ProviderInstallButton({ provider, onInstalled }: { provider: InstallableProvider; onInstalled: (provider: InstallableProvider, openLogin: boolean) => void }) {
  const path = `/api/${provider}/install`;
  const name = ENGINE_NAMES[provider];
  const [status, setStatus] = useState<Install>();
  const [posting, setPosting] = useState(false);
  const connect = useRef(false);
  const installing = status?.state === 'installing';
  const checking = !status || installing;

  useEffect(() => {
    if (!checking) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const next = await api.get<Install>(path);
        if (!active) return;
        if (next.state === 'installing') {
          connect.current = true;
          setStatus(next);
          timer = setTimeout(() => void check(), 1000);
        } else if (next.state === 'installed') onInstalled(provider, connect.current);
        else setStatus(next);
      } catch (error) {
        if (active) setStatus({ state: 'failed', error: (error as Error).message });
      }
    }
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [checking, onInstalled, path, provider]);

  async function install() {
    connect.current = true;
    setPosting(true);
    try {
      const next = await api.post<Install>(path);
      if (next.state === 'installed') onInstalled(provider, true);
      else setStatus(next);
    } catch (error) { setStatus({ state: 'failed', error: (error as Error).message }); }
    finally { setPosting(false); }
  }

  return <>
    <button className="btn btn-primary settings-account-login" disabled={!status || posting || installing} onClick={() => void install()}>
      {installing ? `Устанавливаем ${name}…` : `Подключить ${name}`}
    </button>
    {installing && <p className="footnote" role="status">После установки откроется вход в {provider === 'gemini' ? 'Google' : 'ChatGPT'}.</p>}
    {status?.error && <p className="settings-account-error" role="alert">{status.error}</p>}
  </>;
}
