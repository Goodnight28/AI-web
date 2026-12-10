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

function viewportDimension(value: number | undefined, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
}

function webAddress(value: unknown): string {
  const invalid = () => new LoginBrowserError(400, 'Введите адрес сайта в формате https://example.com.');
  if (typeof value !== 'string' || Buffer.byteLength(value) > 64 * 1024 || /[\x00-\x1f\x7f-\x9f\\]/u.test(value)) throw invalid();
  const address = value.trim();
  let url = address;
  if (!/^https?:\/\/[^/?#]/i.test(address)) {
    const host = address.split(/[/?#]/, 1)[0];
    if (!/^(?:localhost|[^:@\s]+\.[^:@\s]+|\[[0-9a-f:.]+\])(?::\d+)?$/iu.test(host)) throw invalid();
    url = 'https://' + address;
  }
  if (!URL.canParse(url)) throw invalid();
  return url;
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

  async start(owner: string, size: Partial<BrowserSize>) {
    let s = this.session;
    if (s && (!this.isAlive(s.owner) || s.closing)) {
      await this.close(s);
      s = this.session;
    }
    if (this.stopped || !this.isAlive(owner)) throw new LoginBrowserError(503, 'Сессия браузера недоступна');
    if (s && s.owner !== owner) throw new LoginBrowserError(409, 'Браузер открыт в другом сеансе AI-web');
    if (!s) {
      const width = viewportDimension(size.width, 1200, 320, 3840);
      const height = viewportDimension(size.height, 800, 240, 2160);
      const starting = this.createRuntime({ width, height, devicePixelRatio: size.devicePixelRatio }).then(async (runtime) => {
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
      return await manager.start(owner(req), body);
    } catch (e) { return browserRouteError(reply, e); }
  });
  app.get(base + '/:id/connection', async (req, reply) => {
    try { return { password: manager.connection(idOf(req), owner(req)).password }; }
    catch (e) { return browserRouteError(reply, e); }
  });
  app.post(base + '/:id/navigate', async (req, reply) => {
    const id = idOf(req);
    const login = owner(req);
    try {
      const runtime = manager.connection(id, login);
      const url = webAddress((req.body as { url?: unknown } | null)?.url);
      if (!runtime.navigate) throw new LoginBrowserError(503, 'Открытие вкладки недоступно.');
      await runtime.navigate(url);
      manager.connection(id, login);
      return { ok: true };
    } catch (e) { return browserRouteError(reply, e); }
  });
  app.post(base + '/:id/paste', async (req, reply) => {
    const id = idOf(req);
    const login = owner(req);
    try {
      const runtime = manager.connection(id, login);
      const text = (req.body as { text?: unknown } | null)?.text;
      if (typeof text !== 'string' || !text.length || text.includes('\0')) throw new LoginBrowserError(400, 'Для вставки нужен текст.');
      if (Buffer.byteLength(text) > 256 * 1024) throw new LoginBrowserError(413, 'Слишком много текста. Вставьте его по частям.');
      if (!runtime.setClipboard) throw new LoginBrowserError(503, 'Для вставки текста обновите установку Chromium на сервере.');
      await runtime.setClipboard(text);
      manager.connection(id, login);
      return { ok: true };
    } catch (e) { return browserRouteError(reply, e); }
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
