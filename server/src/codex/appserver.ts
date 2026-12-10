import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import path from 'node:path';
import WebSocket from 'ws';
import { redactUrls } from './env-sync.ts';
import type { InitializeResponse } from './gen/InitializeResponse.ts';

// Клиент `codex app-server`: JSON по строке в stdin/stdout, без поля "jsonrpc".

const KILL_TIMEOUT_MS = 3000;
const EXIT_DRAIN_MS = 1000;

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; method: string };
type AppServerOptions = {
  codexPath: string;
  codexHome: string;
  args?: string[];
  env?: Record<string, string>;
  requestTimeoutMs?: number;
  killTimeoutMs?: number;
  socketPath?: string;
};

export class AppServer {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number | string, Pending>();
  private notifHandlers = new Set<(method: string, params: any) => void>();
  private requestHandler: ((method: string, params: any) => Promise<unknown>) | null = null;
  private exitHandlers: ((code: number | null) => void)[] = [];
  private buf = '';
  private _running = false;
  private _remoteHome: string | undefined;

  private opts: AppServerOptions;
  private failReason: string | null = null;

  constructor(opts: AppServerOptions) {
    this.opts = opts;
  }

  get running(): boolean {
    return this._running;
  }

  get isMac(): boolean {
    return Boolean(this.opts.socketPath);
  }

  get remoteHome(): string | undefined {
    return this._remoteHome;
  }

  async start(): Promise<void> {
    if (this.proc || this.ws) throw new Error('app-server уже запущен');
    this.buf = '';
    this.failReason = null;
    try {
      if (this.opts.socketPath) await this.connectSocket(this.opts.socketPath);
      else this.startProcess();
      const info = await this.request<InitializeResponse>('initialize', {
        clientInfo: { name: 'claude-web', title: 'Claude Web', version: '1' },
        capabilities: { experimentalApi: true },
      }, this.isMac ? 5000 : undefined);
      if (this.isMac && info?.platformOs !== 'macos') throw new Error('Подключённый Codex запущен не на macOS');
      if (this.isMac && typeof info?.codexHome === 'string' && path.posix.isAbsolute(info.codexHome)) {
        this._remoteHome = info.codexHome;
      }
      this.write({ method: 'initialized' });
    } catch (e) {
      const transport = this.ws ?? this.proc;
      this.stop();
      if (transport) this.onClosed(transport, null);
      throw e;
    }
  }

  private async connectSocket(socketPath: string): Promise<void> {
    // The HTTP upgrade goes exclusively through the private, SSH-forwarded Unix socket.
    const ws = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection(socketPath),
      handshakeTimeout: 4000,
    });
    this.ws = ws;
    ws.on('message', (data) => {
      if (this.ws === ws) this.onLine(data.toString());
    });
    ws.on('error', (e) => {
      if (this.ws === ws) this.failReason = `Соединение с Mac: ${e.message}`;
    });
    ws.once('close', () => this.onClosed(ws, null));
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () => {
        ws.off('error', reject);
        this._running = true;
        resolve();
      });
    });
  }

  private startProcess(): void {
    const proc = spawn(this.opts.codexPath, this.opts.args ?? ['app-server'], {
      env: { ...process.env, ...this.opts.env, CODEX_HOME: this.opts.codexHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    this._running = true;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d: string) => this.onData(proc, d));
    proc.stderr.setEncoding('utf8');
    // Ждём целую строку: токен URL может быть разорван между двумя data-событиями.
    const stderrLines = createInterface({ input: proc.stderr }).on('line', (line) => {
      if (line.trim()) console.error('[codex]', redactUrls(line));
    });
    let exitDrain: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      clearTimeout(exitDrain);
      // Потомок может пережить app-server и удерживать pipe: такие потоки больше не ждём.
      stderrLines.close();
      proc.stdin.destroy();
      proc.stdout.destroy();
      proc.stderr.destroy();
      this.onClosed(proc, code);
    };
    proc.stdin.on('error', () => {}); // EPIPE: завершение обработают exit/close
    proc.on('error', (e) => {
      console.error('[codex] не удалось запустить:', e.message);
      this.failReason = `Не удалось запустить codex (${this.opts.codexPath}): ${e.message}`;
      finish(null);
    });
    proc.once('exit', (code) => {
      // exit не означает EOF: сначала даём дочитать последние ответы/уведомления. close обычно придёт раньше,
      // но при унаследованных pipes восстановление не должно ждать завершения чужой программы.
      exitDrain = setTimeout(() => finish(code), EXIT_DRAIN_MS);
      exitDrain.unref();
    });
    proc.once('close', finish);
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (!this._running) return Promise.reject(new Error('app-server не запущен'));
    const id = this.nextId++;
    const ms = timeoutMs ?? this.opts.requestTimeoutMs ?? 60_000;
    let line: string;
    try {
      line = JSON.stringify(params === undefined ? { id, method } : { id, method, params });
    } catch (e) {
      return Promise.reject(new Error(`Не удалось сериализовать параметры ${method}: ${e instanceof Error ? e.message : e}`));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Таймаут ответа app-server на ${method}`));
      }, ms);
      this.pending.set(id, { resolve, reject, timer, method });
      this.writeLine(line);
    });
  }

  onNotification(h: (method: string, params: any) => void): () => void {
    this.notifHandlers.add(h);
    return () => this.notifHandlers.delete(h);
  }

  onServerRequest(h: (method: string, params: any) => Promise<unknown>): void {
    this.requestHandler = h;
  }

  onExit(h: (code: number | null) => void): () => void {
    this.exitHandlers.push(h);
    return () => {
      this.exitHandlers = this.exitHandlers.filter((x) => x !== h);
    };
  }

  stop(): void {
    this.ws?.terminate();
    const proc = this.proc;
    if (!proc) return;
    proc.kill('SIGTERM');
    const t = setTimeout(() => proc.kill('SIGKILL'), this.opts.killTimeoutMs ?? KILL_TIMEOUT_MS);
    t.unref();
    proc.once('close', () => clearTimeout(t));
  }

  private write(msg: object): void {
    this.writeLine(JSON.stringify(msg));
  }

  private writeLine(line: string): void {
    if (!this._running) return;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(line);
    else this.proc?.stdin.write(line + '\n');
  }

  private onData(proc: ChildProcessWithoutNullStreams, d: string): void {
    if (this.proc !== proc) return;
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error('[codex] не JSON:', redactUrls(line).slice(0, 200));
      return;
    }
    if (msg === null || typeof msg !== 'object') {
      console.error('[codex] неожиданное сообщение:', redactUrls(line).slice(0, 200));
      return;
    }
    this.onMessage(msg);
  }

  private onMessage(msg: any): void {
    if (msg.method !== undefined) {
      if (msg.id !== undefined) void this.answerServerRequest(msg.id, msg.method, msg.params);
      else for (const h of [...this.notifHandlers]) {
        try { h(msg.method, msg.params); } catch (e) { console.error('[codex] обработчик уведомления:', e); }
      }
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(Object.assign(new Error(`${p.method}: ${msg.error.message ?? 'ошибка app-server'}`), { code: msg.error.code, data: msg.error.data }));
    else p.resolve(msg.result);
  }

  private async answerServerRequest(id: number | string, method: string, params: any): Promise<void> {
    if (!this.requestHandler) {
      this.write({ id, error: { code: -32601, message: `Нет обработчика ${method}` } });
      return;
    }
    try {
      const result = await this.requestHandler(method, params);
      this.write({ id, result: result ?? {} });
    } catch (e) {
      this.write({ id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
    }
  }

  private onClosed(transport: ChildProcessWithoutNullStreams | WebSocket, code: number | null): void {
    if (this.proc !== transport && this.ws !== transport) return;
    this.proc = null;
    this.ws = null;
    this._running = false;
    this._remoteHome = undefined;
    const reason = this.failReason ?? 'app-server завершился';
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
    for (const h of this.exitHandlers) {
      try { h(code); } catch (e) { console.error('[codex] обработчик выхода:', e); }
    }
  }
}
