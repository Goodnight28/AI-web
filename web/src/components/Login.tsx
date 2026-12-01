import { useState } from 'react';
import { api, ApiError } from '../lib/api';
import { IconSparkle } from './icons';
import { desktopMode } from '../lib/desktop';

/** Six digits out of whatever was pasted or autofilled: "123 456", "123-456", "Код: 123456". */
function extractCode(text: string): string {
  const joined = text.replace(/(\d)[\s\u00a0\-–.]+(?=\d)/g, '$1');
  return /\d{6}/.exec(joined)?.[0] ?? joined.replace(/\D/g, '').slice(0, 6);
}

export function Login({ onLogin, notConfigured, desktopApproval = false }: { onLogin: () => void; notConfigured: boolean; desktopApproval?: boolean }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const desktop = desktopMode().desktop;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    setError(null);
    try {
      // Password managers may fill the DOM without sending React change events.
      await api.post('/api/auth/login', {
        username: String(fields.get('username') ?? ''),
        password: String(fields.get('password') ?? ''),
        code: extractCode(String(fields.get('code') ?? '')),
      });
      onLogin();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Сервер недоступен');
      setCode('');
      (form.elements.namedItem('code') as HTMLInputElement).value = '';
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <div className="login-brand">
          <span className="brand-mark"><IconSparkle size={18} /></span>
          <h1>AI-web</h1>
        </div>
        {notConfigured && (
          <p className="login-warn">
            Авторизация не настроена. Выполните на сервере <code>claude-web setup</code>.
          </p>
        )}
        {desktopApproval && <p className="login-hint">Войдите, чтобы подтвердить доступ для настольного приложения.</p>}
        {desktop && <><a className="btn btn-primary btn-block" href="/desktop-login/start" target="_blank" rel="noreferrer">Войти через браузер</a><p className="login-hint">Для входа с сохранённым паролем откройте браузер. После подтверждения вы вернётесь в приложение.</p></>}
        <label>
          <span>Логин</span>
          <input
            autoFocus
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
          />
        </label>
        <label>
          <span>Пароль</span>
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        <label>
          <span>Код из приложения</span>
          <input
            inputMode="numeric"
            name="code"
            autoComplete="one-time-code"
            pattern="\d{6}"
            placeholder="6 цифр"
            className="code-input"
            value={code}
            // A paste replaces the whole field, wherever the caret is; no maxLength, which
            // would cut "123 456" to "123 45" before the space is stripped.
            onPaste={(e) => {
              e.preventDefault();
              const c = extractCode(e.clipboardData.getData('text'));
              if (c) setCode(c);
            }}
            onChange={(e) => {
              const digits = e.target.value.replace(/\D/g, '');
              // Typing past six digits is ignored; a bulk insert (autofill) replaces the field.
              setCode((prev) => (digits.length <= 6 ? digits : digits.length === prev.length + 1 ? prev : digits.slice(-6)));
            }}
            required
          />
        </label>
        {error && <p className="login-error" role="alert">{error}</p>}
        <button className={'btn btn-block' + (desktop ? '' : ' btn-primary')} disabled={busy}>
          {busy ? 'Проверяю…' : 'Войти'}
        </button>
      </form>
    </div>
  );
}
