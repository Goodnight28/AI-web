import http from 'node:http';
import { CONTROL_SOCKET } from './config.ts';

export function controlCall<T>(method: 'GET' | 'POST', url: string, body?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
  // Fastify refuses an empty JSON body: every POST carries an object.
  const data = method === 'POST' ? JSON.stringify(body ?? {}) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: CONTROL_SOCKET,
        method,
        path: url,
        headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('error', reject);
        res.on('end', () => {
          let json: any = {};
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          if ((res.statusCode || 500) >= 400) reject(new Error(json.error || `HTTP ${res.statusCode}`));
          else resolve(json as T);
        });
      },
    );
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('Сервис не ответил вовремя')));
    req.on('error', (err: NodeJS.ErrnoException) => {
      const down = err.code === 'ENOENT' || err.code === 'ECONNREFUSED';
      reject(down ? new Error(`сервис не отвечает (${CONTROL_SOCKET}): он запущен и перезапущен после обновления?`) : err);
    });
    req.end(data);
  });
}
