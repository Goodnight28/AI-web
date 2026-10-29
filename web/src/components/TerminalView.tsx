import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import '@xterm/xterm/css/xterm.css';
import { api } from '../lib/api';
import { useStore } from '../lib/store';
import { shortPath } from '../lib/format';
import { copyText } from '../lib/markdown';
import { closeTerminal, openTerminal, renameTerminal, terminalTitle } from '../lib/terminals';
import { toast } from '../lib/toast';
import { IconCopy, IconMenu, IconPaste, IconPlus, IconX } from './icons';

type Status = 'connecting' | 'open' | 'reconnecting' | 'ended' | 'missing';

const touchUI = matchMedia('(hover: none)').matches;
const FONT = "ui-monospace, 'SF Mono', 'Cascadia Code', 'JetBrains Mono', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace";

const DARK: ITheme = {
  black: '#3b3a36', red: '#e06c75', green: '#98c379', yellow: '#e5c07b', blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#d4d2ca',
  brightBlack: '#6e6c65', brightRed: '#f08b93', brightGreen: '#b4dc95', brightYellow: '#f2d395', brightBlue: '#86c3f5', brightMagenta: '#d99ce9', brightCyan: '#7fcfd9', brightWhite: '#f4f3ee',
};
const LIGHT: ITheme = {
  black: '#3a3936', red: '#c9372c', green: '#3d8b3d', yellow: '#a86a00', blue: '#2f6fd6', magenta: '#a23aa0', cyan: '#0f7f97', white: '#b9b6ad',
  brightBlack: '#77746c', brightRed: '#e0574b', brightGreen: '#4ea34e', brightYellow: '#c18401', brightBlue: '#4a86ec', brightMagenta: '#b84bb6', brightCyan: '#1a93ad', brightWhite: '#d9d6cd',
};

/** Follows the app theme: background, text and accent come from the CSS variables. */
function applyTheme(term: Terminal) {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const dark = css.getPropertyValue('color-scheme').includes('dark');
  term.options.theme = {
    ...(dark ? DARK : LIGHT),
    background: v('--bg'),
    foreground: v('--text'),
    cursor: v('--accent'),
    cursorAccent: v('--bg'),
    selectionBackground: dark ? 'rgba(217, 119, 87, 0.35)' : 'rgba(194, 96, 63, 0.25)',
  };
  // Light backgrounds make the dim ANSI colours unreadable; let xterm darken them.
  term.options.minimumContrastRatio = dark ? 1 : 4.5;
}

/** tmux copies mouse selections through OSC 52. Programs don't get to read the clipboard. */
const clipboard = {
  readText: () => '',
  async writeText(selection: string, text: string) {
    if (selection === 'p' || !text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast('Скопировано', 'ok', 1200);
    } catch {
      toast('Браузер не дал записать в буфер обмена — выделяйте с Shift', 'error');
    }
  },
};

const arrow = (c: string) => (t: Terminal) => `\x1b${t.modes.applicationCursorKeysMode ? 'O' : '['}${c}`;
type Key = { label: string; seq?: string | ((t: Terminal) => string); mod?: 'ctrl' | 'alt'; title?: string };
/** For phone keyboards, which have no Esc, Ctrl, Tab or arrows. */
const KEYS: Key[] = [
  { label: 'Esc', seq: '\x1b' },
  { label: 'Tab', seq: '\t' },
  { label: 'Ctrl', mod: 'ctrl', title: 'Ctrl для следующей клавиши' },
  { label: 'Alt', mod: 'alt', title: 'Alt для следующей клавиши' },
  { label: '←', seq: arrow('D') },
  { label: '↑', seq: arrow('A') },
  { label: '↓', seq: arrow('B') },
  { label: '→', seq: arrow('C') },
  { label: '^C', seq: '\x03', title: 'Ctrl+C' },
  { label: '|', seq: '|' },
  { label: '~', seq: '~' },
  { label: '/', seq: '/' },
  { label: '-', seq: '-' },
];

function ctrlChar(ch: string): string {
  const c = ch.toUpperCase().charCodeAt(0);
  if (c >= 64 && c <= 95) return String.fromCharCode(c - 64); // @, A–Z, [ \ ] ^ _
  if (ch === ' ') return '\x00';
  if (ch === '?') return '\x7f';
  return ch;
}

/**
 * Touch drags become wheel events, which tmux turns into scrolling through its history
 * (the terminal itself has no scrollback: tmux owns the screen).
 */
function touchScroll(term: Terminal, el: HTMLElement) {
  let lastY: number | null = null;
  let acc = 0;
  const start = (e: TouchEvent) => {
    lastY = e.touches.length === 1 ? e.touches[0].clientY : null;
    acc = 0;
  };
  const move = (e: TouchEvent) => {
    if (lastY === null || e.touches.length !== 1 || term.modes.mouseTrackingMode === 'none' || !term.element) return;
    e.preventDefault();
    const t = e.touches[0];
    acc += t.clientY - lastY;
    lastY = t.clientY;
    const screen = term.element.querySelector('.xterm-screen');
    const step = ((screen?.clientHeight || 400) / term.rows) * 1.5;
    while (Math.abs(acc) >= step) {
      const back = acc > 0; // finger moves down = earlier output
      acc += back ? -step : step;
      term.element.dispatchEvent(
        new WheelEvent('wheel', { deltaY: back ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE, clientX: t.clientX, clientY: t.clientY, bubbles: true, cancelable: true }),
      );
    }
  };
  el.addEventListener('touchstart', start, { passive: true });
  el.addEventListener('touchmove', move, { passive: false });
  return () => {
    el.removeEventListener('touchstart', start);
    el.removeEventListener('touchmove', move);
  };
}

export default function TerminalView({ id, onMenu }: { id: string; onMenu: () => void }) {
  const info = useStore((s) => s.terminals.find((t) => t.id === id));
  const home = useStore((s) => s.bootstrap?.home);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const sendRef = useRef<(data: string) => void>(() => {});
  const modsRef = useRef({ ctrl: false, alt: false });
  /** whether the terminal had focus (= keyboard up) when an extra key was touched */
  const keyRefocus = useRef(false);
  const [mods, setModsState] = useState(modsRef.current);
  const [status, setStatus] = useState<Status>('connecting');
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  // Kept after the terminal is gone, for "open a new one here".
  const lastCwd = useRef<string | undefined>(undefined);
  if (info?.cwd) lastCwd.current = info.cwd;

  const setMods = (m: { ctrl: boolean; alt: boolean }) => {
    modsRef.current = m;
    setModsState(m);
  };

  useEffect(() => {
    const host = hostRef.current!;
    const term = new Terminal({
      fontFamily: FONT,
      fontSize: innerWidth < 640 ? 13 : 14,
      lineHeight: 1.1,
      cursorBlink: true,
      scrollback: 0,
      macOptionClickForcesSelection: true,
    });
    termRef.current = term;
    applyTheme(term);
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.loadAddon(new ClipboardAddon(undefined, clipboard));
    // The default DOM renderer: the WebGL one drew nothing at device pixel ratio 2 in testing.
    term.open(host);
    fit.fit();
    if (!touchUI) term.focus();

    // Shift+drag (Option on a Mac) selects here instead of in tmux: copy it on release, as tmux does.
    // (Ctrl+Shift+C belongs to the browser's dev tools.)
    const copySelection = () => {
      const sel = term.hasSelection() ? term.getSelection() : '';
      if (sel) void navigator.clipboard.writeText(sel).then(() => toast('Скопировано', 'ok', 1200), () => {});
    };
    host.addEventListener('mouseup', copySelection);

    let ws: WebSocket | null = null;
    let retry = 0;
    let timer: number | undefined;
    let waiting = false;
    let disposed = false;
    const enc = new TextEncoder();
    const send = (data: string | Uint8Array<ArrayBuffer>) => {
      if (ws?.readyState === 1) ws.send(typeof data === 'string' ? enc.encode(data) : data);
    };

    const connect = () => {
      clearTimeout(timer);
      waiting = false;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const sock = new WebSocket(`${proto}//${location.host}/api/terminals/${id}/ws?cols=${term.cols}&rows=${term.rows}`);
      sock.binaryType = 'arraybuffer';
      ws = sock;
      sock.onopen = () => {
        retry = 0;
        term.reset(); // tmux redraws everything on attach
        setStatus('open');
      };
      sock.onmessage = (ev) => {
        if (typeof ev.data !== 'string') term.write(new Uint8Array(ev.data));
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

    sendRef.current = send;
    term.onData((data) => {
      const m = modsRef.current;
      if ((m.ctrl || m.alt) && data.length === 1) {
        data = (m.alt ? '\x1b' : '') + (m.ctrl ? ctrlChar(data) : data);
        setMods({ ctrl: false, alt: false });
      }
      send(data);
    });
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

    // A phone waking up shouldn't wait out the backoff.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && waiting) connect();
    };
    document.addEventListener('visibilitychange', onVisible);

    const themeMq = matchMedia('(prefers-color-scheme: dark)');
    const retheme = () => applyTheme(term);
    themeMq.addEventListener('change', retheme);
    const themeObs = new MutationObserver(retheme);
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    const untouch = touchUI ? touchScroll(term, host) : () => {};

    return () => {
      disposed = true;
      clearTimeout(timer);
      cancelAnimationFrame(raf);
      ws?.close();
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisible);
      themeMq.removeEventListener('change', retheme);
      themeObs.disconnect();
      untouch();
      host.removeEventListener('mouseup', copySelection);
      sendRef.current = () => {};
      termRef.current = null;
      term.dispose();
    };
  }, [id]);

  // ---------- phone clipboard: paste button, and selecting from a plain-text copy of the pane ----------

  /** null = closed; the text is the pane's history plus screen, from tmux */
  const [select, setSelect] = useState<{ loading: boolean; text: string } | null>(null);
  /** null = closed; shown when the browser won't hand over the clipboard */
  const [pasteBox, setPasteBox] = useState<string | null>(null);
  const textRef = useRef<HTMLPreElement>(null);
  /** Tapping a button can collapse the selection first, so remember the last one. */
  const lastSelection = useRef('');

  async function paste(refocus: boolean) {
    const term = termRef.current;
    if (!term) return;
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      setPasteBox('');
      return;
    }
    if (!text) return toast('Буфер обмена пуст');
    term.paste(text);
    if (refocus) term.focus();
  }

  async function openSelect() {
    termRef.current?.blur(); // the keyboard would only cover the text
    lastSelection.current = '';
    setSelect({ loading: true, text: '' });
    try {
      const { text } = await api.get<{ text: string }>(`/api/terminals/${id}/text`);
      setSelect((s) => s && { loading: false, text });
    } catch (err) {
      toast((err as Error).message, 'error');
      setSelect(null);
    }
  }

  async function copySelected() {
    const sel = getSelection();
    const inText = sel && textRef.current?.contains(sel.anchorNode) ? sel.toString() : '';
    const text = inText || lastSelection.current || select?.text || '';
    if (await copyText(text)) toast(inText || lastSelection.current ? 'Скопировано' : 'Скопирован весь текст', 'ok', 1500);
    else toast('Не удалось скопировать', 'error');
    setSelect(null);
  }

  useEffect(() => {
    if (!select) return;
    const onChange = () => {
      const sel = getSelection();
      if (sel && textRef.current?.contains(sel.anchorNode) && sel.toString()) lastSelection.current = sel.toString();
    };
    document.addEventListener('selectionchange', onChange);
    return () => document.removeEventListener('selectionchange', onChange);
  }, [select]);

  // The latest output is at the bottom.
  useLayoutEffect(() => {
    const el = textRef.current;
    if (el && select && !select.loading) el.scrollTop = el.scrollHeight;
  }, [select]);

  function pressKey(k: Key, refocus: boolean) {
    const term = termRef.current;
    if (!term) return;
    if (k.mod) {
      setMods({ ...modsRef.current, [k.mod]: !modsRef.current[k.mod] });
    } else if (k.seq) {
      const seq = typeof k.seq === 'function' ? k.seq(term) : k.seq;
      // Ctrl only applies to a typed character; Alt prefixes anything.
      const m = modsRef.current;
      sendRef.current((m.alt ? '\x1b' : '') + (m.ctrl && seq.length === 1 ? ctrlChar(seq) : seq));
      if (m.ctrl || m.alt) setMods({ ctrl: false, alt: false });
    }
    if (refocus) term.focus();
  }

  async function saveTitle() {
    setEditing(false);
    if (title.trim() !== (info?.title || '')) await renameTerminal(id, title);
  }

  const name = info ? terminalTitle(info, home) : 'Терминал';
  const gone = status === 'ended' || status === 'missing';

  return (
    <div className="page term-page">
      <header className="chat-header">
        <div className="chat-header-main">
          <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
            <IconMenu />
          </button>
          <div className="chat-title-wrap">
            {editing ? (
              <input
                className="title-input"
                autoFocus
                value={title}
                placeholder={info ? terminalTitle({ ...info, title: '' }, home) : ''}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => void saveTitle()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveTitle();
                  if (e.key === 'Escape') setEditing(false);
                }}
              />
            ) : (
              <h2
                className="chat-title ellipsis"
                title="Нажмите, чтобы переименовать"
                onClick={() => {
                  if (!info) return;
                  setTitle(info.title);
                  setEditing(true);
                }}
              >
                {name}
              </h2>
            )}
            <div className="chat-sub">
              <span className="ellipsis" title={info?.cwd}>{shortPath(info?.cwd || lastCwd.current, home)}</span>
              {info?.command && <span className="badge">{info.command}</span>}
              {(status === 'connecting' || status === 'reconnecting') && (
                <span className="term-status">
                  <span className="spinner" /> {status === 'connecting' ? 'подключение' : 'нет связи, переподключаюсь'}
                </span>
              )}
            </div>
          </div>
          <button className="icon-btn" title="Новый терминал в этой папке" aria-label="Новый терминал в этой папке" onClick={() => void openTerminal(lastCwd.current)}>
            <IconPlus />
          </button>
          {info && (
            <button className="icon-btn" title="Закрыть терминал" aria-label="Закрыть терминал" onClick={() => void closeTerminal(info)}>
              <IconX />
            </button>
          )}
        </div>
      </header>
      <div className="term-body">
        <div className="term-host" ref={hostRef} />
        {select && (
          <div className="term-panel">
            <div className="term-panel-bar">
              <span className="term-panel-title">{touchUI ? 'Выделите текст долгим нажатием' : 'Выделите текст'}</span>
              <button className="btn btn-small" onClick={() => setSelect(null)}>
                Отмена
              </button>
              <button className="btn btn-small btn-primary" disabled={select.loading} onMouseDown={(e) => e.preventDefault()} onClick={() => void copySelected()}>
                <IconCopy size={14} /> Копировать
              </button>
            </div>
            {select.loading ? (
              <div className="term-panel-empty">
                <span className="spinner" />
              </div>
            ) : (
              <pre className="term-text" ref={textRef}>
                {select.text || ' '}
              </pre>
            )}
          </div>
        )}
        {pasteBox !== null && (
          <div className="term-panel">
            <div className="term-panel-bar">
              <span className="term-panel-title">Вставка</span>
              <button className="btn btn-small" onClick={() => setPasteBox(null)}>
                Отмена
              </button>
              <button
                className="btn btn-small btn-primary"
                disabled={!pasteBox}
                onClick={() => {
                  termRef.current?.paste(pasteBox);
                  setPasteBox(null);
                }}
              >
                <IconPaste size={14} /> Вставить
              </button>
            </div>
            <textarea
              className="term-paste-input"
              autoFocus
              value={pasteBox}
              onChange={(e) => setPasteBox(e.target.value)}
              placeholder="Браузер не дал прочитать буфер обмена. Вставьте текст сюда (долгое нажатие → «Вставить») и нажмите «Вставить» вверху."
            />
          </div>
        )}
        {gone && (
          <div className="term-gone">
            <p>{status === 'ended' ? 'Сессия завершена' : 'Терминал не найден — возможно, его уже закрыли'}</p>
            <button className="btn btn-primary" onClick={() => void openTerminal(lastCwd.current)}>
              <IconPlus size={15} /> Новый терминал
            </button>
          </div>
        )}
      </div>
      {touchUI && !gone && !select && pasteBox === null && (
        <div className="term-keys" role="toolbar" aria-label="Дополнительные клавиши">
          <button
            className="term-key-action"
            tabIndex={-1}
            onPointerDown={() => (keyRefocus.current = document.activeElement === termRef.current?.textarea)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void paste(keyRefocus.current)}
          >
            <IconPaste size={15} /> Вставить
          </button>
          <button className="term-key-action" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => void openSelect()}>
            <IconCopy size={15} /> Выделить
          </button>
          <span className="term-keys-sep" />
          {KEYS.map((k) => (
            <button
              key={k.label}
              tabIndex={-1}
              title={k.title}
              className={k.mod && mods[k.mod] ? 'on' : ''}
              // Keep the keyboard up: don't let the button take focus from the terminal.
              onPointerDown={() => (keyRefocus.current = document.activeElement === termRef.current?.textarea)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pressKey(k, keyRefocus.current)}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
