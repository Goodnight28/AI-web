import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from '../src/types';
import { Button } from './Button';
import { Icon } from './Icon';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function SiteForm({ current, submit, label = 'Сохранить адрес' }: {
  current: string;
  submit: (url: string) => Promise<unknown>;
  label?: string;
}) {
  const [url, setUrl] = useState(current);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => setUrl(current), [current]);
  return <form className="site-form" onSubmit={async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try { await submit(url.trim()); }
    catch (problem) { setError(errorText(problem)); }
    finally { setSaving(false); }
  }}>
    <label className="field">Адрес сайта AI-web
      <input type="url" required spellCheck={false} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://ai-web.example" />
    </label>
    {error && <p className="form-error" role="alert">{error}</p>}
    <Button type="submit" className="primary" disabled={saving}>{saving ? 'Открываем…' : label}</Button>
  </form>;
}

function IdentityFile({ identityFile, setIdentityFile, pending, chooseKey }: {
  identityFile: string; setIdentityFile: (value: string) => void; pending: boolean; chooseKey: () => Promise<void>;
}) {
  return <div className="setup-identity">
    <div className="setup-key-actions">
      <Button icon="folder" disabled={pending} onClick={() => void chooseKey()}>{identityFile ? 'Заменить SSH-ключ…' : 'Выбрать SSH-ключ…'}</Button>
      {identityFile && <><span className="mono ellipsis" role="status">{identityFile.split('/').pop()}</span><Button icon="close" className="quiet icon-button" aria-label="Убрать выбранный SSH-ключ" disabled={pending} onClick={() => setIdentityFile('')} /></>}
    </div>
    <p className="helper">{identityFile ? 'Для входа root будет использован выбранный файл ключа.' : 'Если хостинг выдал файл SSH-ключа, выберите его здесь. По умолчанию SSH использует ключи этого Mac или запросит пароль root.'}</p>
  </div>;
}

export function MobileSetup({ site, receive }: { site: string; receive: (snapshot: Snapshot) => void }) {
  const [identityFile, setIdentityFile] = useState('');
  const [port, setPort] = useState('22');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);

  async function perform(action: () => Promise<void>) {
    setPending(true);
    setError('');
    try { await action(); }
    catch (problem) { setError(errorText(problem)); }
    finally { setPending(false); }
  }

  return <details className="group mobile-setup">
    <summary>Настроить вход с телефона</summary>
    {ready ? <>
      <p role="status">Вход с телефона готов. В разделе «Устройства» нажмите «Подключить телефон».</p>
      <Button className="primary" onClick={() => void perform(async () => receive(await window.computer.settingsPage('accounts')))}>Открыть настройки AI-web</Button>
    </> : <form className="setup-form" onSubmit={event => {
      event.preventDefault();
      void perform(async () => {
        receive(await window.computer.vpsMobile({ site, port: Number(port), ...(identityFile && { identityFile }) }));
        setReady(true);
        setIdentityFile('');
      });
    }}>
      <p className="helper">Проверим мобильный вход на {site}. Если он ещё не настроен, приложение подключится по SSH как root, настроит Caddy и откроет TCP 9443. Чаты и аккаунты сохранятся.</p>
      <label className="field">Порт SSH<input required type="number" min={1} max={65535} value={port} disabled={pending} onChange={event => setPort(event.target.value)} /></label>
      <IdentityFile identityFile={identityFile} setIdentityFile={setIdentityFile} pending={pending} chooseKey={() => perform(async () => {
        const file = await window.computer.vpsPickKey();
        if (file) setIdentityFile(file);
      })} />
      <Button type="submit" className="primary" disabled={pending}>{pending ? 'Проверяем подключение…' : 'Проверить и настроить'}</Button>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </details>;
}

type SetupView = 'choice' | 'existing' | 'address' | 'progress';

export function ServerSetup({ state, openSite, receive, onClose }: {
  state: Snapshot['vps'];
  openSite: (url: string) => Promise<void>;
  receive: (snapshot: Snapshot) => void;
  onClose?: () => void;
}) {
  const [view, setView] = useState<SetupView>(() => state.phase === 'idle' ? (onClose ? 'address' : 'choice') : 'progress');
  const [host, setHost] = useState(state.host);
  const [port, setPort] = useState(String(state.port || 22));
  const [identityFile, setIdentityFile] = useState('');
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const phase = view === 'progress' ? state.phase : view;
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [phase]);
  useEffect(() => {
    if (state.phase === 'ready' || state.phase === 'error' || view !== 'progress') {
      setPassword('');
      setCode('');
    }
  }, [state.phase, view]);

  function navigate(next: SetupView) {
    setError('');
    setView(next);
  }
  function back() {
    if (onClose) onClose();
    else navigate('choice');
  }
  async function perform(action: () => Promise<void>) {
    setPending(true);
    setError('');
    try { await action(); }
    catch (problem) { setError(errorText(problem)); }
    finally { setPending(false); }
  }
  function install(address: string, sshPort: number) {
    return perform(async () => {
      const target = { host: address.trim(), port: sshPort, ...(identityFile && { identityFile }) };
      const next = await window.computer.vpsInstall(target);
      receive(next);
      setView('progress');
    });
  }
  function chooseKey() {
    return perform(async () => {
      const file = await window.computer.vpsPickKey();
      if (file) setIdentityFile(file);
    });
  }

  let title = 'Подключите AI-web';
  let icon = 'server';
  let content;
  switch (phase) {
    case 'choice':
      content = <div className="setup-choices">
        <button type="button" className="setup-choice" onClick={() => navigate('address')}>
          <Icon name="server" /><span><strong>Установить на свой VPS</strong><small>У меня есть чистый сервер и данные SSH от хостинга.</small></span><Icon name="arrow" />
        </button>
        <button type="button" className="setup-choice" onClick={() => navigate('existing')}>
          <Icon name="chat" /><span><strong>Подключиться к готовому AI-web</strong><small>У меня есть адрес сайта с чатами.</small></span><Icon name="arrow" />
        </button>
      </div>;
      break;
    case 'existing':
      title = 'Открыть готовый AI-web';
      icon = 'chat';
      content = <><SiteForm current="" submit={openSite} label="Открыть чаты" /><Button className="quiet setup-back" onClick={back}>Назад</Button></>;
      break;
    case 'address':
      title = 'Установка на свой VPS';
      content = <>
        <p>Подготовьте чистый сервер с Ubuntu 24.04 LTS (x86_64), публичным IPv4 и доступом root по SSH.</p>
        <form className="setup-form" onSubmit={(event) => { event.preventDefault(); void install(host, Number(port)); }}>
          <div className="setup-target">
            <label className="field">IPv4 сервера<input required type="text" inputMode="decimal" spellCheck={false} autoComplete="off" placeholder="203.0.113.10" value={host} onChange={(event) => setHost(event.target.value)} /></label>
            <label className="field">Порт SSH<input required type="number" min={1} max={65535} value={port} onChange={(event) => setPort(event.target.value)} /></label>
          </div>
          <IdentityFile identityFile={identityFile} setIdentityFile={setIdentityFile} pending={pending} chooseKey={chooseKey} />
          <p className="helper">AI-web настроит HTTPS и откроет TCP 9443 для входа с телефона по QR-коду. Если хостинг фильтрует трафик, разрешите порт в его панели.</p>
          <div className="setup-actions"><Button type="submit" className="primary" disabled={pending}>Установить AI-web</Button><Button className="quiet" onClick={back} disabled={pending}>Назад</Button></div>
        </form></>;
      break;
    case 'account':
      title = 'Создайте учётную запись AI-web';
      icon = 'lock';
      content = <>
        <p>Эти данные понадобятся для входа на ваш сервер {state.host}.</p>
        <form className="setup-form" onSubmit={(event) => {
          event.preventDefault();
          void perform(async () => {
            const values = { username: username.trim(), password, code };
            setCode('');
            receive(await window.computer.vpsAccount(values));
          });
        }}>
          <label className="field">Логин<input required maxLength={128} autoComplete="username" spellCheck={false} value={username} onChange={(event) => setUsername(event.target.value)} /></label>
          <label className="field">Пароль AI-web<input required minLength={12} maxLength={500} type="password" autoComplete="new-password" placeholder="Минимум 12 символов" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          <div className="setup-authenticator">
            {state.qrDataUrl && <img width="112" height="112" src={state.qrDataUrl} alt="QR-код для добавления AI-web в аутентификатор" />}
            <div><h2>Двухфакторный вход</h2>
              <p>{state.qrDataUrl ? 'Отсканируйте QR-код в приложении-аутентификаторе.' : 'Добавьте ключ в приложение-аутентификатор.'}</p>
              {state.totpSecret && <details open={!state.qrDataUrl}><summary>Ключ для ручного ввода</summary><code>{state.totpSecret}</code></details>}
            </div>
          </div>
          <label className="field">Код из аутентификатора<input required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" placeholder="6 цифр" value={code} onChange={(event) => setCode(event.target.value)} /></label>
          {state.message && <p className="helper" role="status">{state.message}</p>}
          <div className="setup-actions"><Button type="submit" className="primary" disabled={pending}>{pending ? 'Проверяем…' : 'Создать учётную запись'}</Button></div>
        </form></>;
      break;
    case 'ready':
      title = 'Ваш AI-web готов';
      icon = 'chat';
      content = <><p>Войдите на <strong>https://{state.host}</strong>. Затем откройте «Настройки → Аккаунты» и подключите сервис для первого чата. В разделе «Устройства» можно сразу подключить телефон по QR-коду.</p>
        <div className="setup-actions"><Button className="primary" disabled={pending} onClick={() => void perform(() => openSite('https://' + state.host))}>Открыть чаты</Button>
          {onClose && <Button className="quiet" disabled={pending} onClick={() => { setHost(''); setPort('22'); setIdentityFile(''); navigate('address'); }}>Другой VPS</Button>}</div></>;
      break;
    case 'error':
      title = 'Продолжить настройку VPS';
      content = <><p>{state.host} · SSH {state.port}</p>
        <p className="setup-feedback" role="alert">{state.message}</p>
        {!identityFile && <p className="helper">Чтобы выбрать файл SSH-ключа, нажмите «Изменить подключение».</p>}
        <div className="setup-actions"><Button className="primary" disabled={pending} onClick={() => void install(state.host, state.port)}>Проверить и продолжить</Button>
          <Button className="quiet" disabled={pending} onClick={() => navigate('address')}>Изменить подключение</Button>
          <Button className="quiet" disabled={pending} onClick={back}>Назад</Button></div></>;
      break;
    default:
      title = 'Настраиваем AI-web';
      content = <><p>{state.host} · SSH {state.port}</p><p className="setup-progress" role="status"><span className="small-spinner" />{state.message || 'Подключаемся к серверу…'}</p></>;
      break;
  }
  return <section className={'setup-viewport' + (onClose ? ' inline' : '')} aria-label="Настройка сервера">
    <div className="setup-panel"><span className="setup-symbol"><Icon name={icon} /></span>
      <h1 tabIndex={-1} ref={heading}>{title}</h1>{content}
      {error && <p className="form-error" role="alert">{error}</p>}
      {onClose && view === 'progress' && phase !== 'error' && <Button className="quiet setup-back" disabled={pending} onClick={onClose}>Вернуться в настройки</Button>}
    </div>
  </section>;
}
