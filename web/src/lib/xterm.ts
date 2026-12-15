import type { ITheme, Terminal } from '@xterm/xterm';
import { toast } from './toast';

export const XTERM_FONT =
  "ui-monospace, 'SF Mono', 'Cascadia Code', 'JetBrains Mono', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace";

const DARK: ITheme = {
  black: '#3b3a36', red: '#e06c75', green: '#98c379', yellow: '#e5c07b', blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#d4d2ca',
  brightBlack: '#6e6c65', brightRed: '#f08b93', brightGreen: '#b4dc95', brightYellow: '#f2d395', brightBlue: '#86c3f5', brightMagenta: '#d99ce9', brightCyan: '#7fcfd9', brightWhite: '#f4f3ee',
};

const LIGHT: ITheme = {
  black: '#3a3936', red: '#c9372c', green: '#3d8b3d', yellow: '#a86a00', blue: '#2f6fd6', magenta: '#a23aa0', cyan: '#0f7f97', white: '#b9b6ad',
  brightBlack: '#77746c', brightRed: '#e0574b', brightGreen: '#4ea34e', brightYellow: '#c18401', brightBlue: '#4a86ec', brightMagenta: '#b84bb6', brightCyan: '#1a93ad', brightWhite: '#d9d6cd',
};

/** Follows the app theme: background, text and accent come from the CSS variables. */
export function applyXtermTheme(term: Terminal, bgVar = '--bg') {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const dark = css.getPropertyValue('color-scheme').includes('dark');
  const bg = v(bgVar) || v('--bg');
  term.options.theme = {
    ...(dark ? DARK : LIGHT),
    background: bg,
    foreground: v('--text'),
    cursor: v('--accent'),
    cursorAccent: bg,
    selectionBackground: dark ? 'rgba(217, 119, 87, 0.35)' : 'rgba(194, 96, 63, 0.25)',
  };
  // Light backgrounds make the dim ANSI colours unreadable; let xterm darken them.
  term.options.minimumContrastRatio = dark ? 1 : 4.5;
}

/** tmux copies mouse selections through OSC 52. Programs don't get to read the clipboard. */
export const xtermClipboard = {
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

/**
 * Touch drags become wheel events, which tmux turns into scrolling through its history
 * (the terminal itself has no scrollback: tmux owns the screen).
 */
export function xtermTouchScroll(term: Terminal, el: HTMLElement) {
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
