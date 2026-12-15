import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { copyWithToast } from '../lib/markdown';
import { EFFORT_LABELS, modelLabel } from '../lib/format';
import { IconCopy, IconGlobe } from './icons';
import './TelegramSettings.css';

const engines = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
type Action = 'offer' | 'failover' | 'tailscale' | 'manual' | 'cancel' | 'create' | 'join' | 'invite' | 'engine' | 'revoke' | 'leave' | 'switchGroup';
type Ticket = { ref: string; invitation: string; expiresAt: number };
interface Status {
  role: 'host' | 'member' | null;
  online: boolean;
  connecting?: boolean;
  loginUrl?: string;
  enabled: boolean;
  error?: string;
  warning?: string;
  username: string;
  confirm?: string;
  expiresAt?: number;
  groupName: string;
  project?: string;
  choice?: { model?: string; effort?: string };
  switchUntil?: number;
  teamKey?: string;
  inviteTag?: string;
  invitations?: { ref: string; telegramId: number; expiresAt: number; automatic: boolean }[];
  engine: keyof typeof engines;
  telegramId: number;
  offer?: boolean;
  failover?: { backupId: number; witnessId: number; ready: boolean; receiving: boolean };
  members?: { telegramId: number; online: boolean; offered: boolean; capable: boolean }[];
}
const labels: Record<Action, string> = {
  offer: 'Подтвердить', failover: 'Включить резерв',
  tailscale: 'Проверить и сохранить', manual: 'Перейти на ручной выпуск', cancel: 'Отозвать приглашение',
  create: 'Создать команду', join: 'Подключиться', invite: 'Создать и скопировать',
  leave: 'Отключить', revoke: 'Отозвать доступ', engine: 'Сохранить', switchGroup: 'Начать смену группы',
};

export function TeamSettings({ onReady }: { onReady?: () => void }) {
  const [status, setStatus] = useState<Status>();
  const [unavailable, setUnavailable] = useState(false);
  const [retry, setRetry] = useState(0);
  const [form, setForm] = useState<Action>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ticket, setTicket] = useState<Ticket>();
  const [id, setId] = useState<number>();
  const [cancelRef, setCancelRef] = useState<string>();
  const host = status?.role === 'host';
  const switching = status?.switchUntil;
  const command = (status?.groupName && !switching ? '/task@' : '/team@') + status?.username;
  const auto = status?.inviteTag;
  const plan = status?.failover;
  const voters = status?.members?.filter(m => m.online && m.capable) ?? [];
  const candidates = voters.filter(m => m.offered);
  const [manualKey, setManualKey] = useState(false);
  const [backup, setBackup] = useState('');
  const pending = status?.invitations ?? [];
  const ready = !!status?.groupName && !status.confirm;

  useEffect(() => {
    if (ready) onReady?.();
  }, [ready, onReady]);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await api.get<Status>('/api/team', controller.signal);
        if (!controller.signal.aborted) {
          setStatus(result);
          setUnavailable(false);
          if (result.role) setForm(prev => prev === 'create' || prev === 'join' ? undefined : prev);
          setTicket(current => current && result.invitations?.some(t => t.ref === current.ref) ? current : undefined);
        }
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, status?.connecting || status?.confirm || switching ? 2000 : 8000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [busy, status?.confirm, status?.connecting, switching, retry]);

  useEffect(() => {
    if (!ticket) return;
    const timer = setTimeout(() => setTicket(undefined), ticket.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [ticket]);

  function open(action?: Action, telegramId?: number, ref?: string) {
    setBackup('');
    setManualKey(false);
    setCancelRef(ref);
    setId(telegramId);
    setForm(action);
    setError('');
    setTicket(undefined);
  }
  async function cancelSetup(action: 'cancelLogin' | 'cancelSwitch') {
    setBusy(true);
    setError('');
    try { setStatus(await api.post<Status>('/api/team/' + action)); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || busy || status?.connecting) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      if (form === 'invite') {
        const result = await api.post<Ticket>('/api/team/invite', fields);
        open();
        setId(Number(fields.telegramId));
        setTicket(result);
        copyWithToast(result.invitation, 'Приглашение скопировано');
      } else {
        const body = form === 'offer' ? { enabled: !status?.offer } :
          form === 'failover' ? { ...fields, disable: fields.disable === 'yes', trust: fields.trust === 'on' } :
          form === 'revoke' || form === 'cancel' ? { telegramId: id, ref: cancelRef } :
          form === 'manual' ? { disable: true } : { ...fields, enabled: fields.enabled === 'on' };
        const result = await api.post<Status>('/api/team/' + (form === 'manual' ? 'tailscale' : form), body);
        setStatus(result);
        if (!result.connecting) open();
        if (result.warning) setError(result.warning);
      }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const issue = error || (unavailable ? 'Не удалось получить состояние команды.' : status?.error);
  if (onReady && (ready || !status)) {
    return issue ? <div className="team-project-error" role="alert">{issue}
      <button className="link-btn" onClick={() => setRetry(n => n + 1)}>Повторить</button>
    </div> : <span className="spinner team-loading" role="status" aria-label="Загрузка команды" />;
  }
  const setupActions = <>
    <button className="btn btn-primary" onClick={() => open('create')}>Создать команду</button>
    <button className="btn" onClick={() => open('join')}>Ввести приглашение</button>
  </>;
  if (onReady && !status?.role && !status?.connecting && !form) {
    return <section className="team-welcome" aria-labelledby="team-welcome-title">
      <svg className="team-welcome-art" width="92" height="72" viewBox="0 0 92 72" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M56 17V14Q56 5 47 5H14Q5 5 5 14V34Q5 43 14 43H16V53L28 43H31" fill="var(--surface-2)" stroke="var(--text-2)" />
        <path d="M17 18H42M17 27H30" stroke="var(--text-2)" />
        <path d="M36 31Q36 22 45 22H78Q87 22 87 31V50Q87 59 78 59H75V68L63 59H45Q36 59 36 50Z" fill="var(--accent-soft)" stroke="var(--accent)" />
        <g fill="var(--accent)"><circle cx="51" cy="41" r="2.5"/><circle cx="61.5" cy="41" r="2.5"/><circle cx="72" cy="41" r="2.5"/></g>
      </svg>
      <h3 id="team-welcome-title">Чаты команды</h3>
      <p>Участники видят общую историю и могут продолжить любой чат со своим агентом. Личные чаты остаются приватными.</p>
      <div className="settings-actions">{setupActions}</div>
      {issue && <div className="team-project-error" role="alert">{issue}</div>}
    </section>;
  }
  const setupTitle = form === 'join' ? 'Вход по приглашению' : form === 'create' ? 'Создание команды' : 'Подключение команды';
  return <article className="telegram-card card" aria-labelledby="team-heading">
    <div className="telegram-row">
      <div className="settings-account-main">
        <span className="settings-provider-mark" aria-hidden="true"><IconGlobe size={25} /></span>
        <div className="settings-account-copy">
          <h4 id="team-heading">{onReady ? setupTitle : 'Задачи Linear из группы'}</h4>
          <div className="settings-account-state" role="status">{status?.role
            ? <><span className={status.online ? 'dot dot-ok' : 'dot'} />@{status.username} · {status.groupName || 'Настройка'}{status.teamKey && ' → ' + status.teamKey}{status.project && ' · ' + status.project} · {status.enabled ? engines[status.engine] : 'Агент выключен'}{!status.online && !status.confirm && ' · Нет связи'}</>
            : form === 'join' ? 'Вставьте код приглашения и подтвердите вход в Telegram.'
            : 'Для команды нужен отдельный бот. У каждого участника свой агент в AI-web.'}</div>
        </div>
      </div>
      {status && !form && !status.connecting && <div className="settings-actions">
        {!status.role ? setupActions : <>
          {host && ready && <button className="btn btn-primary" onClick={() => open('invite')}>Пригласить</button>}
          {ready && <button className="btn" onClick={() => open('engine')}>Агент для Linear</button>}
          <button className="btn" onClick={() => open('leave')}>{host ? 'Отключить' : 'Выйти'}</button>
        </>}
      </div>}
    </div>
    {status?.connecting && <div className="telegram-detail" role="status">
      {status.loginUrl ? <>
        <p>Подтвердите добавление этого сервера в отдельную сеть команды. Если требуется одобрение устройства, разрешите его в панели Tailscale. После входа вернитесь сюда.</p>
        <a className="btn btn-primary" style={{ color: 'var(--accent-fg)' }} href={status.loginUrl} target="_blank" rel="noopener noreferrer">Войти в Tailscale ↗</a>
        <p>Ждём подтверждения до 5 минут. Ссылку нельзя передавать другим людям.</p>
      </> : <p>Подготовка входа в Tailscale…</p>}
      <button className="btn" disabled={busy} onClick={() => cancelSetup('cancelLogin')}>Отменить вход</button>
    </div>}
    {!form && status?.role && <div className="telegram-detail telegram-linear">
      {status.confirm ? <>
        <p>Откройте @{status.username} под своим аккаунтом и нажмите «Запустить». {status.expiresAt && <>Подтвердите до {new Date(status.expiresAt).toLocaleTimeString()}.</>}</p>
        <a href={status.confirm} target="_blank" rel="noopener noreferrer">Подтвердить в Telegram ↗</a>
      </> : <>
        {switching ? <p role="status">До {new Date(switching).toLocaleTimeString()} добавьте бота в новую группу и отправьте там команду от своего имени. До этого «{status.groupName}» продолжит работать.</p> :
          <p>{ready ? 'Введите / в группе, чтобы увидеть команды. Ответьте на сообщение командой /task или добавьте описание задачи.' :
            'Добавьте бота в нужную группу и отправьте туда команду со своего аккаунта.'}</p>}
        <div className="settings-actions">
          {host && (!ready || switching) && <a className="btn btn-primary" style={{ color: 'var(--accent-fg)' }}
            href={'https://t.me/' + status.username + '?startgroup'} target="_blank" rel="noopener noreferrer">Добавить в группу ↗</a>}
          <button className="btn" onClick={() => copyWithToast(command, 'Команда скопирована')}><IconCopy size={15} />{command}</button>
          {host && ready && (switching
            ? <button className="btn" disabled={busy} onClick={() => cancelSetup('cancelSwitch')}>Отменить смену</button>
            : <button className="btn" onClick={() => open('switchGroup')}>Сменить группу</button>)}
        </div>
        {ready && status.enabled && <div className="team-member">
          <span>Мои задачи · {modelLabel(status.choice?.model) || 'Модель по умолчанию'}{status.choice?.effort && ' · ' + (EFFORT_LABELS[status.choice.effort] || status.choice.effort)}</span>
          <a href={'https://t.me/' + status.username + '?start=model'} target="_blank" rel="noopener noreferrer">Выбрать модель в Telegram ↗</a>
        </div>}
        {host && ready && <div className="team-member">
          <span>{auto ? 'Одноразовые ключи · ' + auto : 'Ключи Tailscale выпускаются вручную'}</span>
          <button className="link-btn" onClick={() => open('tailscale')}>{auto ? 'Настроить Tailscale' : 'Включить автовыпуск'}</button>
        </div>}
        {ready && <div className="team-member">
          <span>{plan ? host ? (plan.ready ? 'Резерв готов' : 'Проверяем связь с резервом') :
            plan.receiving ? 'Этот сервер принимает команды' : plan.backupId === status.telegramId ? 'Этот сервер в резерве' :
              plan.witnessId === status.telegramId ? 'Этот сервер подтверждает переключение' : 'Резерв подключён'
            : host ? 'Команды принимает этот сервер' : status.offer ? 'Этот сервер доступен для резерва' : 'Резерв выключен'}</span>
          {host ? <button className="link-btn" onClick={() => open('failover')}>Настроить резерв</button>
            : !plan && <button className="link-btn" onClick={() => open('offer')}>{status.offer ? 'Отменить предложение' : 'Предложить свой сервер'}</button>}
        </div>}
        {host && plan && <p>Резерв · {plan.backupId}. Подтверждение · {plan.witnessId}. {plan.receiving ? 'Команды принимает основной сервер.' : 'Основной сервер приостановил приём команд.'}</p>}
        {ticket && !status.members?.some(m => m.telegramId === id) && <div className="team-ticket">
          <p>Передайте код лично участнику {id} до {new Date(ticket.expiresAt).toLocaleTimeString()}. Внутри ключ доступа к сети.</p>
          <button className="btn" onClick={() => copyWithToast(ticket.invitation, 'Приглашение скопировано')}><IconCopy size={15} />Скопировать приглашение</button>
          <button className="btn" onClick={() => open('cancel', id, ticket.ref)}>Отозвать</button>
        </div>}
        {pending.filter(t => !ticket || t.telegramId !== id).map(t => <div key={t.telegramId} className="team-member">
          <span>{t.telegramId} · Приглашение до {new Date(t.expiresAt).toLocaleTimeString()}</span>
          <button className="link-btn" onClick={() => open('cancel', t.telegramId, t.ref)}>Отозвать приглашение</button>
        </div>)}
        {status.members?.map(m => <div key={m.telegramId} className="team-member">
          <span>{m.telegramId} · {m.online ? 'В сети' : 'Нет связи'}</span>
          <button className="link-btn" onClick={() => open('revoke', m.telegramId)}>Отозвать доступ</button>
        </div>)}
      </>}
    </div>}
    {form && <form style={status?.connecting ? { display: 'none' } : undefined} key={form} onSubmit={submit} className="telegram-detail telegram-linear">
      {form === 'switchGroup' && <>
        <p>У вас будет 10 минут, чтобы отправить /team@{status?.username} в новой группе. Подтвердить смену может только ваш аккаунт Telegram.</p>
        <p>После подтверждения бот перестанет обрабатывать сообщения из «{status?.groupName}». Участники AI-web, чаты проекта и настройки сохранятся. Временная история обсуждения начнётся заново.</p>
        <p>Предупредите новую группу о хранении сообщений до 24 часов и передаче обсуждения модели при создании задач.</p>
      </>}
      {form === 'offer' && (status?.offer ? <p>Убрать сервер из списка кандидатов?</p> : <>
        <p>Если создатель назначит ваш сервер резервным, здесь сохранятся токен командного бота, ключ Linear и привязки участников. При сбое этот сервер будет принимать команды группы и публиковать задачи. Агент по-прежнему запускается у автора.</p>
        <p>Нужны OpenSSL и доступ от остальных участников к TCP 47831 этого сервера в Tailscale.</p>
      </>)}
      {form === 'failover' && (plan ? <>
        <p>Нужна связь с резервом или с третьим сервером. Если резерв {plan.backupId} отключён, он удалит локальную копию при следующем подключении. Чтобы исключить использование сохранённых копий ключей, смените их в Telegram и Linear.</p>
        <input type="hidden" name="disable" value="yes" />
      </> : <>
        <p>Для одного или двух человек бот работает через основной сервер. Для переключения нужны три сервера. Остальные участники могут подключаться как обычно.</p>
        <p>Попросите друга нажать «Предложить свой сервер» и разрешите в Tailscale подключение всех участников к TCP 47831 на резерве. Третий сервер подтверждает переключение автоматически, без ключей.</p>
        {voters.length >= 2 && candidates.length > 0 ? <>
          <div className="telegram-fields">
            <label>Резервный сервер<select name="backupId" required value={backup} onChange={e => setBackup(e.target.value)}>
              <option value="">Выберите участника</option>
              {candidates.map(m => <option key={m.telegramId} value={m.telegramId}>{m.telegramId}</option>)}
            </select></label>
            <label>Подтверждение переключения<select name="witnessId" key={backup} required>
              {voters.filter(m => String(m.telegramId) !== backup).map(m => <option key={m.telegramId} value={m.telegramId}>{m.telegramId}</option>)}
            </select></label>
          </div>
          <label className="team-check"><input type="checkbox" name="trust" required /> Разрешаю передать резервному серверу токен Telegram и ключ Linear команды</label>
        </> : <p>Ожидаем двух подключённых участников и предложение резерва.</p>}
      </>)}
      {form === 'join' && <label>Приглашение от создателя команды
        <input name="invitation" type="password" placeholder="AIW1.…" required autoComplete="off" autoFocus />
      </label>}
      {form === 'create' && <>
        <p>Создайте отдельного бота в <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a>. Разрешите добавление в группы (/setjoingroups → Enable) и выключите Group Privacy (/setprivacy → Disable).</p>
        <label>Токен нового бота<input name="botToken" type="password" required autoComplete="off" /></label>
        <div className="telegram-fields">
          <label>Код команды Linear<input name="teamKey" placeholder="Префикс номера задачи" required autoCapitalize="characters" spellCheck={false} autoComplete="off" /></label>
          <label>Проект, если нужен<input name="project" placeholder="Точное название" /></label>
        </div>
        <label>Ключ API Linear<input name="apiKey" type="password" autoComplete="off" spellCheck={false} required /></label>
        <p>Код команды — часть номера задачи до дефиса. Создайте <a href="https://linear.app/settings/account/security" target="_blank" rel="noopener noreferrer">ключ Linear</a> с правами чтения и создания задач для этой команды.</p>
      </>}
      {form === 'tailscale' && <>
        <p>В <a href="https://console.tailscale.com/admin/settings/trust-credentials" target="_blank" rel="noreferrer">панели Tailscale</a> создайте OAuth-клиент для сети команды. Выберите только Auth Keys → Write и один тег для серверов участников. Разрешите этому тегу доступ только к порту TCP 47831 на сервере создателя.</p>
        <p>AI-web сохранит секрет на этом сервере. На каждое приглашение он выпустит отдельный ключ с предварительным одобрением устройства на 10 минут.</p>
        <div className="telegram-fields">
          <label>Client ID<input name="clientId" required spellCheck={false} autoComplete="off" /></label>
          <label>Тег участников<input name="tag" defaultValue={auto ?? 'tag:ai-web-member'} required spellCheck={false} autoCapitalize="none" /></label>
        </div>
        <label>Client secret<input name="clientSecret" type="password" placeholder="tskey-client-…" required autoComplete="new-password" /></label>
        {auto && <button className="link-btn" type="button" disabled={busy} onClick={() => open('manual')}>Отключить автовыпуск</button>}
      </>}
      {form === 'manual' && <p>Удалить секрет OAuth с этого сервера? Для следующих приглашений понадобится одноразовый ключ из Tailscale. Сам OAuth-клиент останется в панели Tailscale.</p>}
      {(form === 'manual' || form === 'tailscale' || form === 'leave') && pending.some(t => t.automatic) &&
        <p>AI-web отменит действующие автоматические приглашения и запросит отзыв их ключей.</p>}
      {form === 'invite' && <>
        <p>Попросите друга отправить /start в личку @{status?.username}, чтобы узнать свой Telegram ID.</p>
        <label>Telegram ID друга<input name="telegramId" inputMode="numeric" pattern="[1-9][0-9]*" required /></label>
      </>}
      {form === 'invite' && (auto
        ? <p>AI-web выпустит одноразовый ключ с тегом {auto}. Код действует 10 минут. Отправьте его только другу.</p>
        : <button className="link-btn" type="button" disabled={busy} onClick={() => open('tailscale')}>Настроить автоматический выпуск ключей</button>)}
      {form === 'create' && <>
        {!manualKey && <>
          <input type="hidden" name="network" value="browser" />
          <p>После создания команды войдите в Tailscale через браузер. Выберите отдельную сеть для команды. Ключ для этого сервера не потребуется.</p>
        </>}
        <button type="button" className="link-btn" disabled={busy} onClick={() => setManualKey(!manualKey)}>
          {manualKey ? 'Войти через браузер' : 'У меня уже есть одноразовый ключ'}
        </button>
      </>}
      {((form === 'create' && manualKey) || (form === 'invite' && !auto)) && <>
        <p>В <a href="https://login.tailscale.com/admin/settings/keys" target="_blank" rel="noreferrer">Tailscale</a> выпустите отдельный ключ для {form === 'invite' ? 'друга' : 'этого сервера'}. Используйте изолированную сеть команды и выключите Reusable и Ephemeral. Если включено одобрение устройств, выберите Pre-approved.</p>
        <label>Одноразовый ключ Tailscale<input name="key" type="password" placeholder="tskey-auth-…" required autoComplete="off" /></label>
        {form === 'invite' && <p>Приглашение работает 10 минут. Неиспользованный ключ нужно отдельно отозвать в Tailscale.</p>}
      </>}
      {(form === 'engine' || form === 'create' || form === 'join') && <>
        <label>Агент для задач Linear<select name="engine" defaultValue={status?.engine ?? 'claude'}>
          {Object.entries(engines).map(([k, v]) => <option value={k} key={k}>{v}</option>)}
        </select></label>
        <p>Этот агент готовит задачи по вашим командам в Telegram. Модель и уровень усилия можно выбрать через /model в боте. При смене агента они сбросятся.</p>
        {form === 'engine' ? <label className="team-check"><input type="checkbox" name="enabled" defaultChecked={status?.enabled} /> Разрешить создание задач из группы</label> :
          <p>{form === 'join' ? 'Подключайтесь только к доверенной команде. Создатель и владелец резервного сервера смогут передавать вашему агенту запросы от вашего имени. Репозитории команды с Git-ссылкой автоматически склонируются в папку проектов команды.' : 'До настройки резерва ваш сервер должен оставаться в сети. Предупредите участников о сохранении обсуждения и передаче его модели.'} AI-web установит отдельный Tailscale на Linux. На каждом сервере хранится до 100 сообщений темы за сутки. Чат агента с обсуждением останется в вашей истории. Чаты общего проекта автоматически видны всем участникам.</p>}
      </>}
      {form === 'cancel' && <p>Отозвать приглашение для {id}? {pending.find(t => t.ref === cancelRef)?.automatic
        ? 'AI-web запросит отзыв ключа в Tailscale.' : 'Если ключ выпущен вручную, отзовите его в Tailscale.'} Если устройство уже вошло в сеть, удалите его в панели Tailscale.</p>}
      {form === 'revoke' && <p>Отозвать доступ для {id}? Также удалите устройство или неиспользованный ключ в Tailscale.</p>}
      {form === 'leave' && <p>{host ? 'Отключить бота для всех и удалить настройки и все чаты общего проекта?' : 'Отключиться от команды? Для повторного входа попросите владельца отозвать старую привязку.'} Временная история на этом сервере удалится. Чаты агентов и задачи сохранятся.</p>}
      <div className="settings-actions">
        <button disabled={busy || (form === 'failover' && !plan && (!backup || voters.length < 2))} className={'btn ' + (form === 'leave' || form === 'revoke' || form === 'cancel' || form === 'manual' ? 'btn-danger' : 'btn-primary')}>
          {busy && <span className="spinner" />}{form === 'failover' && plan ? 'Отключить резерв' : labels[form]}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => open()}>Отмена</button>
      </div>
      {busy && (form === 'create' || form === 'join') && <p role="status">Подключаем Tailscale. Первая установка может занять пару минут.</p>}
    </form>}
    {issue && <p className="settings-account-error" role="alert">{issue}</p>}
  </article>;
}
