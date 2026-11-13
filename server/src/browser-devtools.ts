import type { Readable, Writable } from 'node:stream';

type JsonObject = Record<string, unknown>;
export type DevToolsRequest = (method: string, params?: JsonObject, sessionId?: string) => Promise<JsonObject>;

interface PendingRequest {
  resolve: (result: JsonObject) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

/** Chromium's remote debugging pipe uses NUL-delimited JSON on inherited FDs 3 and 4. */
export class DevToolsPipe {
  private input: Writable;
  private output: Readable;
  private pending = new Map<number, PendingRequest>();
  private buffer = '';
  private nextId = 0;
  private closed = false;

  constructor(input: Writable, output: Readable) {
    this.input = input;
    this.output = output;
    output.setEncoding('utf8').on('data', (data: string) => this.receive(data));
    output.on('error', () => this.close());
    output.on('end', () => this.close());
    input.on('error', () => this.close());
  }

  readonly request: DevToolsRequest = (method, params = {}, sessionId) => {
    if (this.closed) return Promise.reject(new Error('Связь с Chromium закрыта'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Chromium не ответил вовремя'));
      }, 12_000).unref();
      this.pending.set(id, { resolve, reject, timeout });
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + '\0', (error) => {
        if (error) this.close();
      });
    });
  };

  private receive(data: string) {
    this.buffer += data;
    let end: number;
    while ((end = this.buffer.indexOf('\0')) >= 0) {
      if (end > 8 * 1024 * 1024) return this.close();
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let response: { id?: number; result?: JsonObject; error?: { message?: string } };
      try { response = JSON.parse(raw); } catch { return this.close(); }
      const item = typeof response.id === 'number' ? this.pending.get(response.id) : undefined;
      if (!item) continue;
      this.pending.delete(response.id!);
      clearTimeout(item.timeout);
      if (response.error) item.reject(new Error(response.error.message || 'Chromium отклонил команду'));
      else item.resolve(response.result ?? {});
    }
    if (this.buffer.length > 8 * 1024 * 1024) this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    this.input.destroy();
    this.output.destroy();
    for (const item of this.pending.values()) {
      clearTimeout(item.timeout);
      item.reject(new Error('Связь с Chromium закрыта'));
    }
    this.pending.clear();
  }
}
