import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const INTERVAL_MS = 60 * 60_000;
const INSTALLER = path.resolve(import.meta.dirname, '../../../deploy/install-codex.sh');
const execFileAsync = promisify(execFile);
const versionCache = new Map<string, { mtimeMs: number; version?: string }>();

/** Synchronous version lookup for the managed `<dataDir>/codex/bin/codex` layout (zero child processes). */
export function readManagedCodexVersion(binaryPath: string): string | undefined {
  if (!binaryPath) return undefined;
  try {
    const v = fs.readFileSync(path.resolve(path.dirname(binaryPath), '..', 'VERSION'), 'utf8').trim();
    return /^\d+\.\d+\.\d+/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Reads `VERSION` for managed installs, falling back to cached `codex --version` for custom binaries. */
export async function readCodexCliVersion(binaryPath: string): Promise<string | undefined> {
  const managed = readManagedCodexVersion(binaryPath);
  if (managed) return managed;
  if (!binaryPath) return undefined;
  let st: fs.Stats;
  try {
    st = fs.statSync(binaryPath);
    if (!st.isFile()) return undefined;
  } catch {
    versionCache.delete(binaryPath);
    return undefined;
  }
  const cached = versionCache.get(binaryPath);
  if (cached && cached.mtimeMs === st.mtimeMs) return cached.version;
  try {
    const { stdout } = await execFileAsync(binaryPath, ['--version'], { timeout: 3000 });
    const version = /^codex-cli\s+(\S+)/i.exec(stdout.trim())?.[1] || stdout.trim() || undefined;
    versionCache.set(binaryPath, { mtimeMs: st.mtimeMs, version });
    return version;
  } catch {
    return undefined;
  }
}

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
  private lastError?: Error;
  private stopped = false;
  private opts: Options;

  constructor(opts: Options) { this.opts = opts; }

  canManage(): boolean {
    return !this.stopped && process.platform === 'linux' && path.resolve(this.opts.binary()) === this.opts.defaultPath && fs.existsSync(this.opts.binary());
  }

  installedVersion(): Promise<string | undefined> {
    return readCodexCliVersion(this.opts.binary());
  }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.check();
    this.timer = setInterval(() => { void this.check(); }, this.opts.intervalMs ?? INTERVAL_MS).unref();
  }

  check(): Promise<void> {
    if (this.checking) return this.checking;
    if (!this.canManage()) return Promise.resolve();
    this.lastError = undefined;
    this.checking = this.update().catch((err) => {
      this.lastError = err instanceof Error ? err : new Error(String(err));
      if (!this.stopped) console.error('[codex] автообновление не удалось; повторим при следующей проверке');
    }).finally(() => { this.checking = undefined; });
    return this.checking;
  }

  /** Explicit user-triggered CLI update check from Settings; surfaces errors instead of swallowing them. */
  async updateNow(): Promise<{ previousVersion?: string; version?: string; updated: boolean }> {
    if (!this.canManage()) throw new Error('Автообновление доступно только для стандартной установки Codex на Linux');
    const before = await this.installedVersion();
    await this.check();
    if (this.lastError) throw new Error('Не удалось обновить Codex CLI. Проверьте доступ сервера к npm.');
    const after = await this.installedVersion();
    return { previousVersion: before, version: after, updated: Boolean(after && after !== before) };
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
