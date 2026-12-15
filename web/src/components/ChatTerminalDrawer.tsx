import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import '@xterm/xterm/css/xterm.css';
import { useStore } from '../lib/store';
import { detectInteractivePrompt } from '../lib/terminalCommands';
import { toast } from '../lib/toast';
import type { ChatTerminalTab } from '../lib/useChatTerminal';
import { applyXtermTheme, XTERM_FONT, xtermClipboard, xtermTouchScroll } from '../lib/xterm';
import { IconChevron, IconExternal, IconLock, IconReset, IconTerminal, IconTrash, IconX } from './icons';

type Status = 'connecting' | 'open' | 'reconnecting' | 'ended' | 'missing';

const touchUI = typeof matchMedia !== 'undefined' && matchMedia('(hover: none)').matches;
const HEIGHT_KEY = 'cw-chat-term-height';
const DEFAULT_HEIGHT = 240;
const MIN_HEIGHT = 130;

function readStoredHeight(): number {
  try {
    const n = Number(localStorage.getItem(HEIGHT_KEY));
    return Number.isFinite(n) && n >= MIN_HEIGHT ? n : DEFAULT_HEIGHT;
  } catch {
    return DEFAULT_HEIGHT;
  }
}

function clampHeight(px: number): number {
  const max = Math.max(MIN_HEIGHT + 60, Math.floor((typeof window === 'undefined' ? 800 : window.innerHeight) * 0.62));
  return Math.max(MIN_HEIGHT, Math.min(max, Math.round(px)));
}

interface Props {
  tabs: ChatTerminalTab[];
  active: ChatTerminalTab;
  minimized: boolean;
  onSelect: (id: string) => void;
  onDismissTab: (id: string) => void;
  onKillTab: (id: string) => Promise<void>;
  onRerun: (command: string) => Promise<void>;
  onToggleMinimized: () => void;
  onClose: () => void;
}

export default function ChatTerminalDrawer({
  tabs,
  active,
  minimized,
  onSelect,
  onDismissTab,
  onKillTab,
  onRerun,
  onToggleMinimized,
  onClose,
}: Props) {
  const info = useStore((s) => s.terminals.find((t) => t.id === active.id));
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>('connecting');
  const [promptKind, setPromptKind] = useState<'password' | 'confirm' | null>(null);
  const [promptDismissed, setPromptDismissed] = useState(false);
  const [height, setHeight] = useState<number>(() => clampHeight(readStoredHeight()));
  const [resizing, setResizing] = useState(false);
  const [rerunning, setRerunning] = useState(false);

  // Reset prompt state when switching tabs.
  useEffect(() => {
    setPromptKind(null);
    setPromptDismissed(false);
    setStatus('connecting');
  }, [active.id]);

  // Attach xterm.js to the active tmux session while the drawer is expanded.
  useEffect(() => {
    if (minimized) return;
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      fontFamily: XTERM_FONT,
      fontSize: innerWidth < 640 ? 12.5 : 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 0,
      macOptionClickForcesSelection: true,
    });
    applyXtermTheme(term);
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.loadAddon(new ClipboardAddon(undefined, xtermClipboard));
    term.open(host);
    fit.fit();

    const copySelection = () => {
      const sel = term.hasSelection() ? term.getSelection() : '';
      if (sel) void navigator.clipboard.writeText(sel).then(() => toast('Скопировано', 'ok', 1200), () => {});
    };
    host.addEventListener('mouseup', copySelection);

    let ws: WebSocket | null = null;
    let retry = 0;
    let timer: number | undefined;
    let promptTimer: number | undefined;
    let waiting = false;
    let disposed = false;
    let tail = '';
    const decoder = new TextDecoder('utf-8');
    const enc = new TextEncoder();

    const schedulePromptCheck = () => {
      if (promptTimer !== undefined) return;
      promptTimer = window.setTimeout(() => {
        promptTimer = undefined;
        if (disposed) return;
        const detected = detectInteractivePrompt(tail);
        setPromptKind((prev) => {
          if (detected && prev !== detected) setPromptDismissed(false);
          return detected;
        });
      }, 120);
    };

    const send = (data: string | Uint8Array<ArrayBuffer>) => {
      if (ws?.readyState === 1) ws.send(typeof data === 'string' ? enc.encode(data) : data);
    };

    const connect = () => {
      clearTimeout(timer);
      waiting = false;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const sock = new WebSocket(`${proto}//${location.host}/api/terminals/${active.id}/ws?cols=${term.cols}&rows=${term.rows}`);
      sock.binaryType = 'arraybuffer';
      ws = sock;
      sock.onopen = () => {
        retry = 0;
        tail = '';
        term.reset();
        setStatus('open');
      };
      sock.onmessage = (ev) => {
        if (typeof ev.data === 'string') return;
        const bytes = new Uint8Array(ev.data);
        term.write(bytes);
        const chunk = decoder.decode(bytes, { stream: true });
        if (chunk) {
          tail = (tail + chunk).slice(-1024);
          schedulePromptCheck();
        }
      };
      sock.onclose = (ev) => {
        if (ws === sock) ws = null;
        if (disposed) return;
        if (ev.code === 4001) location.reload();
        else if (ev.code === 4000) setStatus('ended');
        else if (ev.code === 4004) setStatus('missing');
        else {
          setStatus('reconnecting');
          waiting = true;
          timer = window.setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++));
        }
      };
    };
    connect();

    term.onData((data) => send(data));
    term.onBinary((data) => send(Uint8Array.from(data, (c) => c.charCodeAt(0))));
    term.onResize(({ cols, rows }) => {
      if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    });

    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fit.fit());
    });
    ro.observe(host);

    const onVisible = () => {
      if (document.visibilityState === 'visible' && waiting) connect();
    };
    document.addEventListener('visibilitychange', onVisible);

    const themeMq = matchMedia('(prefers-color-scheme: dark)');
    const retheme = () => applyXtermTheme(term);
    themeMq.addEventListener('change', retheme);
    const themeObs = new MutationObserver(retheme);
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    const untouch = touchUI ? xtermTouchScroll(term, host) : () => {};

    return () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(promptTimer);
      cancelAnimationFrame(raf);
      ws?.close();
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisible);
      themeMq.removeEventListener('change', retheme);
      themeObs.disconnect();
      untouch();
      host.removeEventListener('mouseup', copySelection);
      term.dispose();
    };
  }, [active.id, minimized]);

  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    if (minimized) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    let latest = startH;
    setResizing(true);

    const onMove = (ev: PointerEvent) => {
      latest = clampHeight(startH + (startY - ev.clientY));
      setHeight(latest);
    };
    const onUp = () => {
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        localStorage.setItem(HEIGHT_KEY, String(latest));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  const gone = status === 'ended' || status === 'missing';
  const popoutUrl = `/t/${active.id}`;
  const showPromptBanner = !minimized && !gone && promptKind !== null && !promptDismissed;

  return (
    <section
      className={`chat-term-drawer${minimized ? ' minimized' : ''}${resizing ? ' resizing' : ''}`}
      aria-label="Встроенный терминал чата"
    >
      {!minimized && (
        <div
          className="chat-term-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Изменить высоту терминала"
          onPointerDown={startResize}
        />
      )}
      <div className="chat-term-head">
        {tabs.length > 1 ? (
          <div className="chat-term-tabs" role="tablist">
            {tabs.map((tab) => {
              const isActive = tab.id === active.id;
              return (
                <div key={tab.id} className={`chat-term-tab${isActive ? ' active' : ''}`} role="presentation">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className="chat-term-tab-btn"
                    title={tab.command}
                    onClick={() => onSelect(tab.id)}
                  >
                    <IconTerminal size={12} />
                    <span className="ellipsis">{tab.title}</span>
                  </button>
                  <button
                    type="button"
                    className="chat-term-tab-close"
                    title="Убрать вкладку (терминал останется в списке)"
                    aria-label={`Убрать вкладку ${tab.title}`}
                    onClick={() => onDismissTab(tab.id)}
                  >
                    <IconX size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="chat-term-title" title={active.command}>
            <IconTerminal size={14} className="chat-term-icon" />
            <span className="ellipsis">{info?.title || active.title}</span>
            {info?.command && <span className="badge">{info.command}</span>}
            {!minimized && (status === 'connecting' || status === 'reconnecting') && (
              <span className="term-status">
                <span className="spinner" />
              </span>
            )}
          </div>
        )}
        <div className="chat-term-actions">
          <a
            className={`btn btn-small chat-term-popout${promptKind && !gone ? ' btn-primary' : ''}`}
            href={popoutUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Открыть терминал в новом окне для полноценного ввода"
          >
            <IconExternal size={13} />
            <span>В новом окне</span>
          </a>
          <button
            type="button"
            className="icon-btn tiny"
            title="Завершить терминал"
            aria-label="Завершить терминал"
            onClick={() => void onKillTab(active.id)}
          >
            <IconTrash size={14} />
          </button>
          <button
            type="button"
            className="icon-btn tiny"
            title={minimized ? 'Развернуть терминал' : 'Свернуть терминал'}
            aria-label={minimized ? 'Развернуть терминал' : 'Свернуть терминал'}
            onClick={onToggleMinimized}
          >
            <IconChevron size={14} className={`chat-term-chev${minimized ? ' up' : ' down'}`} />
          </button>
          <button
            type="button"
            className="icon-btn tiny"
            title="Скрыть панель терминала (сессия останется в списке)"
            aria-label="Скрыть панель терминала"
            onClick={onClose}
          >
            <IconX size={14} />
          </button>
        </div>
      </div>

      {showPromptBanner && (
        <div className="chat-term-prompt" role="status">
          <IconLock size={14} className="chat-term-prompt-icon" />
          <span className="chat-term-prompt-text">
            {promptKind === 'password'
              ? 'Требуется ввод пароля — откройте терминал в новом окне'
              : 'Команда ждёт подтверждение — откройте терминал в новом окне'}
          </span>
          <a
            className="btn btn-small btn-primary"
            href={popoutUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <IconExternal size={13} /> Открыть в новом окне
          </a>
          <button
            type="button"
            className="icon-btn tiny"
            aria-label="Скрыть подсказку"
            onClick={() => setPromptDismissed(true)}
          >
            <IconX size={13} />
          </button>
        </div>
      )}

      {!minimized && (
        <div className="chat-term-body" style={{ height }}>
          <div className="term-host" ref={hostRef} />
          {gone && (
            <div className="term-gone">
              <p>{status === 'ended' ? 'Сессия завершена' : 'Терминал закрыт'}</p>
              <div className="chat-term-gone-actions">
                <button
                  type="button"
                  className="btn btn-small btn-primary"
                  disabled={rerunning}
                  onClick={() => {
                    setRerunning(true);
                    void onRerun(active.command).finally(() => setRerunning(false));
                  }}
                >
                  <IconReset size={13} /> Запустить снова
                </button>
                <button type="button" className="btn btn-small" onClick={() => onDismissTab(active.id)}>
                  Закрыть
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
