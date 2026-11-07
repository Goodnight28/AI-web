import net from 'node:net';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { LoginBrowser, LoginBrowserError } from './login-browser.ts';
import { validLoginUrl } from './login-browser-runtime.ts';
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
  app.post('/api/login-browser', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.provider !== 'claude' && b.provider !== 'codex') return reply.code(400).send({ error: 'Выберите Claude или Codex' });
    const available = options.available();
    if (!available.available) return reply.code(503).send({ error: available.reason || 'Браузер недоступен' });
    try {
      return await manager.start(b.provider, options.owner(req), { width: typeof b.width === 'number' ? b.width : 1000, height: typeof b.height === 'number' ? b.height : 740 }, typeof b.requestId === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(b.requestId) ? b.requestId : undefined);
    } catch (e) { return error(reply, e); }
  });
  app.get('/api/login-browser/:id', async (req, reply) => {
    try { return manager.status(idOf(req), options.owner(req)); } catch (e) { return error(reply, e); }
  });
  app.get('/api/login-browser/:id/authorization-url', async (req, reply) => {
    try {
      const url = manager.authorizationUrl(idOf(req), options.owner(req));
      if (!validLoginUrl(url)) throw new LoginBrowserError(502, 'Недопустимая ссылка для входа.');
      return reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').redirect(url);
    } catch (e) { return error(reply, e); }
  });
  app.get('/api/login-browser/:id/connection', async (req, reply) => {
    try { return { password: manager.connection(idOf(req), options.owner(req)).password }; } catch (e) { return error(reply, e); }
  });
  app.post('/api/login-browser/:id/cancel', async (req, reply) => {
    try { await manager.cancel(idOf(req), options.owner(req)); return { ok: true }; } catch (e) { return error(reply, e); }
  });
  app.post('/api/login-browser/:id/code', async (req, reply) => {
    try {
      manager.submitCode(idOf(req), options.owner(req), String((req.body as any)?.code ?? ''));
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
  connection(id: string, owner: string): { port: number };
  onRevoked(id: string, owner: string): Promise<void>;
  onPong?(id: string, owner: string): void;
}) {
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  app.register(async (f) => {
    f.get(route, {
      websocket: true,
      preValidation: async (req, reply) => {
        if (!req.headers.origin || !options.origins().has(req.headers.origin)) return reply.code(403).send({ error: 'bad origin' });
        try { options.connection(idOf(req), options.owner(req)); } catch (e) { return browserRouteError(reply, e); }
      },
    }, (socket, req) => {
      const id = idOf(req); const owner = options.owner(req);
      let endpoint: { port: number };
      try { endpoint = options.connection(id, owner); } catch { socket.close(4004, 'not found'); return; }
      const peer = net.connect(endpoint.port, '127.0.0.1');
      let drain: NodeJS.Timeout | undefined;
      const ping = setInterval(() => {
        if (!options.isAlive(owner)) {
          socket.close(4001, 'session ended');
          void options.onRevoked(id, owner).catch(() => {});
        } else socket.ping();
      }, options.sessionCheckMs ?? 15_000);
      socket.on('pong', () => {
        if (!options.isAlive(owner)) return;
        try { options.onPong?.(id, owner); } catch { /* browser already closed */ }
      });
      socket.on('message', (raw) => {
        if (!options.isAlive(owner)) { socket.close(4001, 'session ended'); return; }
        if (peer.writableLength > 256 * 1024) { socket.close(4008, 'too much input'); return; }
        const data = Array.isArray(raw) ? Buffer.concat(raw) : raw instanceof ArrayBuffer ? Buffer.from(raw) : raw;
        peer.write(data);
      });
      peer.on('data', (data) => {
        if (socket.readyState !== 1) return;
        socket.send(data, { binary: true });
        if (socket.bufferedAmount > 2 * 1024 * 1024 && !drain) {
          peer.pause();
          drain = setInterval(() => {
            if (socket.bufferedAmount > 256 * 1024) return;
            clearInterval(drain); drain = undefined; peer.resume();
          }, 50);
        }
      });
      peer.on('error', () => socket.close(1011, 'connection unavailable'));
      peer.on('close', () => { if (socket.readyState === 1) socket.close(1000, 'browser closed'); });
      socket.on('error', () => peer.destroy());
      socket.on('close', () => { clearInterval(ping); clearInterval(drain); peer.destroy(); });
    });
  });
}
