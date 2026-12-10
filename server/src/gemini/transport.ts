import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, RequestError, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification } from '@agentclientprotocol/sdk';

export function geminiEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS']) delete env[name];
  return env;
}

export function connectGemini(binary: string, cwd: string, handlers?: {
  update(value: SessionNotification): void;
  permission(value: RequestPermissionRequest): Promise<RequestPermissionResponse>;
}, env = geminiEnvironment()) {
  const process = spawn(binary, ['acp'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise<void>((resolve) => process.once('close', () => resolve()));
  const connection = client()
    .onNotification('session/update', ({ params }) => handlers?.update(params))
    .onRequest('session/request_permission', ({ params }) => handlers?.permission(params) ?? { outcome: { outcome: 'cancelled' } })
    .connect(ndJsonStream(Writable.toWeb(process.stdin), Readable.toWeb(process.stdout) as unknown as ReadableStream<Uint8Array>, { maxMessageBytes: 36 * 1024 * 1024 }));
  process.on('error', (err) => connection.close(err));
  process.once('exit', () => connection.close());
  return {
    agent: connection.agent,
    closed: connection.closed,
    signal: connection.signal,
    async initialize() {
      return connection.agent.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'ai-web', title: 'AI-web', version: '1.0.0' },
      }, acpTimeout(8000));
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

export function acpTimeout(ms: number) {
  return { cancellationSignal: AbortSignal.timeout(ms), stopWaitingOnCancel: true };
}

export function geminiError(error: unknown): string {
  if (error instanceof RequestError && error.code === -32000) return 'Войдите в Gemini через Google в настройках AI-web.';
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'Antigravity CLI не установлен на сервере.';
  if (error instanceof Error && error.name === 'TimeoutError') return 'Antigravity CLI не ответил вовремя.';
  return error instanceof RequestError ? error.message : 'Не удалось выполнить запрос через Antigravity CLI.';
}
