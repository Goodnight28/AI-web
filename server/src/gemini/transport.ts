import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { client, ndJsonStream, RequestError, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification } from '@agentclientprotocol/sdk';

const MAX_STDERR = 4096;

export function geminiEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS']) delete env[name];
  return env;
}

export function connectGemini(binary: string, cwd: string, handlers?: {
  update(value: SessionNotification): void;
  permission(value: RequestPermissionRequest): Promise<RequestPermissionResponse>;
}, env = geminiEnvironment(), opts?: { skipPermissions?: boolean }) {
  const args = opts?.skipPermissions ? ['acp', '--dangerously-skip-permissions'] : ['acp'];
  const process = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderrBuf = '';
  process.stderr?.setEncoding('utf8');
  process.stderr?.on('data', (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-MAX_STDERR);
  });
  const exited = new Promise<void>((resolve) => process.once('close', () => resolve()));
  const connection = client()
    .onNotification('session/update', ({ params }) => handlers?.update(params))
    .onRequest('session/request_permission', ({ params }) => handlers?.permission(params) ?? { outcome: { outcome: 'cancelled' } })
    .connect(ndJsonStream(Writable.toWeb(process.stdin!), Readable.toWeb(process.stdout!) as unknown as ReadableStream<Uint8Array>, { maxMessageBytes: 36 * 1024 * 1024 }));
  process.on('error', (err) => connection.close(err));
  process.once('exit', () => connection.close());
  return {
    agent: connection.agent,
    closed: connection.closed,
    signal: connection.signal,
    stderr() {
      return stripVTControlCharacters(stderrBuf).trim();
    },
    async initialize(signal?: AbortSignal) {
      return connection.agent.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'ai-web', title: 'AI-web', version: '1.0.0' },
      }, acpTimeout(8000, signal));
    },
    close() {
      connection.close();
      if (!process.killed && process.exitCode === null && process.signalCode === null && process.pid) {
        process.kill('SIGTERM');
        const timeout = setTimeout(() => process.kill('SIGKILL'), 1500).unref();
        void exited.then(() => clearTimeout(timeout));
      }
      return exited;
    },
  };
}

export function acpTimeout(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return { cancellationSignal: signal ? AbortSignal.any([timeout, signal]) : timeout, stopWaitingOnCancel: true };
}

function cleanStderrDetail(stderr?: string): string | undefined {
  if (!stderr) return undefined;
  const lines = stripVTControlCharacters(stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^at\s+\S+/.test(line));
  const detail = lines.at(-1);
  if (!detail) return undefined;
  return detail.length > 240 ? detail.slice(0, 239) + '…' : detail;
}

export function geminiError(error: unknown, stderr?: string): string {
  if (error instanceof RequestError && error.code === -32000) return 'Войдите в Gemini через Google в настройках AI-web.';
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'Antigravity CLI не установлен на сервере.';
  if (error instanceof Error && error.name === 'TimeoutError') return 'Antigravity CLI не ответил вовремя.';
  if (error instanceof Error && error.name === 'AbortError') return 'Запрос отменён.';
  if (error instanceof RequestError) return error.message;
  const detail = cleanStderrDetail(stderr);
  if (detail && /not currently signed in|sign in|unauthenticated|invalid_grant/i.test(detail)) {
    return 'Войдите в Gemini через Google в настройках AI-web.';
  }
  return detail ? `Не удалось выполнить запрос через Antigravity CLI: ${detail}` : 'Не удалось выполнить запрос через Antigravity CLI.';
}
