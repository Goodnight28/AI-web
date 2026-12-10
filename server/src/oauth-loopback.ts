import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { LoginBrowserError, type LoginAttempt } from './login-browser.ts';

interface Flow {
  url: string;
  exchange(code: string, issuer?: string): Promise<void>;
}

// One listener per interactive login. The callback URL and state never leave
// the VPS except as part of the provider's authorization request in Chromium.
export async function loopbackLogin(
  open: (url: string) => Promise<void>, signal: AbortSignal,
  prepare: (redirect: string, state: string, lifetime: AbortSignal) => Promise<Flow>,
  failed: () => LoginBrowserError,
): Promise<LoginAttempt> {
  signal.throwIfAborted();
  const state = randomBytes(32).toString('base64url');
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  let resolve!: () => void, reject!: (e: Error) => void;
  const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  let redirect = '', used = false, flow: Flow | undefined;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Connection', 'close');
    let url: URL;
    try { url = new URL(req.url ?? '/', redirect); }
    catch { res.writeHead(400).end(); return; }
    if (!flow || used || lifetime.aborted || req.method !== 'GET' || req.headers.host !== url.host
      || url.origin + url.pathname !== redirect || url.searchParams.getAll('state').length !== 1
      || url.searchParams.get('state') !== state) {
      res.writeHead(400).end(); return;
    }
    used = true;
    const code = url.searchParams.get('code');
    if (url.searchParams.has('error') || !code || !/^[!-~]{1,8192}$/.test(code)
      || url.searchParams.getAll('code').length !== 1 || url.searchParams.getAll('iss').length > 1) {
      res.writeHead(400).end('Доступ не предоставлен.');
      reject(new LoginBrowserError(403, 'Доступ не предоставлен. Повторите вход.'));
      return;
    }
    res.end('Проверяем подключение. Дождитесь подтверждения в AI-web.');
    void flow.exchange(code, url.searchParams.get('iss') ?? undefined)
      .then(resolve, error => reject(error instanceof LoginBrowserError ? error : failed()));
  });
  const abort = () => reject(new LoginBrowserError(409, 'Вход отменён.'));
  const close = () => {
    lifetime.removeEventListener('abort', abort);
    server.close();
    server.closeAllConnections();
  };
  lifetime.addEventListener('abort', abort, { once: true });
  void done.then(close, close);
  const cancel = async () => { controller.abort(); close(); };
  try {
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', ok);
    });
    lifetime.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === 'string') throw failed();
    redirect = 'http://127.0.0.1:' + address.port + '/oauth/callback';
    flow = await prepare(redirect, state, lifetime);
    lifetime.throwIfAborted();
    await open(flow.url);
    return { done, cancel };
  } catch (e) {
    await cancel();
    throw e instanceof LoginBrowserError ? e : failed();
  }
}
