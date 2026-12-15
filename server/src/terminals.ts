import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type IPty } from '@lydell/node-pty';
import { DATA_DIR } from './config.ts';

/**
 * Web terminals are sessions on a tmux server of their own, so they outlive claude-web
 * restarts and can be attached over SSH too: `tmux -L claude-web attach -t <id>`.
 * Session name = terminal id; the custom title lives in the session option @cw_title.
 */
const SOCKET = process.env.CLAUDE_WEB_TMUX_SOCKET || 'claude-web';
const CONF_FILE = path.join(DATA_DIR, 'tmux.conf');
const SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh']);

export const TERMINAL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface TerminalInfo {
  id: string;
  /** custom name, '' when unset */
  title: string;
  /** working directory of the active pane */
  cwd: string;
  /** foreground process of the active pane, '' when it's just the shell */
  command: string;
  createdAt: number;
}

const CONF = `# Written by claude-web on every start. Put your own settings in ~/.tmux.conf.
source-file -q ~/.tmux.conf
# One session per browser tab, so no status line; mouse on for wheel scrolling through history.
set -g status off
set -g mouse on
# Selections go to the browser clipboard through OSC 52.
set -g set-clipboard on
set -as terminal-features ',xterm-256color:RGB:clipboard'
set -g default-terminal tmux-256color
set-environment -g COLORTERM truecolor
set -g escape-time 10
set -g history-limit 50000
set -g focus-events on
set -g window-size latest
`;

/**
 * claude-web runs with NODE_ENV=production and systemd's bookkeeping variables;
 * none of that belongs in an interactive shell (the login shell sets the rest).
 */
const ENV_KEEP = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'LANGUAGE', 'TZ', 'XDG_RUNTIME_DIR', 'XDG_DATA_DIRS', 'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'TMUX_TMPDIR'];
function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (ENV_KEEP.includes(k) || k.startsWith('LC_'))) env[k] = v;
  }
  return env;
}

const tmuxArgs = (...args: string[]) => ['-u', '-L', SOCKET, '-f', CONF_FILE, ...args];

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env: shellEnv(), timeout: 10_000, maxBuffer: 32 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr).trim() || err.message));
      else resolve(stdout);
    });
  });
}

const tmux = (...args: string[]) => run('tmux', tmuxArgs(...args));

/** Exact session match: a bare name would also match by prefix. */
const target = (id: string) => `=${id}`;

let scopeOk: Promise<boolean> | null = null;
/** Whether we can start processes outside our own systemd unit (its cgroup is killed on restart). */
function canUseScope(): Promise<boolean> {
  scopeOk ??= run('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true']).then(
    () => true,
    () => false,
  );
  return scopeOk;
}

const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Normalizes a shell snippet so it executes cleanly in an interactive shell.
 * Multiline blocks are grouped in `{ ... }` (or `begin ... end` for fish) so the shell
 * parses the whole block before running line 1 — preventing interactive prompts like
 * `sudo` from consuming subsequent command lines from the TTY input buffer, while still
 * running in the current shell so `cd` and `export` persist.
 */
export function prepareTerminalCommand(command: string, shellPath = process.env.SHELL || ''): string {
  const normalized = command.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return '';
  if (lines.length === 1) return lines[0];

  const body = lines.join('\n');
  const shell = path.basename(shellPath).toLowerCase();
  if (shell === 'fish') return `begin\n${body}\nend`;

  // If the last line ends with an unescaped backslash, leave a blank line before `}`.
  const last = lines[lines.length - 1];
  const trailingSlashes = /\\+$/.exec(last)?.[0].length || 0;
  const sep = trailingSlashes % 2 === 1 ? '\n\n' : '\n';
  return `{\n${body}${sep}}`;
}

export interface CreateTerminalOptions {
  title?: string;
  command?: string;
}

export class TerminalManager {
  constructor() {
    fs.writeFileSync(CONF_FILE, CONF, { mode: 0o600 });
  }

  async list(): Promise<TerminalInfo[]> {
    const fmt = ['#{session_name}', '#{session_created}', '#{pane_current_path}', '#{pane_current_command}', '#{@cw_title}'].join('\t');
    let out: string;
    try {
      out = await tmux('list-sessions', '-F', fmt);
    } catch {
      return []; // no server running = no terminals
    }
    const list: TerminalInfo[] = [];
    for (const line of out.split('\n')) {
      const [id, created, cwd, command, title] = line.split('\t');
      if (!id || !TERMINAL_ID_RE.test(id)) continue;
      list.push({
        id,
        title: title || '',
        cwd: cwd || '',
        command: SHELLS.has(command) ? '' : command || '',
        createdAt: Number(created) * 1000 || 0,
      });
    }
    return list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async exists(id: string): Promise<boolean> {
    try {
      await tmux('has-session', '-t', target(id));
      return true;
    } catch {
      return false;
    }
  }

  async create(cwd: string, cols: number, rows: number, opts?: CreateTerminalOptions): Promise<string> {
    let id = '';
    do id = randomBytes(3).toString('hex');
    while (await this.exists(id));
    const args = tmuxArgs('new-session', '-d', '-s', id, '-c', cwd, '-x', String(cols), '-y', String(rows));
    // The first session starts the tmux server: run it in a scope of its own so it survives us.
    if (await canUseScope()) await run('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'tmux', ...args]);
    else await run('tmux', args);
    if (opts?.title) {
      await this.rename(id, opts.title).catch(() => {});
    }
    if (opts?.command) {
      await this.runCommand(id, opts.command);
    }
    return id;
  }

  /** Wait briefly for the shell prompt to appear, then paste and run a command in the pane. */
  async runCommand(id: string, command: string) {
    const payload = prepareTerminalCommand(command);
    if (!payload) return;
    // Wait until the new shell prints its prompt so echoed input does not collide with startup output.
    for (let i = 0; i < 15; i++) {
      try {
        const out = await tmux('capture-pane', '-p', '-t', `${target(id)}:`);
        if (out.trim()) {
          await delay(30);
          break;
        }
      } catch {
        break;
      }
      await delay(30);
    }
    const buf = `cw_${randomBytes(4).toString('hex')}`;
    await tmux('set-buffer', '-b', buf, '--', payload);
    try {
      await tmux('paste-buffer', '-d', '-b', buf, '-t', `${target(id)}:`);
      await tmux('send-keys', '-t', `${target(id)}:`, 'Enter');
    } catch (err) {
      await tmux('delete-buffer', '-b', buf).catch(() => {});
      throw err;
    }
  }

  async rename(id: string, title: string) {
    const t = clean(title, 80);
    if (t) await tmux('set-option', '-t', `${target(id)}:`, '@cw_title', t);
    else await tmux('set-option', '-u', '-t', `${target(id)}:`, '@cw_title');
  }

  /** Plain text of the active pane: up to `lines` of history plus the screen, wrapped lines joined. */
  async capture(id: string, lines: number): Promise<string> {
    const out = await tmux('capture-pane', '-p', '-J', '-t', `${target(id)}:`, '-S', String(-lines));
    return out
      .split('\n')
      .map((l) => l.trimEnd())
      .join('\n')
      .trimEnd();
  }

  async close(id: string) {
    await tmux('kill-session', '-t', target(id));
  }

  /** A tmux client on a fresh pty; killing it only detaches, the session keeps running. */
  attach(id: string, cols: number, rows: number): IPty {
    return spawn('tmux', tmuxArgs('attach-session', '-t', target(id)), {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: os.homedir(),
      env: { ...shellEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
  }
}
