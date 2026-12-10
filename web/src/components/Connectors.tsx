import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import { GoogleConnectors } from './GoogleConnectors';
import { LoginBrowser } from './LoginBrowser';
import { IconChevron, IconPlus, IconReset, IconTrash } from './icons';
import './Connectors.css';

type Auth = 'oauth' | 'bearer' | 'none';
interface Connector {
  id: string;
  name: string;
  url: string;
  auth: Auth;
  connected: boolean;
  tools: { name: string; description: string; enabled: boolean }[];
}
const endpoint = '/api/connectors';
const labels: Record<Auth, string> = { oauth: 'OAuth', bearer: 'Токен Bearer', none: 'Без авторизации' };

const presets = {
  custom: { name: '', url: '', auth: 'oauth' },
  notion: { name: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth' },
  github: { name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', auth: 'bearer' },
} as const;

function AddConnector({ onAdded, onCancel }: { onAdded: (id: string) => void; onCancel: () => void }) {
  const [preset, setPreset] = useState<keyof typeof presets>('custom');
  const [auth, setAuth] = useState<Auth>('oauth');
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const fields = new FormData(e.currentTarget);
    const value = (key: string) => String(fields.get(key) ?? '').trim();
    const address = value('url');
    setError('');
    try {
      const url = new URL(address);
      if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(address)) throw new Error();
    } catch { setError('Укажите публичный HTTPS-адрес MCP без логина, пароля, параметров и фрагмента.'); return; }
    setBusy(true);
    try {
      const result = await api.post<{ id: string }>(endpoint, {
        name: value('name'), url: address, auth,
        ...(auth === 'bearer' ? { token: value('token') } : {}),
        ...(auth === 'oauth' && manual ? { clientId: value('clientId'), clientSecret: value('clientSecret') } : {}),
      });
      onAdded(result.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <form className="card connector-form" autoComplete="off" onSubmit={create}>
    <strong>Новый MCP-сервер</strong>
    <label>Сервис<select value={preset} disabled={busy} onChange={e => {
      const key = e.target.value as keyof typeof presets;
      setPreset(key); setAuth(presets[key].auth); setManual(false); setError('');
    }}>
      <option value="custom">Свой адрес MCP</option>
      <option value="notion">Notion</option>
      <option value="github">GitHub</option>
    </select></label>
    <label>Название<input key={preset + '-name'} defaultValue={presets[preset].name} name="name" placeholder="Название сервиса" required maxLength={80} /></label>
    <label>Адрес MCP<input key={preset} readOnly={preset !== 'custom'} defaultValue={presets[preset].url} name="url" type="url" placeholder="https://example.com/mcp" autoCapitalize="none" spellCheck={false} required maxLength={2048} /></label>
    <label>Авторизация<select disabled={preset !== 'custom'} value={auth} onChange={e => setAuth(e.target.value as Auth)}>
      {(['oauth', 'bearer', 'none'] as const).map(a => <option key={a} value={a}>{labels[a]}</option>)}
    </select></label>
    {preset === 'github' && <p>Используйте персональный токен GitHub (PAT) с минимальными правами для нужных репозиториев.</p>}
    {auth === 'bearer' && <label>Токен без префикса Bearer<input key={preset} type="password" name="token" autoComplete="off" required maxLength={8192} /></label>}
    {auth === 'oauth' && <>
      <p>После добавления нажмите «Войти на VPS». AI-web попробует зарегистрировать клиент автоматически.</p>
      <label className="connector-check"><input type="checkbox" checked={manual} onChange={e => setManual(e.target.checked)} /> Указать свой OAuth-клиент</label>
      {manual && <>
        <p>Нужен клиент для настольного приложения с возвратом на <code>http://127.0.0.1:&lt;порт&gt;/oauth/callback</code>. Порт выбирается при входе.</p>
        <label>Client ID<input name="clientId" required maxLength={2048} autoCapitalize="none" spellCheck={false} /></label>
        <label>Client Secret (если выдан)<input type="password" name="clientSecret" autoComplete="off" maxLength={2048} /></label>
      </>}
    </>}
    <p>Проверьте адрес сервера в документации сервиса. Новые инструменты выключены, пока вы их не выберете.</p>
    {error && <span role="alert" className="settings-account-error">{error}</span>}
    <div className="connector-actions"><button className="btn btn-primary" disabled={busy}>{busy ? 'Добавляем…' : 'Добавить сервер'}</button>
      <button className="btn" type="button" disabled={busy} onClick={onCancel}>Отмена</button></div>
  </form>;
}

function ConnectorRow({ item, expanded, reload }: { item: Connector; expanded: boolean; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(expanded);
  const [login, setLogin] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState<Set<string>>();
  const enabled = item.tools.filter(tool => tool.enabled).map(tool => tool.name);
  const selected = draft ?? new Set(enabled);
  const changed = enabled.length !== selected.size || enabled.some(name => !selected.has(name));
  const filter = search.trim().toLowerCase();
  const visible = item.tools.filter(t => (t.name + ' ' + t.description).toLowerCase().includes(filter));
  async function update(action: 'refresh' | 'remove' | 'tools') {
    setBusy(true);
    setError('');
    try {
      await api.post(endpoint + '/' + encodeURIComponent(item.id) + '/' + action, action === 'tools' ? { enabled: [...selected] } : {});
      setDraft(undefined);
      setConfirm(false);
      await reload();
      toast(action === 'remove' ? 'Коннектор удалён' : action === 'tools' ? 'Доступ к инструментам обновлён' : 'Список инструментов обновлён', 'ok');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="card connector-row">
    <button className="connector-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="settings-account-copy"><strong>{item.name}</strong>
        <span className="settings-account-state">{item.connected && <span className="dot dot-ok" />}
          {item.connected ? `Включено ${enabled.length} из ${item.tools.length}` : item.auth === 'oauth' ? 'Нужен вход' : 'Нет подключения'} · {labels[item.auth]}
        </span>
      </span>
      <IconChevron size={18} />
    </button>
    {open && <div className="connector-body">
      <code>{item.url}</code>
      <div className="connector-actions">
        {item.auth === 'oauth' && <button className={item.connected ? 'btn' : 'btn btn-primary'} disabled={busy || changed} onClick={() => setLogin(true)}>{item.connected ? 'Войти заново' : 'Войти на VPS'}</button>}
        {(item.connected || item.auth !== 'oauth') && <button className="btn" disabled={busy || changed} onClick={() => void update('refresh')}><IconReset size={15} />Обновить инструменты</button>}
        <button className="link-btn" disabled={busy} onClick={() => setConfirm(true)}><IconTrash size={15} />Удалить</button>
      </div>
      {confirm && <div className="settings-account-confirm"><span>Удалить «{item.name}» и его настройки с VPS для всех чатов?</span>
        <button className="btn btn-danger" disabled={busy} onClick={() => void update('remove')}>Удалить коннектор</button>
        <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Отмена</button>
      </div>}
      {item.connected && (item.tools.length ? <>
        <strong>Доступные чатам инструменты</strong>
        {item.tools.length > 6 && <input type="search" aria-label="Поиск инструментов" placeholder="Найти инструмент" value={search} onChange={e => setSearch(e.target.value)} />}
        <div className="connector-tools">
          {visible.map(tool => <label key={tool.name} className="connector-check">
            <input type="checkbox" disabled={busy} checked={selected.has(tool.name)} onChange={e => {
              const next = new Set(selected);
              if (e.target.checked) next.add(tool.name); else next.delete(tool.name);
              setDraft(next);
            }} />
            <span><code>{tool.name}</code>{tool.description && <span>{tool.description}</span>}</span>
          </label>)}
          {!visible.length && <p>Ничего не найдено</p>}
        </div>
        {changed && <div className="connector-actions"><button className="btn btn-primary" disabled={busy} onClick={() => void update('tools')}>Сохранить выбор ({selected.size})</button>
          <button className="btn" disabled={busy} onClick={() => setDraft(undefined)}>Отмена</button>
        </div>}
      </> : <p>Сервер не вернул инструменты. Проверьте права и обновите список.</p>)}
      {error && <span role="alert" className="settings-account-error">{error}</span>}
    </div>}
    {login && <LoginBrowser provider="connector" connectorId={item.id} connectorName={item.name}
      onClose={() => { setLogin(false); void reload(); }}
      onSuccess={() => { setLogin(false); setError(''); setDraft(undefined); void reload(); toast('Вход выполнен. Выберите инструменты для чатов.', 'ok'); }} />}
  </div>;
}

export function Connectors() {
  const [items, setItems] = useState<Connector[]>([]);
  const [adding, setAdding] = useState(false);
  const [latest, setLatest] = useState('');
  const [error, setError] = useState('');
  const request = useRef<AbortController>();
  const reload = useCallback(async () => {
    request.current?.abort();
    const { signal } = request.current = new AbortController();
    setError('');
    try {
      const result = await api.get<{ connectors: Connector[] }>(endpoint, signal);
      if (!signal.aborted) setItems(result.connectors);
    } catch (e) { if (!signal.aborted) setError((e as Error).message); }
  }, []);
  useEffect(() => { void reload(); return () => request.current?.abort(); }, [reload]);
  return <section className="settings-section" aria-labelledby="connectors-title">
    <h3 id="connectors-title">Коннекторы</h3>
    <p className="settings-description">Подключения общие для Claude, Codex и Gemini на VPS. В открытых чатах изменения применятся после текущего ответа. Локальный Codex на Mac эти подключения не использует.</p>
    <GoogleConnectors />
    {items.map(item => <ConnectorRow key={item.id} item={item} expanded={item.id === latest} reload={reload} />)}
    {error && <p role="alert" className="settings-account-error">{error} <button className="link-btn" onClick={() => void reload()}>Повторить</button></p>}
    {adding ? <AddConnector onCancel={() => setAdding(false)} onAdded={id => { setAdding(false); setLatest(id); void reload(); }} />
      : <div className="connector-actions"><button className="btn connector-add" onClick={() => setAdding(true)}><IconPlus size={17} />Добавить MCP-сервер</button><span className="footnote">Notion, GitHub или свой адрес</span></div>}
  </section>;
}
