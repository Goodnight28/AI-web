import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Appearance, Section, Settings, Snapshot, Theme } from '../src/types.ts';
import type { LocalMcpConfig } from '../../server/src/computer/mcp.ts';
import { DESKTOP_MCP_ID } from '../src/desktop-config.ts';
import { groupMcps } from '../../server/src/computer/mcp-config.ts';
import { Icon } from './Icon';
import { Button } from './Button';
import { MobileSetup, ServerSetup, SiteForm } from './ServerSetup';
import './style.css';

const bridge = window.computer;
const plural = (n: number, words: string[]) => words[n % 10 === 1 && n % 100 !== 11 ? 0 : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 1 : 2];
function comparable(settings: Settings) { const { appearance: _appearance, desktopControl: _control, webUrl: _site, autoCheckUpdates: _updates, mcps, ...value } = settings; return JSON.stringify({ ...value, mcps: mcps.filter((mcp) => mcp.id !== DESKTOP_MCP_ID) }); }
function Toggle({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  return <label className="switch" title={label}><input type="checkbox" role="switch" aria-label={label} checked={checked} onChange={(e) => onChange(e.target.checked)} disabled={disabled} /><span /></label>;
}
function Modal({ title, description, onClose, children }: { title: string; description: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} aria-label={title} onCancel={onClose} onClick={(e) => {
    if (e.target !== e.currentTarget) return;
    const box = e.currentTarget.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) onClose();
  }}><h2>{title}</h2><p>{description}</p>{children}</dialog>;
}
function Empty({ icon, title, children, action }: { icon: string; title: string; children: ReactNode; action: ReactNode }) {
  return <div className="empty-state"><Icon name={icon} /><h2>{title}</h2><p>{children}</p>{action}</div>;
}
function SettingsRow({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  return <div className="settings-row"><div className="appearance-copy"><h3>{title}</h3><p>{description}</p></div>{children}</div>;
}
function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [draft, setDraft] = useState<Settings>();
  const [showVpsSetup, setShowVpsSetup] = useState(false);
  const [profiles, setProfiles] = useState<string[]>([]);
  const [section, setSection] = useState<Section>('overview');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState<'server' | 'name' | 'mcp' | 'notes' | null>(null);
  const [notesPayload, setNotesPayload] = useState<{ version: string; notes: string; dismissOnClose?: boolean } | null>(null);
  const dirtyRef = useRef(false);
  const snapshotRef = useRef<Snapshot>();
  const content = useRef<HTMLElement>(null);
  const dirty = Boolean(draft && snapshot && comparable(draft) !== comparable(snapshot.settings));
  dirtyRef.current = dirty;
  function receive(value: Snapshot, reset = false) {
    snapshotRef.current = value;
    document.documentElement.dataset.theme = value.resolvedTheme;
    setSnapshot(value);
    const keepDraft = !reset && dirtyRef.current;
    setDraft((current) => current && keepDraft ? { ...current, appearance: value.settings.appearance, webUrl: value.settings.webUrl, autoCheckUpdates: value.settings.autoCheckUpdates, desktopControl: value.settings.desktopControl, mcps: [...current.mcps.filter((mcp) => mcp.id !== DESKTOP_MCP_ID), ...value.settings.mcps.filter((mcp) => mcp.id === DESKTOP_MCP_ID)] } : value.settings);
  }
  useEffect(() => {
    let active = true;
    bridge.state().then((value) => { if (active) receive(value, true); }).catch((problem: Error) => setError(problem.message));
    bridge.profiles().then(setProfiles).catch(() => {});
    const stopState = bridge.onState((value) => { if (active) receive(value); });
    const stopNavigate = bridge.onNavigate(setSection);
    return () => { active = false; stopState(); stopNavigate(); };
  }, []);
  useLayoutEffect(() => { content.current?.scrollTo(0, 0); }, [section]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 3000); return () => clearTimeout(timer); }, [notice]);
  async function run(kind: string, action: () => Promise<Snapshot>, reset = false) {
    setBusy(kind); setError('');
    try { const next = await action(); receive(next, reset); return next; }
    catch (problem) { setError((problem as Error).message); throw problem; }
    finally { setBusy(''); }
  }
  const safely = (promise: Promise<unknown>) => { void promise.catch(() => {}); };
  if (!snapshot || !draft) return <div className="boot-screen" role="status"><Icon name="connect" /><p>{error || 'Открываем Connect…'}</p></div>;
  const patch = (value: Partial<Settings>) => { setNotice(''); setDraft((current) => current ? { ...current, ...value } : current); };
  const preferences = (value: Partial<Appearance>) => {
    setSnapshot((current) => current ? { ...current, settings: { ...current.settings, appearance: { ...current.settings.appearance, ...value } } } : current);
    safely(run('appearance', () => bridge.preferences(value)));
  };
  const commit = (patch: Partial<Settings> = {}) => run('save', () => bridge.save({ ...draft, ...patch }), true);
  async function addRoot() {
    const oldIds = new Set(snapshotRef.current!.settings.roots.map((item) => item.id));
    const next = await run('folder', bridge.addRoot);
    setDraft((current) => current ? { ...current, roots: [...current.roots, ...next.settings.roots.filter((item) => !oldIds.has(item.id) && !current.roots.some((root) => root.id === item.id))] } : next.settings);
  }
  async function discover() {
    const oldIds = new Set(snapshotRef.current!.settings.mcps.map((item) => item.id));
    const next = await run('discover', bridge.discover);
    setDraft((current) => current ? { ...current, mcps: [...current.mcps, ...next.settings.mcps.filter((item) => !oldIds.has(item.id) && !current.mcps.some((server) => server.id === item.id))] } : next.settings);
    setNotice('Поиск завершён. Новые MCP добавлены выключенными.');
  }
  async function reconnect(id: string, name: string) {
    const next = await run('reconnect:' + id, () => bridge.mcpReconnect(id));
    if (!next.manifest.mcps.find((item) => item.id === id)?.error) setNotice(name + ' переподключён.');
  }
  async function openSite(url: string) {
    receive(await bridge.site(url));
    if (snapshotRef.current?.workspace !== 'chat') receive(await bridge.workspace('chat'));
    setShowVpsSetup(false);
  }
  async function connectionAction() {
    if (!snapshot!.settings.host) { setModal('server'); return; }
    await run('connection', snapshot!.connectionWanted ? bridge.disconnect : bridge.connect);
  }
  const connected = snapshot.state === 'Подключён';
  const inAccounts = snapshot.workspace === 'preferences' && snapshot.preferencesPage === 'accounts';
  const connecting = snapshot.state === 'Подключаемся…';
  const groups = groupMcps(draft.mcps);
  const externalMcps = groups.filter((group) => group.config.id !== DESKTOP_MCP_ID);
  const desktopEnabled = Boolean(snapshot.settings.mcps.find((item) => item.id === DESKTOP_MCP_ID)?.enabled);
  const inputEnabled = snapshot.settings.desktopControl.input;
  const screenGranted = snapshot.desktop.screen === 'granted';
  const inputGranted = snapshot.desktop.accessibility && snapshot.desktop.postEvents;
  const control = (patch: { enabled?: boolean; input?: boolean }) => safely(run('desktop', () => bridge.desktopControl(patch)));
  const permission = (kind: 'screen' | 'input' | 'refresh') => safely(run('permission', () => bridge.desktopPermission(kind)));
  const readyMcps = groups.filter((group) => group.config.enabled);
  const toolCount = readyMcps.reduce((sum, group) => {
    const status = snapshot.manifest.mcps.find((server) => group.members.some((item) => item.id === server.id));
    return sum + (status?.enabled && !status.error ? status.tools.length : 0);
  }, 0);
  const enabled = Boolean(busy && busy !== 'appearance');
  const savedHost = snapshot.settings.host;
  const ready = draft.roots.length > 0 || toolCount > 0;
  const headline = connected ? ready ? 'Всё готово к работе' : 'Выберите папки или MCP' : connecting ? 'Подключаем ваш Mac' : savedHost ? 'Доступ приостановлен' : 'Подключите этот Mac';
  const subtitle = connected ? ready ? 'Ваш Mac доступен в чатах AI-web.' : 'Добавьте папку для проекта на Mac или включите MCP для чата на VPS.' : connecting ? 'Устанавливаем защищённое соединение с AI-web.' : savedHost ? snapshot.connectionWanted ? 'Соединение потеряно. Connect повторяет подключение.' : 'Подключитесь, чтобы продолжить работу в чатах.' : 'Настройте сервер, затем выберите папки и локальные MCP.';
  const status = connected ? 'Подключено' : connecting ? 'Подключаемся' : snapshot.connectionWanted ? 'Повторяем подключение' : 'Не подключено';
  const nav = [
    { id: 'overview', name: 'Подключение', icon: 'link' },
    { id: 'folders', name: 'Папки', icon: 'folder', count: draft.roots.length },
    { id: 'mcps', name: 'MCP', icon: 'cube', count: readyMcps.length },
  ] as const;
  const saveBar = dirty && <div className="save-bar visible"><span>Есть несохранённые изменения</span><div><Button className="quiet" disabled={enabled} onClick={() => setDraft(snapshot.settings)}>Отменить</Button><Button className="primary" disabled={enabled} onClick={() => safely(commit().then(() => setNotice('Изменения сохранены. Доступ обновлён в AI-web.')))}>{busy === 'save' ? 'Проверяем…' : 'Сохранить'}</Button></div></div>;
  return <div className={'app-shell' + (connected ? '' : ' is-offline')}>
    <header className="titlebar"><span>AI-web</span></header>
    <div className="desktop-nav" aria-label="Разделы AI-web">
      <div>{([['chat','Чаты'],['mac','Этот Mac'],['preferences','Настройки']] as const).map(([value,label])=><button type="button" key={value} className={snapshot.workspace===value?'active':''} onClick={()=>safely(run('workspace',()=>bridge.workspace(value)))}>{value==='chat'&&<Icon name="chat" />}{label}</button>)}</div>
      <span className="desktop-device" title={snapshot.settings.name}><span className={'dot '+(connected?'online':'')} />{snapshot.state}</span>
      {snapshot.update.whatsNew&&<Button className="quiet" onClick={()=>{setNotesPayload({version:snapshot.update.whatsNew!.version,notes:snapshot.update.whatsNew!.notes,dismissOnClose:true});setModal('notes');}}>Что нового · {snapshot.update.whatsNew.version}</Button>}
      {snapshot.update.state==='error'&&<Button className="quiet" title={snapshot.update.error} onClick={()=>safely(run('workspace',()=>bridge.workspace('preferences')))}>Обновления</Button>}
      {snapshot.update.state==='available'&&<Button className="quiet" onClick={()=>safely(run('update',()=>bridge.update('download')))}>Скачать {snapshot.update.version}</Button>}
      {snapshot.update.state==='downloading'&&<span className="desktop-device">Обновление · {snapshot.update.progress}%</span>}
      {snapshot.update.state==='ready'&&<Button className="primary" onClick={()=>safely(run('update',()=>bridge.update('install')))}>Перезапустить и обновить</Button>}
    </div>
    {snapshot.workspace === 'preferences' && <nav className="preferences-nav" aria-label="Разделы настроек">{([['app', 'Приложение'], ['accounts', 'Аккаунты и доступ']] as const).map(([value, label]) => <Button key={value} className={snapshot.preferencesPage === value ? 'active' : 'quiet'} aria-current={snapshot.preferencesPage === value ? 'page' : undefined} onClick={() => safely(run('workspace', () => bridge.settingsPage(value)))}>{label}</Button>)}</nav>}
    {inAccounts && <main className="chat-placeholder account-placeholder">{snapshot.accounts?.state !== 'ready' && <div className="chat-empty"><Icon name="lock" /><h1>{snapshot.accounts?.state === 'error' ? 'Не удалось открыть аккаунты' : snapshot.settings.webUrl ? 'Открываем аккаунты и доступ' : 'Укажите сайт AI-web'}</h1><p>{snapshot.accounts?.error || 'Аккаунты Claude, Codex и Gemini, компьютеры и активные устройства.'}</p>{snapshot.accounts?.state === 'error' && <Button onClick={() => safely(run('workspace', () => bridge.settingsPage('accounts')))}>Повторить</Button>}{!snapshot.settings.webUrl && <Button onClick={() => safely(run('workspace', () => bridge.settingsPage('app')))}>Настроить адрес</Button>}</div>}</main>}
    {snapshot.workspace==='chat'&&<main className="chat-placeholder">
      {snapshot.chat.browserLogin?<div className="chat-empty browser-login" aria-live="polite"><Icon name="lock" /><h1>{snapshot.chat.browserLogin.state==='error'?'Не удалось войти':snapshot.chat.browserLogin.state==='starting'?'Открываем браузер':'Завершите вход в браузере'}</h1>
        {snapshot.chat.browserLogin.state==='error'?<><p role="alert">{snapshot.chat.browserLogin.error}</p><Button className="primary" onClick={()=>safely(run('browser-login',()=>bridge.browserLogin('start')))}>Начать заново</Button></>:<><p>Войдите на сайте AI-web и подтвердите запрос с этим кодом.</p>{snapshot.chat.browserLogin.code&&<strong className="login-match-code" aria-label="Код подтверждения">{snapshot.chat.browserLogin.code}</strong>}<p>{snapshot.chat.browserLogin.name}<br />{snapshot.settings.webUrl}</p>{snapshot.chat.browserLogin.state==='waiting'&&<Button className="primary" onClick={()=>safely(run('browser-login',()=>bridge.browserLogin('open')))}>Открыть браузер ещё раз</Button>}</>}
        <Button className="quiet" onClick={()=>safely(run('browser-login',()=>bridge.browserLogin('cancel')))}>Отмена</Button>
      </div>:snapshot.chat.state==='setup'?<ServerSetup state={snapshot.vps} receive={receive} openSite={openSite} />:snapshot.chat.state==='loading'?<div className="chat-empty"><Icon name="chat" /><h1>Открываем чаты</h1><p>{snapshot.settings.webUrl}</p></div>:snapshot.chat.state==='error'?<div className="chat-empty"><Icon name="link" /><h1>Сайт AI-web недоступен</h1><p>{snapshot.chat.error}</p><Button className="primary" onClick={()=>safely(run('site',bridge.chatReload))}>Повторить</Button><Button className="quiet" onClick={()=>safely(run('workspace',()=>bridge.workspace('preferences')))}>Настроить адрес</Button></div>:null}
    </main>}
    <div className="local-workspace" hidden={snapshot.workspace==='chat' || inAccounts}>
    <div className={'settings-layout'+(snapshot.workspace==='preferences'?' preferences-layout':'')}>
      <aside className="side-nav"><div className="app-brand"><Icon name="connect" />Этот Mac</div><p className="nav-caption">ЭТОТ КОМПЬЮТЕР</p>
        <nav className="nav-items" aria-label="Разделы">{nav.map((item) => <button key={item.id} type="button" className={section === item.id ? 'active' : ''} aria-current={section === item.id ? 'page' : undefined} onClick={() => setSection(item.id)}><Icon name={item.icon} />{item.name}{'count' in item && <span className="nav-badge" aria-hidden="true">{item.count}</span>}</button>)}</nav>
        <div className="side-bottom"><div className="device-name" title={snapshot.settings.name}><Icon name="mac" /><span className="ellipsis">{snapshot.settings.name}</span></div><p>AI-web · {snapshot.version}</p></div>
      </aside>
      <main className="settings-content" ref={content}>
        {(error || snapshot.error) && <div className="error-banner" role="alert"><div><strong>{error ? 'Не удалось выполнить действие' : 'Проблема с подключением'}</strong><p>{error || snapshot.error}</p></div>{error && <Button className="quiet icon-button" icon="close" aria-label="Закрыть сообщение об ошибке" onClick={() => setError('')} />}</div>}
        {section === 'overview' && <section className="page active" aria-label="Подключение"><div className="page-heading"><div><h1>{headline}</h1><p>{subtitle}</p></div></div>
          <div className="connection-card"><div className="connection-top"><span><Icon name="lock" />Защищённое соединение</span><span role="status" className={'pill status-label ' + (connected ? 'success' : 'neutral')}><span className={connecting ? 'small-spinner' : 'dot'} />{status}</span></div>
            <div className="connection-graph"><div className="connection-node"><span className="node-icon"><Icon name="mac" /></span><div className="device-copy"><strong title={snapshot.settings.name}>{snapshot.settings.name}</strong><span>Этот компьютер</span></div></div><div className="connection-wire" /><span className="bridge-lock"><Icon name="lock" /></span><div className="connection-wire" /><div className="connection-node"><span className="node-icon cloud"><Icon name="server" /></span><div className="device-copy"><strong>AI-web</strong><span title={savedHost}>{savedHost || 'Сервер не выбран'}</span></div></div></div>
            <div className="connection-bottom"><span className="mono secondary">{savedHost ? <>{savedHost}<span className="muted"> / {snapshot.settings.sshUser || 'из SSH-профиля'}</span></> : 'Настройте подключение к VPS'}</span><Button icon="gear" className={savedHost ? 'quiet' : 'primary'} disabled={enabled} onClick={() => setModal('server')}>{savedHost ? 'Настроить' : 'Подключить'}</Button></div>
          </div>
          <div className="split-summary"><button className="summary-tile" onClick={() => setSection('folders')}><span className="tile-title">Папки проектов<Icon name="folder" /></span><span className="tile-number">{draft.roots.length}<span>{plural(draft.roots.length, ['доступна для работы', 'доступны для работы', 'доступны для работы'])}</span></span></button><button className="summary-tile" onClick={() => setSection('mcps')}><span className="tile-title">Локальные MCP<Icon name="cube" /></span><span className="tile-number">{readyMcps.length}</span><span className="helper">{plural(readyMcps.length, ['подключение', 'подключения', 'подключений'])} · {toolCount} {plural(toolCount, ['инструмент', 'инструмента', 'инструментов'])}</span></button></div>
          <div className="capability group"><SettingsRow title="Выполнение команд" description="Обычные права пользователя Mac. Подтверждения задаются режимом чата."><Toggle label="Разрешить команды" checked={draft.commands} onChange={(commands) => patch({ commands })} disabled={enabled} /></SettingsRow></div>
          <div className="next-step"><Icon name="arrow" /><span>Откройте новый чат в AI-web и выберите<br />этот Mac в поле «Компьютер».</span></div>
        </section>}
        {section === 'folders' && <section className="page active" aria-label="Папки проектов"><div className="page-heading"><div><h1>Папки проектов</h1><p>Только эти папки доступны файловым инструментам.</p></div></div>
          <div className="group">{draft.roots.length ? draft.roots.map((root) => <div className="resource-row" key={root.id}><span className="resource-icon folder"><Icon name="folder" /></span><div className="resource-copy"><strong>{root.name}</strong><span className="mono" title={root.path}>{root.path}</span></div><span className="pill neutral folder-access">Чтение и запись</span><Button icon="external" className="quiet icon-button" aria-label={'Показать в Finder папку ' + root.name} disabled={enabled || !snapshot.settings.roots.some((item) => item.id === root.id)} onClick={() => { void bridge.openRoot(root.id).catch((problem: Error) => setError(problem.message)); }} /><Button icon="close" className="quiet icon-button" aria-label={'Убрать папку ' + root.name} disabled={enabled} onClick={() => patch({ roots: draft.roots.filter((item) => item.id !== root.id) })} /></div>) : <Empty icon="folder" title="Выберите первый проект" action={<Button icon="plus" disabled={enabled} onClick={() => safely(addRoot())}>Добавить папку</Button>}>Вы решаете, к каким локальным файлам будут обращаться чаты.</Empty>}</div>
          {draft.roots.length > 0 && <div className="section-heading"><Button icon="plus" disabled={enabled} onClick={() => safely(addRoot())}>{busy === 'folder' ? 'Выбираем папку…' : 'Добавить папку'}</Button></div>}
          <p className="helper section-helper">Папки ограничивают файловые инструменты. Команды и сторонние MCP работают с правами пользователя Mac.</p>
        </section>}
        {section === 'mcps' && <section className="page active" aria-label="Локальные MCP"><div className="page-heading"><div><h1>Локальные MCP</h1><p>Подключения вашего Mac. Каждый MCP может предоставлять много инструментов.</p></div></div>
          <div className="group desktop-settings" aria-label="Управление Mac">
            <SettingsRow title="Управление Mac" description="Встроенный MCP: экран, мышь и клавиатура этого компьютера."><Toggle label="Разрешить управление Mac" checked={desktopEnabled} disabled={busy === 'desktop'} onChange={(enabled) => control({ enabled })} /></SettingsRow>
            <SettingsRow title="Мышь и клавиатура" description="Выключите, чтобы оставить только просмотр экрана. Изменение действует сразу."><Toggle label="Разрешить мышь и клавиатуру" checked={inputEnabled} disabled={!desktopEnabled || busy === 'desktop'} onChange={(input) => control({ input })} /></SettingsRow>
            <div className="desktop-permissions">
              <div className="permission-row"><div><strong>Запись экрана</strong><span>{screenGranted ? 'Разрешено в macOS' : 'Нужно разрешение macOS'}</span></div><Button className="quiet" disabled={busy === 'permission'} onClick={() => permission('screen')}>{screenGranted ? 'Разрешено' : 'Разрешить экран'}</Button></div>
              <div className="permission-row"><div><strong>Универсальный доступ</strong><span>{inputGranted ? 'Разрешено в macOS' : 'Нужен для мыши и клавиатуры'}</span></div><Button className="quiet" disabled={busy === 'permission'} onClick={() => permission('input')}>{inputGranted ? 'Разрешено' : 'Разрешить ввод'}</Button></div>
              <div className="desktop-actions"><Button className="quiet" icon="refresh" disabled={busy === 'permission'} onClick={() => permission('refresh')}>Проверить разрешения</Button>{desktopEnabled && <Button className="quiet stop-control" onClick={() => control({ enabled: false, input: false })}>Остановить управление</Button>}</div>
              {snapshot.desktop.error && <p className="form-error" role="alert">{snapshot.desktop.error}</p>}
              <p className="helper">В системных настройках разрешите AI-web. После выдачи доступа macOS может попросить перезапустить приложение.</p>
            </div>
          </div>
          <p className="helper section-helper desktop-instruction">В чате выберите нужный Mac и включите его MCP «Управление Mac». Для быстрой остановки используйте значок Connect в строке меню.</p>
          <h2 className="appearance-section-title external-mcps-title">Другие MCP</h2>
          <div className="group">{externalMcps.length ? externalMcps.map((group) => {
            const mcp = group.config;
            const memberIds = group.members.map((item) => item.id);
            const source = group.sources.join(' · ');
            const status = snapshot.manifest.mcps.find((item) => memberIds.includes(item.id));
            const saved = snapshot.settings.mcps.find((item) => memberIds.includes(item.id) && item.enabled);
            const pending = mcp.enabled && (!saved?.enabled || !status);
            const name = mcp.name.toLowerCase();
            return <div className="mcp-item" key={mcp.id}><div className="resource-row"><span className={'resource-icon ' + (name.includes('blender') ? 'blender' : name.includes('pencil') ? 'pencil' : '')}><Icon name={name.includes('pencil') ? 'pen' : 'cube'} /></span><div className="resource-copy"><strong>{mcp.name}</strong><span title={source}>{source}</span></div><span className="row-meta">{!mcp.enabled ? 'Выключен' : pending ? 'После сохранения' : busy === 'save' ? 'Проверяем…' : busy === 'reconnect:' + mcp.id ? 'Переподключаем…' : status?.error ? 'Не отвечает' : `${status?.tools.length ?? 0} ${plural(status?.tools.length ?? 0, ['инструмент', 'инструмента', 'инструментов'])}`}</span><Toggle label={'Разрешить ' + mcp.name} checked={mcp.enabled} disabled={enabled} onChange={(value) => patch({ mcps: draft.mcps.map((item) => memberIds.includes(item.id) ? { ...item, enabled: value } : item) })} />{mcp.enabled && !pending && <Button className="quiet icon-button" icon="refresh" disabled={enabled} aria-label={'Переподключить MCP ' + mcp.name} title="Переподключить" onClick={() => safely(reconnect(mcp.id, mcp.name))} />}<Button className="quiet icon-button" icon="close" disabled={enabled} aria-label={'Убрать MCP ' + mcp.name} onClick={() => patch({ mcps: draft.mcps.filter((item) => !memberIds.includes(item.id)) })} /></div>{mcp.enabled && status?.error && <p className="mcp-error">{status.error}</p>}</div>;
          }) : <Empty icon="cube" title="Подключите ваши инструменты" action={<Button icon="refresh" disabled={enabled} onClick={() => safely(discover())}>Найти настройки</Button>}>Connect найдёт MCP в Claude Code, Claude Desktop, Codex и выбранных проектах.</Empty>}</div>
          <div className="section-heading">{externalMcps.length > 0 && <Button icon="refresh" disabled={enabled} onClick={() => safely(discover())}>{busy === 'discover' ? 'Ищем настройки…' : 'Найти настройки'}</Button>}<Button icon="plus" className="quiet" disabled={enabled} onClick={() => setModal('mcp')}>Добавить вручную</Button></div>
          <p className="helper">Ключи и настройки запуска остаются на Mac. Для настольных MCP откройте соответствующее приложение.</p>
        </section>}
        {section === 'preferences' && showVpsSetup && snapshot.workspace === 'preferences' &&
          <ServerSetup state={snapshot.vps} receive={receive} openSite={openSite} onClose={() => setShowVpsSetup(false)} />}
        {section === 'preferences' && !showVpsSetup && <section className="page active" aria-label="Настройки"><div className="page-heading"><div><h1>Настройки</h1><p>Чаты, внешний вид и работа AI-web на этом Mac.</p></div></div>
          <h2 className="appearance-section-title">Сайт AI-web</h2><div className="group site-settings"><SiteForm current={snapshot.settings.webUrl} submit={(url)=>run('site',()=>bridge.site(url))} /></div>
          {snapshot.settings.webUrl && <MobileSetup key={snapshot.settings.webUrl} site={snapshot.settings.webUrl} receive={receive} />}
          <div className="settings-vps"><Button icon="server" onClick={() => setShowVpsSetup(true)}>{snapshot.vps.phase === 'idle' ? 'Установить на свой VPS' : 'Открыть настройку VPS'}</Button></div>
          <h2 className="appearance-section-title">Обновления</h2><div className="group"><SettingsRow title="Автообновления" description="Проверка и фоновая загрузка новых версий AI-web из GitHub Releases."><Toggle label="Проверять обновления автоматически" checked={snapshot.settings.autoCheckUpdates} onChange={(value)=>safely(run('update',()=>bridge.autoUpdates(value)))} /></SettingsRow><div className="update-settings"><p>Установлена версия {snapshot.version}. {snapshot.update.state==='checking'?'Проверяем…':snapshot.update.state==='current'?'Установлена актуальная версия.':snapshot.update.state==='available'?'Доступна '+snapshot.update.version:snapshot.update.state==='downloading'?'Скачиваем: '+snapshot.update.progress+'%':snapshot.update.state==='ready'?'Обновление готово к установке.':snapshot.update.error??''}</p>{snapshot.update.summary&&<p className="update-notes-summary">{snapshot.update.summary}</p>}<div><Button disabled={snapshot.update.state==='checking'||snapshot.update.state==='downloading'} onClick={()=>safely(run('update',()=>bridge.update('check')))}>Проверить обновления</Button>{snapshot.update.state==='available'&&<Button className="primary" onClick={()=>safely(run('update',()=>bridge.update('download')))}>Скачать обновление</Button>}{snapshot.update.state==='ready'&&<Button className="primary" onClick={()=>safely(run('update',()=>bridge.update('install')))}>Перезапустить и обновить</Button>}{(snapshot.update.notes||snapshot.update.whatsNew)&&<Button className="quiet" onClick={()=>{const src=snapshot.update.notes?{version:snapshot.update.version||snapshot.version,notes:snapshot.update.notes,dismissOnClose:false}:{version:snapshot.update.whatsNew!.version,notes:snapshot.update.whatsNew!.notes,dismissOnClose:true};setNotesPayload(src);setModal('notes');}}>Что нового</Button>}</div></div></div>
          <h2 className="appearance-section-title">Внешний вид</h2><div className="group appearance-settings"><div className="appearance-theme"><h3>Тема</h3><fieldset className="theme-options"><legend>Тема оформления</legend>{([['light', 'sun', 'Светлая'], ['dark', 'moon', 'Тёмная'], ['system', 'mac', 'Как в macOS']] as const).map(([value, icon, label]) => <label className="theme-choice" key={value}><input type="radio" name="theme" value={value} checked={snapshot.settings.appearance.theme === value} onChange={() => preferences({ theme: value as Theme })} /><span><Icon name={icon} />{label}</span></label>)}</fieldset></div></div>
          <h2 className="appearance-section-title">Работа приложения</h2><div className="group"><SettingsRow title="Сворачивать в строку меню" description="Окно скрывается, подключение продолжает работать. Нажатие на значок вернёт окно."><Toggle label="Сворачивать в строку меню" checked={snapshot.settings.appearance.minimizeToMenu} onChange={(minimizeToMenu) => preferences({ minimizeToMenu })} /></SettingsRow><SettingsRow title="Запускать при входе" description="Подключаться к AI-web после входа в macOS."><Toggle label="Запускать при входе в macOS" checked={draft.login} onChange={(login) => patch({ login })} disabled={enabled} /></SettingsRow></div>
          <h2 className="appearance-section-title">Этот компьютер</h2><div className="group"><SettingsRow title="Имя компьютера" description={draft.name}><Button className="quiet" disabled={enabled} onClick={() => setModal('name')}>Изменить</Button></SettingsRow><SettingsRow title="Сервер AI-web" description={savedHost ? `${savedHost} · ${snapshot.settings.sshUser || 'из SSH-профиля'}` : 'Ещё не выбран'}><Button className="quiet" disabled={enabled} onClick={() => setModal('server')}>Настроить</Button></SettingsRow></div><div className="settings-meta"><Icon name="lock" />Секреты MCP хранятся только на этом компьютере.</div>
        </section>}
        {saveBar}
      </main>
    </div>
    <footer className="app-footer"><span><Icon name="lock" />Вы контролируете доступ к этому Mac</span><Button className="quiet" disabled={enabled} onClick={() => safely(connectionAction())}>{busy === 'connection' ? 'Подождите…' : snapshot.connectionWanted ? 'Приостановить' : savedHost ? 'Подключить' : 'Настроить'}</Button></footer>
    </div>
    {error && snapshot.workspace==='chat' && <div className="toast show" role="alert">{error}</div>}
    {notice && <div className="toast show" role="status">{notice}</div>}
    {modal === 'server' && <ServerDialog settings={draft} profiles={profiles} onClose={() => setModal(null)} onSubmit={async (patch) => {
      await run('connection', async () => { await bridge.save({ ...draft, ...patch }); return bridge.connect(); }, true);
      setModal(null);
    }} />}
    {modal === 'name' && <NameDialog name={draft.name} onClose={() => setModal(null)} onSubmit={async (name) => { await commit({ name }); setModal(null); }} />}
    {modal === 'mcp' && <McpDialog onClose={() => setModal(null)} onSubmit={async (mcp) => { await commit({ mcps: [...draft.mcps, mcp] }); setModal(null); setNotice('MCP добавлен. Включите его, когда будете готовы.'); }} />}
    {modal === 'notes' && notesPayload && <Modal title={`Что нового в AI-web ${notesPayload.version}`} description="Список изменений этой версии." onClose={() => { const dismiss = notesPayload.dismissOnClose; setModal(null); setNotesPayload(null); if (dismiss) void safely(run('update', () => bridge.update('dismiss-whats-new'))); }}>
      <div className="release-notes-body">{notesPayload.notes.split('\n').filter((line) => line.trim()).map((line, idx) => <p key={idx}>{line.replace(/^[-*]\s+/, '• ')}</p>)}</div>
      <div className="dialog-actions"><Button className="primary" onClick={() => { const dismiss = notesPayload.dismissOnClose; setModal(null); setNotesPayload(null); if (dismiss) void safely(run('update', () => bridge.update('dismiss-whats-new'))); }}>Понятно</Button></div>
    </Modal>}
  </div>;
}
function ServerDialog({ settings, profiles, onClose, onSubmit }: { settings: Settings; profiles: string[]; onClose: () => void; onSubmit: (patch: Partial<Settings>) => Promise<void> }) {
  const [host, setHost] = useState(settings.host), [user, setUser] = useState(settings.sshUser), [cliPath, setCliPath] = useState(settings.cliPath);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  return <Modal title="Подключение к AI-web" description="Куда этот Mac предоставляет доступ." onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); setBusy(true); setError(''); void onSubmit({ host: host.trim(), sshUser: user.trim(), cliPath: cliPath.trim() }).catch((problem: Error) => setError(problem.message)).finally(() => setBusy(false)); }}><label className="field">SSH-профиль<input autoFocus list="ssh-profiles" value={host} onChange={(e) => setHost(e.target.value)} placeholder="Имя из ~/.ssh/config" spellCheck={false} required /></label><datalist id="ssh-profiles">{profiles.map((profile) => <option value={profile} key={profile} />)}</datalist><label className="field">Пользователь на сервере<input value={user} onChange={(e) => setUser(e.target.value)} placeholder="dev" spellCheck={false} /></label><details><summary className="helper">Дополнительные настройки</summary><label className="field advanced-field">Команда на сервере<input value={cliPath} onChange={(e) => setCliPath(e.target.value)} spellCheck={false} required /></label></details>{error && <p className="form-error" role="alert">{error}</p>}<div className="dialog-actions"><Button className="quiet" onClick={onClose} disabled={busy}>Отменить</Button><Button type="submit" className="primary" disabled={busy}>{busy ? 'Подключаемся…' : 'Сохранить и подключить'}</Button></div></form></Modal>;
}
function NameDialog({ name, onClose, onSubmit }: { name: string; onClose: () => void; onSubmit: (name: string) => Promise<void> }) {
  const [value, setValue] = useState(name), [busy, setBusy] = useState(false), [error, setError] = useState('');
  return <Modal title="Имя компьютера" description="Так этот Mac будет называться в AI-web." onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); setBusy(true); void onSubmit(value.trim()).catch((problem: Error) => setError(problem.message)).finally(() => setBusy(false)); }}><label className="field">Название<input autoFocus value={value} onChange={(e) => setValue(e.target.value)} required maxLength={100} /></label>{error && <p className="form-error" role="alert">{error}</p>}<div className="dialog-actions"><Button className="quiet" onClick={onClose} disabled={busy}>Отменить</Button><Button type="submit" className="primary" disabled={busy || !value.trim()}>Сохранить</Button></div></form></Modal>;
}
function McpDialog({ onClose, onSubmit }: { onClose: () => void; onSubmit: (mcp: LocalMcpConfig) => Promise<void> }) {
  const [name, setName] = useState(''), [json, setJson] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  return <Modal title="Добавить MCP" description="Настройки запуска останутся на этом Mac." onClose={onClose}><form onSubmit={(event) => {
    event.preventDefault(); setError('');
    try {
      const value = JSON.parse(json);
      if (!value || typeof value !== 'object' || Array.isArray(value) || !(typeof value.command === 'string' && value.command.trim() || typeof value.url === 'string' && value.url.trim())) throw new Error('Укажите command или url в JSON-конфигурации');
      if (value.args && (!Array.isArray(value.args) || value.args.some((arg: unknown) => typeof arg !== 'string'))) throw new Error('args должен быть массивом строк');
      setBusy(true);
      void onSubmit({ ...value, id: crypto.randomUUID(), name: name.trim(), source: 'Добавлен вручную', enabled: false }).catch((problem: Error) => setError(problem.message)).finally(() => setBusy(false));
    } catch (problem) { setError((problem as Error).message); }
  }}><label className="field">Название<input autoFocus value={name} onChange={(e) => setName(e.target.value)} required placeholder="Мой MCP" maxLength={100} /></label><label className="field">Конфигурация JSON<textarea value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} required placeholder={'{"command":"uvx","args":["my-mcp"]}'} /></label>{error && <p className="form-error" role="alert">{error}</p>}<div className="dialog-actions"><Button className="quiet" onClick={onClose} disabled={busy}>Отменить</Button><Button type="submit" className="primary" disabled={busy}>Добавить</Button></div></form></Modal>;
}
createRoot(document.getElementById('root')!).render(<App />);
