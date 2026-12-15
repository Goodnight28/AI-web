import { HistorySearchProvider } from './components/HistorySearch';
import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { desktopMode } from './lib/desktop';
import { api, setUnauthorizedHandler } from './lib/api';
import { loadBootstrap, loadSessions, markWhatsNewSeen, setActiveChat, startGlobalFeed, useStore } from './lib/store';
import { navigate, onSamePage, useRoute } from './lib/router';
import { dismissToast, useToasts } from './lib/toast';
import { IconAlert, IconCheck, IconInfo } from './components/icons';
import { socket } from './lib/ws';
import { MobileLogin } from './components/MobileLogin';
import { Login } from './components/Login';
import { DesktopLogin } from './components/DesktopLogin';
import { Sidebar } from './components/Sidebar';
import { ChatView } from './components/ChatView';
import { ChangesView } from './components/ChangesView';
import { AgentBrowserView } from './components/AgentBrowserView';
import { MessageContextView } from './components/MessageContextView';
import { WorkBrowserPage } from './components/WorkBrowserPage';
import { ForkChat, NewChat } from './components/NewChat';
import { UsagePage } from './components/UsagePage';
import { SystemPage } from './components/SystemPage';
import { TeamProject } from './components/TeamProject';
import { TeamSpaceProvider } from './components/TeamSpace';
import { SettingsPage } from './components/SettingsPage';
import { ScheduleForm, SchedulesPage } from './components/SchedulesPage';
import { WhatsNewModal } from './components/WhatsNewModal';

// xterm.js and CodeMirror are big; load them only when needed. A failed chunk means a redeploy.
const TerminalView = lazy(() =>
  import('./components/TerminalView').catch((err) => {
    location.reload();
    throw err;
  }),
);
const FilesView = lazy(() =>
  import('./components/FilesView').catch((err) => {
    location.reload();
    throw err;
  }),
);

type AuthState = 'checking' | 'out' | 'in' | 'unavailable';

function Toasts() {
  const toasts = useToasts();
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}${t.leaving ? ' leaving' : ''}`} role={t.kind === 'error' ? 'alert' : 'status'} onClick={() => dismissToast(t.id)}>
          <span className="toast-icon">{t.kind === 'ok' ? <IconCheck size={13} strokeWidth={2.4} /> : t.kind === 'error' ? <IconAlert size={13} strokeWidth={2.2} /> : <IconInfo size={13} strokeWidth={2.2} />}</span>
          <span className="toast-text">{t.text}</span>
        </div>
      ))}
    </div>
  );
}

function UpdateBanner() {
  const available = useStore((s) => s.updateAvailable);
  const updates = useStore((s) => s.updates);
  const [showNotes, setShowNotes] = useState(false);

  const pending = updates?.pendingWhatsNew && !updates.pendingWhatsNew.seen ? updates.pendingWhatsNew : null;

  const closeNotes = useCallback(() => {
    setShowNotes(false);
    void markWhatsNewSeen();
  }, []);

  if (available) {
    return (
      <div className="update-banner" role="status">
        <span>Вышла новая версия интерфейса</span>
        <button className="btn btn-primary btn-small" onClick={() => location.reload()}>Обновить</button>
      </div>
    );
  }

  if (updates?.phase === 'waiting_idle' && updates.availableVersion) {
    return (
      <div className="update-banner" role="status">
        <span>Обновление v{updates.availableVersion} готово · установится после ответа</span>
      </div>
    );
  }

  if (!pending && !showNotes) return null;

  return (
    <>
      {pending && !showNotes && (
        <div className="update-banner whats-new-banner" role="status">
          <span>AI-web обновлён до v{pending.toVersion}</span>
          <button
            type="button"
            className="btn btn-primary btn-small"
            onClick={() => setShowNotes(true)}
          >
            Что нового
          </button>
          <button
            type="button"
            className="icon-btn update-banner-close"
            aria-label="Скрыть уведомление"
            onClick={() => void markWhatsNewSeen()}
          >
            ✕
          </button>
        </div>
      )}
      {showNotes && pending && (
        <WhatsNewModal
          title={`Что нового в AI-web v${pending.toVersion}`}
          subtitle={pending.fromVersion ? `Обновление с v${pending.fromVersion}` : undefined}
          releases={pending.releases}
          onClose={closeNotes}
        />
      )}
    </>
  );
}

export function App() {
  const [auth, setAuth] = useState<AuthState>('checking');
  const [mobile, setMobile] = useState(false);
  const [notConfigured, setNotConfigured] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const route = useRoute();
  const desktopRequest = location.pathname === '/desktop-login' ? new URLSearchParams(location.search).get('request') ?? '' : null;

  const enter = useCallback(async () => {
    setAuth('in');
    if (desktopRequest !== null) return;
    startGlobalFeed();
    await Promise.all([loadSessions(), loadBootstrap()]).catch(() => {});
  }, [desktopRequest]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      socket.stop();
      setAuth('out');
    });
    api
      .get<{ authenticated: boolean; configured: boolean; mobile: boolean }>('/api/auth/status')
      .then((s) => {
        setMobile(s.mobile);
        setNotConfigured(!s.configured);
        if (s.authenticated) void enter();
        else setAuth('out');
      })
      .catch(() => setAuth('unavailable'));
  }, [enter]);

  // A suspended PWA can outlive its cookie. A failed WS upgrade alone cannot tell
  // the reconnect loop whether the device needs to sign a fresh challenge.
  useEffect(() => {
    if (!mobile || auth !== 'in') return;
    let active = true;
    const resume = () => {
      if (document.visibilityState !== 'visible') return;
      void api.get<{ authenticated: boolean }>('/api/auth/status').then(s => {
        if (active && !s.authenticated) { socket.stop(); setAuth('out'); }
      }).catch(() => {});
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [auth, mobile]);

  useEffect(() => setDrawer(false), [route]);
  useEffect(() => onSamePage(() => setDrawer(false)), []);
  useEffect(() => {
    const key = route.name === 'session' ? route.id : route.name === 'team' && route.chat ? `team:${route.chat}` : null;
    setActiveChat(key);
    return () => setActiveChat(null);
  }, [route]);

  if (auth === 'checking') return <div className="boot"><span className="spinner" /></div>;
  if (auth === 'unavailable') return <div className="login"><div className="login-card">
    <strong>Нет связи с AI-web</strong>
    <button className="btn btn-primary" onClick={() => location.reload()}>Повторить</button>
  </div></div>;
  if (auth === 'out' && mobile) return <MobileLogin onLogin={enter} />;
  if (auth === 'out') return <Login onLogin={() => void enter()} notConfigured={notConfigured} desktopApproval={desktopRequest !== null} />;
  if (desktopRequest !== null) return <DesktopLogin request={desktopRequest} />;

  if (desktopMode().settings) return <><SettingsPage onMenu={() => {}} onLogout={() => { socket.stop(); setAuth('out'); }} /><Toasts /></>;

  const openMenu = () => setDrawer(true);
  let main: React.ReactNode;
  switch (route.name) {
    case 'session':
      if (route.tab === 'changes') main = <ChangesView key={route.id} id={route.id} onMenu={openMenu} />;
      else if (route.tab === 'browser') main = <AgentBrowserView key={route.id} id={route.id} onMenu={openMenu} />;
      else if (route.message) main = <MessageContextView key={`${route.id}:${route.message}`} id={route.id} message={route.message} engine={route.engine} onMenu={openMenu} />;
      else main = <ChatView key={route.id} id={route.id} onMenu={openMenu} />;
      break;
    case 'terminal':
      main = (
        <Suspense fallback={<div className="boot"><span className="spinner" /></div>}>
          <TerminalView key={route.id} id={route.id} onMenu={openMenu} />
        </Suspense>
      );
      break;
    case 'files':
      main = (
        <Suspense fallback={<div className="boot"><span className="spinner" /></div>}>
          <FilesView path={route.path} line={route.line} onMenu={openMenu} />
        </Suspense>
      );
      break;
    case 'schedules':
      main = <SchedulesPage onMenu={openMenu} />;
      break;
    case 'schedule':
      main = <ScheduleForm key={route.id || 'new'} id={route.id} onMenu={openMenu} />;
      break;
    case 'usage':
      main = <UsagePage key={route.engine} engine={route.engine} onMenu={openMenu} />;
      break;
    case 'team':
      main = <TeamProject key={JSON.stringify(route)} onMenu={openMenu} route={route} />;
      break;
    case 'system':
      main = <SystemPage onMenu={openMenu} />;
      break;
    case 'browser':
      main = <WorkBrowserPage onMenu={openMenu} />;
      break;
    case 'settings':
      main = (
        <SettingsPage
          mobile={mobile}
          onMenu={openMenu}
          onLogout={() => {
            socket.stop();
            setAuth('out');
            navigate('/', true);
          }}
        />
      );
      break;
    default:
      main = route.name === 'new' && route.from ? <ForkChat key={route.from} id={route.from} onMenu={openMenu}/> : <NewChat key="new" onMenu={openMenu} />;
  }

  return (
    <TeamSpaceProvider><HistorySearchProvider><div className={`shell${drawer ? ' drawer-open' : ''}`}>
      <Sidebar onClose={() => setDrawer(false)} />
      <div className="scrim" onClick={() => setDrawer(false)} />
      <main className="main">{main}</main>
      <Toasts />
      <UpdateBanner />
    </div></HistorySearchProvider></TeamSpaceProvider>
  );
}
