import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LoginBrowserError, type BrowserRuntime, type BrowserSize } from './login-browser.ts';
import { browserRouteError, registerBrowserSocket, type BrowserAccess } from './login-browser-routes.ts';

interface WorkSession {
  id: string;
  owner: string;
  touched: number;
  starting: Promise<BrowserRuntime>;
  runtime?: BrowserRuntime;
  closing?: Promise<void>;
}

/** There is one persistent Chromium profile for this single-account server. */
export class WorkBrowser {
  private session?: WorkSession;
  private stopped = false;
  private timer: NodeJS.Timeout;
  private createRuntime: (size: BrowserSize) => Promise<BrowserRuntime>;
  private isAlive: (owner: string) => boolean;

  constructor(
    createRuntime: (size: BrowserSize) => Promise<BrowserRuntime>,
    isAlive: (owner: string) => boolean,
  ) {
    this.createRuntime = createRuntime;
    this.isAlive = isAlive;
    this.timer = setInterval(() => {
      const s = this.session;
      if (s && (!isAlive(s.owner) || Date.now() - s.touched >= 10 * 60_000)) void this.close(s);
    }, 15_000).unref();
  }

  current(owner: string) {
    const s = this.session;
    return s?.owner === owner && s.runtime && !s.closing ? { id: s.id } : undefined;
  }

  async start(owner: string, size: BrowserSize) {
    let s = this.session;
    if (s && (!this.isAlive(s.owner) || s.closing)) {
      await this.close(s);
      s = this.session;
    }
    if (this.stopped || !this.isAlive(owner)) throw new LoginBrowserError(503, 'Сессия браузера недоступна');
    if (s && s.owner !== owner) throw new LoginBrowserError(409, 'Браузер открыт в другом сеансе AI-web');
    if (!s) {
      const width = Math.max(360, Math.min(1440, Math.round(size.width)));
      const height = Math.max(480, Math.min(1800, Math.round(size.height)));
      const starting = this.createRuntime({ width, height }).then(async (runtime) => {
        try {
          await runtime.open('about:blank');
          return runtime;
        } catch (error) {
          await runtime.close().catch(() => {});
          throw error;
        }
      });
      const created: WorkSession = { id: randomUUID(), owner, touched: Date.now(), starting };
      s = this.session = created;
      void starting.then((runtime) => {
        created.runtime = runtime;
        runtime.onExit?.(() => { void this.close(created); });
      }, () => { if (this.session === created && !created.closing) this.session = undefined; });
    }
    try { await s.starting; } catch { throw new LoginBrowserError(503, 'Не удалось запустить Chromium. Проверьте установку браузера на сервере.'); }
    if (s.closing || !this.isAlive(owner)) throw new LoginBrowserError(409, 'Сеанс браузера закрыт');
    s.touched = Date.now();
    return { id: s.id };
  }

  private require(id: string, owner: string) {
    const s = this.session;
    if (!s || s.id !== id || s.owner !== owner) throw new LoginBrowserError(404, 'Сеанс браузера не найден');
    return s;
  }

  connection(id: string, owner: string) {
    const s = this.require(id, owner);
    if (!s.runtime || s.closing || !this.isAlive(owner)) throw new LoginBrowserError(409, 'Сеанс браузера недоступен');
    s.touched = Date.now();
    return s.runtime;
  }

  async end(id: string, owner: string) { await this.close(this.require(id, owner)); }

  private close(s: WorkSession) {
    s.closing ??= s.starting.then((runtime) => runtime.close()).catch(() => {}).finally(() => {
      if (this.session === s) this.session = undefined;
    });
    return s.closing;
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.session) await this.close(this.session);
  }
}

export function registerWorkBrowserRoutes(app: FastifyInstance, options: BrowserAccess & {
  manager: WorkBrowser;
  available(): { available: boolean; reason?: string };
}) {
  const { manager, owner } = options;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const base = '/api/work-browser';
  app.get(base, async (req) => ({ ...options.available(), session: manager.current(owner(req)) }));
  app.post(base, async (req, reply) => {
    const available = options.available();
    if (!available.available) return reply.code(503).send({ error: available.reason || 'Браузер недоступен' });
    const body = (req.body ?? {}) as Partial<BrowserSize>;
    try {
      return await manager.start(owner(req), {
        width: typeof body.width === 'number' && Number.isFinite(body.width) ? body.width : 1200,
        height: typeof body.height === 'number' && Number.isFinite(body.height) ? body.height : 800,
      });
    } catch (e) { return browserRouteError(reply, e); }
  });
  app.get(base + '/:id/connection', async (req, reply) => {
    try { return { password: manager.connection(idOf(req), owner(req)).password }; }
    catch (e) { return browserRouteError(reply, e); }
  });
  app.post(base + '/:id/clipboard', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const id = idOf(req);
    const login = owner(req);
    try {
      const runtime = manager.connection(id, login);
      if (!runtime.readClipboard) throw new LoginBrowserError(503, 'Для копирования обновите установку Chromium на сервере.');
      const text = await runtime.readClipboard();
      manager.connection(id, login); // The login may have been revoked during the read.
      if (!text) throw new LoginBrowserError(422, 'В буфере Chromium нет текста. Сначала скопируйте текст внутри браузера.');
      return { text };
    } catch (e) { return browserRouteError(reply, e); }
  });
  app.post(base + '/:id/close', async (req, reply) => {
    try { await manager.end(idOf(req), owner(req)); return { ok: true }; }
    catch (e) { return browserRouteError(reply, e); }
  });
  registerBrowserSocket(app, base + '/:id/ws', {
    ...options,
    connection: (id, owner) => manager.connection(id, owner),
    onRevoked: (id, owner) => manager.end(id, owner),
    onPong: (id, owner) => { manager.connection(id, owner); },
  });
}
