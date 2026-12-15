import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const INTERVAL_MS = 60 * 60_000;
const INSTALLER = path.resolve(import.meta.dirname, '../../../deploy/install-codex.sh');

interface Options {
  binary: () => string;
  defaultPath: string;
  dataDir: string;
  onUpdated: () => void;
  /** Test boundary: real installations always use the bundled installer. */
  install?: () => Promise<void>;
  intervalMs?: number;
}

/** Checks npm's stable channel at startup and hourly. Custom binaries remain externally managed. */
export class CodexAutoUpdater {
  private timer?: NodeJS.Timeout;
  private child?: ChildProcess;
  private checking?: Promise<void>;
  private stopped = false;
  private opts: Options;

  constructor(opts: Options) { this.opts = opts; }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.check();
    this.timer = setInterval(() => { void this.check(); }, this.opts.intervalMs ?? INTERVAL_MS).unref();
  }

  check(): Promise<void> {
    if (this.checking) return this.checking;
    if (this.stopped || process.platform !== 'linux' || path.resolve(this.opts.binary()) !== this.opts.defaultPath || !fs.existsSync(this.opts.binary())) return Promise.resolve();
    this.checking = this.update().catch(() => {
      if (!this.stopped) console.error('[codex] автообновление не удалось; повторим при следующей проверке');
    }).finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async update(): Promise<void> {
    const versionFile = path.join(this.opts.dataDir, 'codex', 'VERSION');
    const version = () => { try { return fs.readFileSync(versionFile, 'utf8').trim(); } catch { return ''; } };
    const before = version();
    if (this.opts.install) await this.opts.install();
    else await new Promise<void>((resolve, reject) => {
      const child = this.child = spawn('/bin/bash', [INSTALLER], {
        env: { ...process.env, CLAUDE_WEB_DATA_DIR: this.opts.dataDir },
        detached: true, stdio: 'ignore',
      });
      const deadline = setTimeout(() => this.terminate(child, 'SIGKILL'), 4 * 60_000).unref();
      const finish = (error?: Error) => {
        clearTimeout(deadline);
        if (this.child === child) this.child = undefined;
        if (error) reject(error); else resolve();
      };
      child.once('error', finish);
      child.once('exit', (code) => finish(code === 0 ? undefined : new Error('Codex update failed')));
    });
    const after = version();
    if (!this.stopped && after && after !== before) {
      console.log(`[codex] CLI обновлён до ${after}; новый процесс запустится после закрытия текущих чатов`);
      this.opts.onUpdated();
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.child) this.terminate(this.child, 'SIGTERM');
  }

  private terminate(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); } catch { /* Already exited. */ }
  }
}
