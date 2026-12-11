import net from 'node:net';
import { remembersGoogle, setGoogleProfile, validLoginUrl } from './login-browser-runtime.ts';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { googleProviders, isGoogleProvider, LoginBrowser, LoginBrowserError } from './login-browser.ts';
import { googleStatus, disconnectGoogle, googleAccessToken } from './google-auth.ts';
import type { ProviderAccount } from './login-providers.ts';

export interface BrowserAccess {
  owner(req: FastifyRequest): string;
  origins(): Set<string>;
  isAlive(owner: string): boolean;
  sessionCheckMs?: number;
}
interface Options extends BrowserAccess {
  manager: LoginBrowser;
  claude: { status(): Promise<ProviderAccount>; logout(): Promise<void> };
  available(): { available: boolean; reason?: string };
}
export function browserRouteError(reply: FastifyReply, e: unknown) {
  return reply.code(e instanceof LoginBrowserError ? e.status : 502).send({
    error: e instanceof LoginBrowserError ? e.message : 'Не удалось выполнить действие. Попробуйте ещё раз.',
  });
}
export function registerLoginBrowserRoutes(app: FastifyInstance, options: Options) {
  const { manager } = options;
  const idOf = (req: FastifyRequest) => String((req.params as Record<string, unknown>).id);
  const error = browserRouteError;
  app.get('/api/login-browser', async (req) => ({ ...options.available(), session: manager.current(options.owner(req)) }));
  app.get('/api/claude/account', async (_req, reply) => {
    try { return await options.claude.status(); } catch (e) { return error(reply, e); }
  });
  app.post('/api/claude/logout', async (_req, reply) => {
    try { await options.claude.logout(); return { ok: true }; } catch (e) { return error(reply, e); }
  });
  let disconnecting = false;
  app.get('/api/connectors/google', async (_req, reply) => {
    try { return reply.header('Cache-Control', 'no-store').send({ ...googleStatus(), remember: remembersGoogle() }); }
    catch (e) { return error(reply, e); }
  });
  app.get('/api/connectors/google/account', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const token = await googleAccessToken();
      const response = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error();
      const { user } = await response.json() as { user?: { emailAddress?: string } };
      if (!user?.emailAddress || token !== await googleAccessToken()) throw new Error();
      return { email: user.emailAddress };
    } catch { return reply.code(502).send({ error: 'Не удалось проверить адрес аккаунта Google.' }); }
  });
  const googleBusy = () => disconnecting || googleProviders.some(provider => manager.isLoggingIn(provider));
  app.post('/api/connectors/google/profile', async (req, reply) => {
    const remember = (req.body as { remember?: unknown } | undefined)?.remember;
    if (typeof remember !== 'boolean') return reply.code(400).send({ error: 'Выберите режим входа.' });
    if (googleBusy()) return reply.code(409).send({ error: 'Сначала закройте окно входа в Google.' });
    try { setGoogleProfile(remember); return { remember }; }
    catch (e) { return error(reply, e); }
  });
  app.post('/api/connectors/google/disconnect', async (_req, reply) => {
    if (googleBusy()) {
      return reply.code(409).send({ error: 'Сначала завершите настройку Google.' });
    }
    disconnecting = true;
    try { setGoogleProfile(false); await disconnectGoogle(); return { ok: true }; }
    catch (e) { return error(reply, e); }
    finally { disconnecting = false; }
  });
  app.post('/api/login-browser/:id/google-client', async (req, reply) => {
    const field = (req.body as { field?: unknown } | undefined)?.field;
    if (field !== 'id' && field !== 'secret' && field !== 'download') return reply.code(400).send({ error: 'Выберите способ импорта.' });
    try { await manager.importGoogleClient(idOf(req), options.owner(req), field); return { ok: true }; }
    catch (e) { return error(reply, e); }
  });
  app.post('/api/login-browser', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.provider !== 'claude' && b.provider !== 'codex' && b.provider !== 'gemini' &&
        !isGoogleProvider(b.provider) && b.provider !== 'connector') {
      return reply.code(400).send({ error: 'Неизвестный сервис входа' });
    }
    if (b.provider === 'connector' && (typeof b.connectorId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(b.connectorId))) {
      return reply.code(400).send({ error: 'Выберите коннектор.' });
    }
    if (disconnecting && b.provider.startsWith('google-')) return reply.code(409).send({ error: 'Идёт отключение Google.' });
    const available = options.available();
    const manual = b.provider === 'claude' && b.manual === true;
    if (!manual && !available.available) return reply.code(503).send({ error: available.reason || 'Браузер недоступен' });
    try {
      return await manager.start(b.provider, options.owner(req), { width: typeof b.width === 'number' ? b.width : 1000, height: typeof b.height === 'number' ? b.height : 740, devicePixelRatio: typeof b.devicePixelRatio === 'number' ? b.devicePixelRatio : undefined }, typeof b.requestId === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(b.requestId) ? b.requestId : undefined, typeof b.connectorId === 'string' ? b.connectorId : undefined, manual);
    } catch (e) { return error(reply, e); }
  });
  app.get('/api/login-browser/:id', async (req, reply) => {
    try { return manager.status(idOf(req), options.owner(req)); } catch (e) { return error(reply, e); }
  });
  app.get('/api/login-browser/:id/connection', async (req, reply) => {
    try { return { password: manager.connection(idOf(req), options.owner(req)).password }; } catch (e) { return error(reply, e); }
  });
  app.post('/api/login-browser/:id/cancel', async (req, reply) => {
    try { await manager.cancel(idOf(req), options.owner(req)); return { ok: true }; } catch (e) { return error(reply, e); }
  });
  app.get('/api/login-browser/:id/authorization-url', async (req, reply) => {
    try {
      const url = manager.authorizationUrl(idOf(req), options.owner(req));
      if (!validLoginUrl(url, 'claude')) throw new LoginBrowserError(502, 'Недопустимая ссылка для входа.');
      return reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').redirect(url);
    } catch (e) { return error(reply, e); }
  });
  app.post('/api/login-browser/:id/code', async (req, reply) => {
    try {
      manager.submitCode(idOf(req), options.owner(req), (req.body as { code?: unknown } | undefined)?.code);
      return { ok: true };
    } catch (e) { return error(reply, e); }
  });
  app.post('/api/login-browser/:id/clipboard-code', async (req, reply) => {
    try {
      await manager.submitClipboardCode(idOf(req), options.owner(req));
      return { ok: true };
    } catch (e) { return error(reply, e); }
  });
  registerBrowserSocket(app, '/api/login-browser/:id/ws', {
    ...options,
    connection: (id, owner) => manager.connection(id, owner),
    onRevoked: (id, owner) => manager.cancel(id, owner),
  });
}

export function registerBrowserSocket(app: FastifyInstance, route: string, options: BrowserAccess & {
  connection(id: string, owner: string, req: FastifyRequest): { port: number };
  onConnect?(id: string, owner: string, req: FastifyRequest): { validate?(): void; onPong?(): void; onDisconnect(): void };
  onRevoked(id: string, owner: string): Promise<void>;
  onPong?(id: string, owner: string): void;
}) {
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  app.register(async (f) => {
    f.get(route, {
      websocket: true,
      preValidation: async (req, reply) => {
        if (!req.headers.origin || !options.origins().has(req.headers.origin)) return reply.code(403).send({ error: 'bad origin' });
        try {
          const owner = options.owner(req);
          if (!options.isAlive(owner)) throw new LoginBrowserError(401, 'Сеанс входа завершён');
          options.connection(idOf(req), owner, req);
        } catch (e) { return browserRouteError(reply, e); }
      },
    }, (socket, req) => {
      const id = idOf(req); const owner = options.owner(req);
      let endpoint: { port: number };
      let binding: ReturnType<NonNullable<typeof options.onConnect>> | undefined;
      try {
        if (!options.isAlive(owner)) throw new Error();
        endpoint = options.connection(id, owner, req);
        binding = options.onConnect?.(id, owner, req);
      } catch { socket.close(4004, 'not found'); return; }
      const peer = net.connect(endpoint.port, '127.0.0.1').setNoDelay(true);
      let disconnected = false;
      const disconnect = () => {
        if (disconnected) return;
        disconnected = true;
        clearInterval(ping);
        peer.destroy();
        binding?.onDisconnect();
      };
      const valid = () => {
        if (disconnected) return false;
        if (!options.isAlive(owner)) {
          disconnect();
          socket.close(4001, 'session ended');
          void options.onRevoked(id, owner).catch(() => {});
          return false;
        }
        try { binding?.validate?.(); return true; } catch {
          disconnect();
          socket.close(4004, 'control ended');
          return false;
        }
      };
      const ping = setInterval(() => { if (valid()) socket.ping(); }, options.sessionCheckMs ?? 15_000);
      socket.on('pong', () => {
        if (!valid()) return;
        try { binding?.onPong?.(); options.onPong?.(id, owner); } catch { /* browser already closed */ }
      });
      socket.on('message', (raw) => {
        if (!valid()) return;
        if (peer.writableLength > 256 * 1024) { disconnect(); socket.close(4008, 'too much input'); return; }
        const data = Array.isArray(raw) ? Buffer.concat(raw) : raw instanceof ArrayBuffer ? Buffer.from(raw) : raw;
        peer.write(data);
      });
      const onFrameSent = (error?: Error) => {
        if (error) { peer.destroy(); return; }
        if (peer.isPaused() && !peer.destroyed && socket.readyState === 1 && socket.bufferedAmount <= 256 * 1024) peer.resume();
      };
      peer.on('data', (data) => {
        if (socket.readyState !== 1) return;
        socket.send(data, { binary: true }, onFrameSent);
        if (socket.bufferedAmount > 2 * 1024 * 1024) peer.pause();
      });
      peer.on('error', () => { disconnect(); socket.close(1011, 'connection unavailable'); });
      peer.on('close', () => { disconnect(); if (socket.readyState === 1) socket.close(1000, 'browser closed'); });
      socket.on('error', disconnect);
      socket.on('close', disconnect);
    });
  });
}
