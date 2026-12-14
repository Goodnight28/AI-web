import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { copyWithToast } from '../lib/markdown';
import { toast } from '../lib/toast';
import { IconBot, IconCopy, IconShield } from './icons';
import { TeamSettings } from './TeamSettings';
import './TelegramSettings.css';

const botNames = { chat: 'Чаты с Claude и Codex', security: 'Уведомления безопасности' };
type Role = keyof typeof botNames;
interface Connection { connected: boolean; username: string | null; pairing?: Pairing }
type Connections = Record<Role, Connection>;
interface Pairing { id: string; code: string; username: string; expiresAt: number; topicsEnabled: boolean }
type Form = 'pair' | 'disconnect';

function TelegramCard({ role, connection, onChange, reload }: {
  role: Role;
  connection: Connection;
  onChange: (role: Role, connection: Connection) => void;
  reload: () => void;
}) {
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { connected, username, pairing } = connection;
  const base = `/api/telegram/${role}`;
  const pairPath = pairing && `${base}/pair/${encodeURIComponent(pairing.id)}`;
  const pendingName = pairing?.username;
  const expiresAt = pairing?.expiresAt;
  const security = role === 'security';
  const name = botNames[role];

  useEffect(() => {
    if (!pairPath || !pendingName || !expiresAt || busy) return;
    setForm(null);
    setError('');
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const result = await api.post<{status: 'waiting' | 'connected'}>(`${pairPath}/check`);
        if (stopped) return;
        setError('');
        if (result.status === 'connected') {
          onChange(role, { connected: true, username: pendingName });
          toast(`@${pendingName} подключён`, 'ok');
          return;
        }
      } catch (cause) {
        if (stopped) return;
        if (cause instanceof ApiError && [404, 409, 410].includes(cause.status)) {
          onChange(role, { connected, username });
          setError(cause.message);
          return;
        }
        if (Date.now() >= expiresAt) {
          onChange(role, { connected, username });
          setError('Срок действия кода истёк. Проверьте подключение и при необходимости запросите новый код.');
          return;
        }
        setError(cause instanceof ApiError ? `${cause.message} Повторяем проверку…` : 'Связь с сервером прервалась. Повторяем проверку…');
      }
      timer = setTimeout(() => void check(), 2000);
    };
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [pairPath, pendingName, expiresAt, role, onChange, connected, username, busy]);

  function openForm(next: Form | null) {
    setError('');
    setForm(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const totp = data.get('totp')?.toString();
    setBusy(true);
    setError('');
    try {
      if (form === 'pair') {
        const token = data.get('token')!.toString().trim();
        const next = await api.post<Pairing>(`${base}/pair`, { token, totp });
        onChange(role, { connected, username, pairing: next });
      } else {
        await api.post(`${base}/disconnect`, { totp });
        onChange(role, { connected: false, username: null });
        toast(`Бот «${name}» отключён`, 'ok');
      }
      setForm(null);
    } catch (cause) {
      setError((cause as Error).message);
      if (!(cause instanceof ApiError) || cause.status === 403 || cause.status === 409 || cause.status >= 500) reload();
    } finally { setBusy(false); }
  }

  async function cancel() {
    setBusy(true);
    setError('');
    try {
      await api.post(`${pairPath}/cancel`);
      onChange(role, { connected, username });
      toast('Привязка отменена');
    } catch (cause) {
      setError((cause as Error).message);
      if (cause instanceof ApiError && [404, 409, 410].includes(cause.status)) {
        onChange(role, { connected, username });
      }
    } finally { setBusy(false); }
  }

  return <article className="telegram-card card" aria-labelledby={`telegram-${role}`}>
    <div className="telegram-row">
      <div className="settings-account-main">
        <span className="settings-provider-mark" aria-hidden="true">{security ? <IconShield size={25} /> : <IconBot size={25} />}</span>
        <div className="settings-account-copy">
          <h4 id={`telegram-${role}`}>{name}</h4>
          <div className="settings-account-state" role="status">
            {connection.connected ? <><span className="dot dot-ok" />Подключён{connection.username && ` · @${connection.username}`}</> : 'Не подключён'}
          </div>
        </div>
      </div>
      {!form && !pairing && <div className="settings-actions">
        <button className={`btn ${connection.connected ? '' : 'btn-primary'}`} onClick={() => openForm('pair')}>{connection.connected ? 'Заменить' : 'Подключить'}</button>
        {connection.connected && <button className="btn" onClick={() => openForm('disconnect')}>Отключить</button>}
      </div>}
    </div>
    {form && !pairing && <form className="telegram-detail" onSubmit={submit}>
      {form === 'pair' ? <>
        <p>Получите токен отдельного бота у <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">@BotFather</a> и вставьте его сюда.</p>
        {connection.connected && <p>Текущий бот работает до подтверждения замены.</p>}
        <label>Токен бота<input name="token" type="password" autoComplete="off" spellCheck={false} autoFocus required disabled={busy} /></label>
      </> : <p>{security ? 'Отключить бота? Уведомления о входах в Telegram перестанут приходить.' : 'Отключить бота? Обмен сообщениями между веб-чатами и Telegram прекратится. Командный бот работает отдельно.'}</p>}
      {security && connection.connected && <label>Свежий код 2FA из приложения<input className="telegram-totp" name="totp" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} placeholder="000000" autoFocus={form === 'disconnect'} required disabled={busy} /></label>}
      <div className="settings-actions">
        <button type="submit" className={`btn ${form === 'pair' ? 'btn-primary' : 'btn-danger'}`} disabled={busy}>
          {busy && <span className="spinner" aria-hidden="true" />}{form === 'pair' ? 'Получить код привязки' : 'Отключить бота'}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => openForm(null)}>Отмена</button>
      </div>
    </form>}
    {pairing && <div className="telegram-detail">
      <p>Отправьте этот код в личку <a href={`https://t.me/${encodeURIComponent(pairing.username)}`} target="_blank" rel="noopener noreferrer">@{pairing.username}</a>.</p>
      <div className="telegram-code-row">
        <code className="telegram-code">{pairing.code}</code>
        <button className="btn btn-small" onClick={() => copyWithToast(pairing.code, 'Код скопирован')}><IconCopy size={15} /> Скопировать</button>
      </div>
      <p className="telegram-wait" role="status"><span className="spinner" aria-hidden="true" /> Ждём код до {new Date(pairing.expiresAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</p>
      {!security && !pairing.topicsEnabled && <p>Чтобы каждый веб-чат открывался отдельной темой, включите темы (Threaded Mode) у @BotFather.</p>}
      <button className="btn" disabled={busy} onClick={() => void cancel()}>Отменить привязку</button>
    </div>}
    {error && <p className="settings-account-error" role="alert">{error}</p>}
  </article>;
}

export function TelegramSettings() {
  const [connections, setConnections] = useState<Connections>();
  const [error, setError] = useState('');
  const request = useRef<AbortController>();
  const reload = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError('');
    void api.get<Connections>('/api/telegram', controller.signal).then((result) => {
      if (!controller.signal.aborted) setConnections(result);
    }).catch((cause: Error) => {
      if (!controller.signal.aborted) setError(cause.message);
    });
  }, []);
  useEffect(() => {
    reload();
    return () => request.current?.abort();
  }, [reload]);
  const onChange = useCallback((role: Role, connection: Connection) => {
    setConnections((old) => old && { ...old, [role]: connection });
    reload();
  }, [reload]);

  return <section className="settings-section" aria-labelledby="settings-telegram">
    <h3 id="settings-telegram">Telegram</h3>
    {connections && <div className="telegram-cards">
      <TelegramCard role="chat" connection={connections.chat} onChange={onChange} reload={reload} />
      <TeamSettings />
      <TelegramCard role="security" connection={connections.security} onChange={onChange} reload={reload} />
    </div>}
    {!connections && !error && <p className="settings-description" role="status">Проверяем подключения…</p>}
    {error && <p className="settings-account-error" role="alert">{error}<button className="link-btn" onClick={reload}>Повторить</button></p>}
  </section>;
}
