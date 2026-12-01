// Private pipe between the native host and its bundled Node worker. Never opened on a port.
import { MAX_FRAME_BYTES } from '../../server/src/computer/protocol.ts';
let sequence = 0;
const pending = new Map<
  number,
  {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();
const waiting: { id: number; method: string; params: unknown }[] = [];
let handler: ((method: string, value: unknown) => Promise<unknown>) | undefined;
let writing = Promise.resolve();
let closed = false;
let lost = () => {};
function write(value: unknown) {
  if (closed) return;
  const line = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES)
    throw new Error('Слишком большое сообщение приложения');
  writing = writing.then(
    () =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(line, (error) =>
          error ? reject(error) : resolve(),
        );
      }),
  );
  writing.catch(() => lost());
}
export function notify(event: string, value: unknown) {
  write({ event, value });
}
export function host<T = unknown>(method: string, params: unknown): Promise<T> {
  if (closed) return Promise.reject(new Error('Нативное приложение закрыто'));
  const hostId = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(hostId);
      reject(new Error('Нативное приложение не отвечает: ' + method));
    }, 120000);
    pending.set(hostId, { resolve, reject, timer });
    write({ hostId, method, params });
  });
}
async function dispatch(value: {
  id: number;
  method: string;
  params: unknown;
}) {
  try {
    write({
      id: value.id,
      result: (await handler!(value.method, value.params)) ?? null,
    });
  } catch (error) {
    write({
      id: value.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
export function serve(fn: NonNullable<typeof handler>) {
  handler = fn;
  for (const value of waiting.splice(0)) void dispatch(value);
}
let buffer = '';
export function startPipe(onClose: () => Promise<unknown>) {
  lost = () => {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Нативное приложение закрыто'));
    }
    pending.clear();
    const timeout = setTimeout(() => process.exit(1), 5000);
    void onClose().finally(() => {
      clearTimeout(timeout);
      process.exit(0);
    });
  };
  process.stdout.on('error', lost);
  process.stdin.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) lost();
      try {
        const value = JSON.parse(line);
        if (typeof value.hostId === 'number') {
          const request = pending.get(value.hostId);
          if (request) {
            pending.delete(value.hostId);
            clearTimeout(request.timer);
            value.error
              ? request.reject(new Error(value.error))
              : request.resolve(value.result);
          }
        } else if (
          Number.isSafeInteger(value.id) &&
          typeof value.method === 'string'
        ) {
          if (handler) void dispatch(value);
          else if (waiting.length < 100) waiting.push(value);
          else lost();
        }
      } catch {
        lost();
      }
    }
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) lost();
  });
  process.stdin.on('end', lost);
  process.stdin.on('error', lost);
}
