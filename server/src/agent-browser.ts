import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LoginBrowserError, type BrowserRuntime } from './login-browser.ts';
import { browserRouteError, registerBrowserSocket, type BrowserAccess } from './login-browser-routes.ts';

type JsonObject = Record<string, unknown>;
type ReadyBrowser = BrowserRuntime & { devtools: NonNullable<BrowserRuntime['devtools']> };
type ControllerEndpoint = { port: number; password: string; close(): Promise<void> };
interface ControlLease {
  owner: string;
  client: string;
  alive(): boolean;
  lastSeen: number;
  connected: boolean;
  ready: Promise<ControllerEndpoint>;
  endpoint?: ControllerEndpoint;
  releasing?: Promise<void>;
}
interface Session {
  control?: ControlLease;
  id: string;
  starting: Promise<ReadyBrowser>;
  runtime?: ReadyBrowser;
  touched: number;
  closing?: Promise<void>;
  tab?: { targetId: string; sessionId: string };
  followHumanTab?: boolean;
  operations: Promise<unknown>;
}

const IDLE_MS = 10 * 60_000;
const CONTROL_TIMEOUT_MS = 45_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const AGENT_BROWSER_PAGE_METHODS = new Set([
  'Page.navigate', 'Page.reload', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Page.captureScreenshot',
  'Runtime.evaluate', 'DOM.getDocument', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.getBoxModel',
  'Accessibility.getFullAXTree', 'Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent',
]);

export const AGENT_BROWSER_INSTRUCTIONS = 'For visible browsing requested by the user on this AI-web server, use the isolated chat Chromium. Run `claude-web browser chats` to find the chat ID (use the ID supplied by the user when ambiguous). Then use `claude-web browser open <chat-id> [https://url]` and `claude-web browser cdp <chat-id> <method> [JSON]`; see `claude-web browser help` for examples. The user can watch Chromium or take control from the chat. While the user has control, wait for the user to return it before sending more browser commands. Use this browser instead of a separate headless instance for visible browsing.';

export function agentBrowserConfig(config?: JsonObject): JsonObject {
  const existing = typeof config?.developer_instructions === 'string' ? config.developer_instructions : '';
  return { ...config, developer_instructions: [existing, AGENT_BROWSER_INSTRUCTIONS].filter(Boolean).join('\n\n') };
}

function browserUrl(value: unknown): string {
  if (value === 'about:blank') return value;
  if (typeof value === 'string' && value.length <= 8192) {
    try {
      const url = new URL(value);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* invalid URL */ }
  }
  throw new LoginBrowserError(400, 'Укажите адрес http:// или https://');
}

/** Only one temporary agent browser is allowed at once, separate from the manual and login profiles. */
export class AgentBrowser {
  private session?: Session;
  private stopped = false;
  private timer: NodeJS.Timeout;
  private createRuntime: () => Promise<BrowserRuntime>;

  constructor(createRuntime: () => Promise<BrowserRuntime>, idleMs = IDLE_MS, controlTimeoutMs = CONTROL_TIMEOUT_MS) {
    this.createRuntime = createRuntime;
    this.timer = setInterval(() => {
      const session = this.session;
      if (!session) return;
      const lease = session.control;
      if (lease) {
        if (!lease.alive() || Date.now() - lease.lastSeen >= controlTimeoutMs) void this.dropControl(session, lease).catch(() => {});
      } else if (Date.now() - session.touched >= idleMs) void this.close(session);
    }, Math.min(idleMs, controlTimeoutMs, 5_000)).unref();
  }

  active(id: string): boolean {
    const session = this.session;
    return Boolean(session?.id === id && session.runtime && !session.closing);
  }

  async open(id: string, url?: unknown) {
    const target = url === undefined ? undefined : browserUrl(url);
    if (this.session?.closing) await this.session.closing;
    if (this.stopped) throw new LoginBrowserError(503, 'Сервис браузера остановлен');
    if (this.session) {
      const session = this.require(id);
      this.requireAgent(session);
      await session.starting;
      this.requireAgent(session);
      if (session.closing) throw new LoginBrowserError(409, 'Браузер уже закрывается');
      if (target) await this.command(id, 'Page.navigate', { url: target });
      session.touched = Date.now();
    } else {
      const starting = this.launch(target || 'about:blank');
      const session: Session = { id, starting, touched: Date.now(), operations: Promise.resolve() };
      this.session = session;
      try {
        const runtime = await starting;
        if (session.closing) throw new LoginBrowserError(409, 'Браузер уже закрывается');
        session.runtime = runtime;
        runtime.onExit?.(() => { void this.close(session); });
      } catch (error) {
        if (this.session === session && !session.closing) this.session = undefined;
        throw error;
      }
    }
    return { chatId: id, active: true, path: `/s/${id}/browser` };
  }

  private async launch(url: string): Promise<ReadyBrowser> {
    let runtime: BrowserRuntime | undefined;
    try {
      runtime = await this.createRuntime();
      if (!runtime.devtools) throw new Error('No Chromium debugging pipe');
      await runtime.open(url);
      await runtime.devtools('Browser.getVersion');
      return runtime as ReadyBrowser;
    } catch {
      await runtime?.close().catch(() => {});
      throw new LoginBrowserError(503, 'Не удалось запустить Chromium для чата');
    }
  }

  private require(id: string): Session {
    const session = this.session;
    if (!session) throw new LoginBrowserError(404, 'Браузер чата не открыт');
    if (session.id !== id) throw new LoginBrowserError(409, 'Chromium открыт в другом чате');
    if (session.closing) throw new LoginBrowserError(409, 'Браузер уже закрывается');
    return session;
  }

  connection(id: string) {
    if (!this.active(id)) throw new LoginBrowserError(404, 'Браузер чата не открыт');
    return this.session!.runtime!;
  }

  controlMode(id: string): 'agent' | 'human' {
    return this.session?.id === id && this.session.control ? 'human' : 'agent';
  }

  private requireAgent(session: Session) {
    if (session.control) throw new LoginBrowserError(409, 'Пользователь управляет браузером. Дождитесь возврата управления.');
  }

  async takeControl(id: string, owner: string, client: string, alive: () => boolean) {
    const session = this.require(id);
    if (!alive()) throw new LoginBrowserError(401, 'Сеанс входа завершён');
    const previous = session.control;
    if (previous && (previous.owner !== owner || previous.client !== client || previous.releasing)) {
      throw new LoginBrowserError(409, 'Управление браузером уже занято');
    }
    const lease = previous ?? (() => {
      // Reserve synchronously before draining operations accepted by the agent.
      const ready: Promise<ControllerEndpoint> = session.operations.then(async () => {
        const runtime = await session.starting;
        if (session.closing || created.releasing || !alive()) throw new LoginBrowserError(409, 'Передача управления отменена');
        if (!runtime.controlConnection) throw new LoginBrowserError(503, 'Управление браузером недоступно');
        return created.endpoint = await runtime.controlConnection();
      });
      const created: ControlLease = { owner, client, alive, ready, connected: false, lastSeen: Date.now() };
      return session.control = created;
    })();
    try {
      await lease.ready;
      if (this.requireControl(id, owner, client) !== lease) throw new LoginBrowserError(409, 'Передача управления отменена');
      lease.lastSeen = session.touched = Date.now();
    } catch (error) {
      await this.dropControl(session, lease);
      throw error;
    }
  }

  private requireControl(id: string, owner: string, client: string) {
    const session = this.require(id);
    const lease = session.control;
    if (!lease || lease.releasing || lease.owner !== owner || lease.client !== client) {
      throw new LoginBrowserError(409, 'У этого окна нет управления браузером');
    }
    if (!lease.alive()) throw new LoginBrowserError(401, 'Сеанс входа завершён');
    return lease;
  }

  controller(id: string, owner: string, client: string) {
    const lease = this.requireControl(id, owner, client);
    if (!lease.endpoint) throw new LoginBrowserError(409, 'Браузер ещё готовится');
    return lease.endpoint;
  }

  connectControl(id: string, owner: string, client: string) {
    const session = this.require(id);
    const lease = this.requireControl(id, owner, client);
    if (!lease.endpoint || lease.connected) throw new LoginBrowserError(409, 'Управление уже открыто или ещё не готово');
    lease.connected = true;
    lease.lastSeen = Date.now();
    return {
      validate: () => {
        if (session.control !== lease || lease.releasing || session.closing || !lease.alive()) throw new LoginBrowserError(409, 'Управление завершено');
      },
      onPong: () => {
        if (session.control === lease && !lease.releasing) lease.lastSeen = session.touched = Date.now();
      },
      onDisconnect: () => { void this.dropControl(session, lease).catch(() => {}); },
    };
  }

  async releaseControl(id: string, owner: string, client: string) {
    const session = this.require(id);
    const lease = session.control;
    if (!lease) return;
    if (lease.owner !== owner || lease.client !== client) throw new LoginBrowserError(409, 'У этого окна нет управления браузером');
    await this.dropControl(session, lease);
  }

  private async dropControl(session: Session, lease: ControlLease) {
    if (session.control !== lease) return;
    lease.releasing ??= lease.ready.catch(() => undefined).then(async endpoint => {
      try { await endpoint?.close(); }
      catch (error) {
        // If revocation cannot be confirmed, retire the whole browser.
        await this.close(session);
        throw error;
      }
    }).finally(() => {
      if (session.control === lease) {
        if (lease.endpoint) session.followHumanTab = true;
        session.control = undefined;
      }
      session.touched = Date.now();
    });
    await lease.releasing;
  }

  async command(id: string, method: unknown, raw: unknown = {}) {
    if (typeof method !== 'string' || !(AGENT_BROWSER_PAGE_METHODS.has(method) || method === 'Target.getTargets' || method === 'Target.activateTarget')) {
      throw new LoginBrowserError(400, 'Команда Chromium не поддерживается. Список команд: claude-web browser help');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LoginBrowserError(400, 'Параметры должны быть объектом JSON');
    let params = raw as JsonObject;
    if (method === 'Page.navigate') params = { url: browserUrl(params.url) };
    if (method === 'Runtime.evaluate') params = { ...params, returnByValue: params.returnByValue ?? true, awaitPromise: params.awaitPromise ?? true };
    const session = this.require(id);
    this.requireAgent(session);
    session.touched = Date.now();
    const result = session.operations.then(async () => {
      const runtime = await session.starting;
      if (session.closing) throw new LoginBrowserError(409, 'Браузер уже закрывается');
      if (method === 'Target.getTargets') return runtime.devtools(method);
      if (method === 'Target.activateTarget') {
        const targetId = typeof params.targetId === 'string' ? params.targetId : '';
        const { targetInfos } = await runtime.devtools('Target.getTargets');
        if (!Array.isArray(targetInfos) || !targetInfos.some((target) => target.type === 'page' && target.targetId === targetId)) {
          throw new LoginBrowserError(404, 'Вкладка Chromium не найдена');
        }
        const activated = await runtime.devtools(method, { targetId });
        if (session.tab?.targetId !== targetId) await this.detachTab(runtime, session);
        await this.tab(runtime, session, targetId);
        session.followHumanTab = false;
        return activated;
      }
      const tab = session.followHumanTab ? await this.humanTab(runtime, session) : await this.tab(runtime, session);
      try {
        const response = await runtime.devtools(method, params, tab.sessionId);
        session.followHumanTab = false;
        return response;
      } catch (err) {
        // If the tab was closed, the next command can attach to a remaining page.
        if (err instanceof Error && /session.*(?:not found|closed)|target.*(?:not found|closed)/i.test(err.message)) session.tab = undefined;
        throw err;
      }
    });
    session.operations = result.catch(() => {});
    return result;
  }

  private async humanTab(runtime: ReadyBrowser, session: Session) {
    // The operator may have switched tabs or closed the old target. Resolve the
    // foreground page once, before issuing any command with side effects.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { targetInfos } = await runtime.devtools('Target.getTargets');
      const pages: string[] = Array.isArray(targetInfos) ? targetInfos
        .filter(t => t.type === 'page' && !t.subtype && typeof t.targetId === 'string').map(t => t.targetId) : [];
      if (!pages.length) throw new LoginBrowserError(404, 'В Chromium нет открытых вкладок');
      let target = pages[0];
      if (pages.length > 1) {
        const sample = pages.slice(0, 16);
        const states = await Promise.all(sample.map(targetId => this.observeTab(runtime, targetId)));
        const visible = states.filter(state => state?.visible);
        const focused = visible.filter(state => state?.focused);
        const observedAll = pages.length === sample.length && states.every(state => state !== undefined);
        const selected = focused.length === 1 ? focused[0] : observedAll && visible.length === 1 ? visible[0] : undefined;
        if (!selected) {
          if (attempt === 0) continue;
          throw new LoginBrowserError(409, 'Не удалось определить открытую пользователем вкладку. Выберите вкладку через Target.activateTarget.');
        }
        target = selected.targetId;
      }
      if (session.tab?.targetId !== target) await this.detachTab(runtime, session);
      try { return await this.tab(runtime, session, target); }
      catch (error) {
        // Retry target discovery only. Never replay a possibly executed input.
        if (attempt > 0) throw error;
      }
    }
    throw new LoginBrowserError(404, 'Вкладка Chromium закрыта');
  }

  private async observeTab(runtime: ReadyBrowser, targetId: string) {
    let sessionId: string | undefined;
    try {
      const attached = await runtime.devtools('Target.attachToTarget', { targetId, flatten: true });
      if (typeof attached.sessionId !== 'string') return;
      sessionId = attached.sessionId;
      const observation = await runtime.devtools('Runtime.evaluate', {
        expression: '({ visible: document.visibilityState === "visible", focused: document.hasFocus() })',
        returnByValue: true, throwOnSideEffect: true, timeout: 500,
      }, sessionId);
      const view = (observation.result as { value?: { visible?: boolean; focused?: boolean } } | undefined)?.value;
      if (typeof view?.visible === 'boolean' && typeof view.focused === 'boolean') return { targetId, ...view };
    } catch { /* A tab may close or navigate while we inspect it. */ }
    finally {
      if (sessionId) await runtime.devtools('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  }

  private async tab(runtime: ReadyBrowser, session: Session, targetId?: string) {
    if (session.tab) return session.tab;
    if (!targetId) {
      const { targetInfos } = await runtime.devtools('Target.getTargets');
      targetId = Array.isArray(targetInfos) ? targetInfos.find((target) => target.type === 'page')?.targetId : undefined;
    }
    if (!targetId) throw new LoginBrowserError(404, 'В Chromium нет открытых вкладок');
    const result = await runtime.devtools('Target.attachToTarget', { targetId, flatten: true });
    if (typeof result.sessionId !== 'string') throw new Error('Не удалось подключиться к вкладке Chromium');
    return session.tab = { targetId, sessionId: result.sessionId };
  }

  private async detachTab(runtime: ReadyBrowser, session: Session) {
    const tab = session.tab;
    session.tab = undefined;
    if (tab) await runtime.devtools('Target.detachFromTarget', { sessionId: tab.sessionId }).catch(() => {});
  }

  async end(id: string) {
    const session = this.require(id);
    this.requireAgent(session);
    await this.close(session);
  }

  private close(session: Session) {
    session.closing ??= session.starting.then((runtime) => runtime.close()).catch(() => {}).finally(() => {
      if (this.session === session) this.session = undefined;
    });
    return session.closing;
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.session) await this.close(this.session);
  }
}

type Availability = () => { available: boolean; reason?: string };
const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;

export function registerAgentBrowserRoutes(app: FastifyInstance, options: BrowserAccess & {
  manager: AgentBrowser;
  available: Availability;
}) {
  const { manager } = options;
  const base = '/api/sessions/:id/browser';
  const connection = (id: string, owner: string) => {
    if (!options.isAlive(owner)) throw new LoginBrowserError(401, 'Сеанс входа завершён');
    return manager.connection(id);
  };
  app.get(base, async (req) => ({ ...options.available(), active: manager.active(idOf(req)), control: manager.controlMode(idOf(req)) }));
  app.get(base + '/connection', async (req, reply) => {
    try { return { password: connection(idOf(req), options.owner(req)).password }; }
    catch (error) { return browserRouteError(reply, error); }
  });
  const control = base + '/control/:client';
  const clientOf = (req: FastifyRequest) => {
    const client = (req.params as { client: string }).client;
    if (!UUID_RE.test(client)) throw new LoginBrowserError(400, 'Некорректный идентификатор окна');
    return client;
  };
  const requireAlive = (owner: string) => {
    if (!options.isAlive(owner)) throw new LoginBrowserError(401, 'Сеанс входа завершён');
  };
  app.post(control + '/take', async (req, reply) => {
    try {
      const owner = options.owner(req);
      await manager.takeControl(idOf(req), owner, clientOf(req), () => options.isAlive(owner));
      return { ok: true };
    } catch (error) { return browserRouteError(reply, error); }
  });
  app.post(control + '/release', async (req, reply) => {
    try {
      const owner = options.owner(req);
      requireAlive(owner);
      await manager.releaseControl(idOf(req), owner, clientOf(req));
      return { ok: true };
    } catch (error) { return browserRouteError(reply, error); }
  });
  const controlEndpoint = (id: string, owner: string, req: FastifyRequest) => {
    requireAlive(owner);
    return manager.controller(id, owner, clientOf(req));
  };
  app.get(control + '/connection', async (req, reply) => {
    try { return { password: controlEndpoint(idOf(req), options.owner(req), req).password }; }
    catch (error) { return browserRouteError(reply, error); }
  });
  registerBrowserSocket(app, control + '/ws', {
    ...options, connection: controlEndpoint,
    onConnect: (id, owner, req) => manager.connectControl(id, owner, clientOf(req)),
    onRevoked: async () => {},
  });
  registerBrowserSocket(app, base + '/ws', {
    ...options, connection,
    // Losing a viewer's login disconnects that viewer. The agent may still be using Chromium.
    onRevoked: async () => {},
  });
}

export function registerAgentBrowserControl(control: FastifyInstance, options: {
  manager: AgentBrowser;
  available: Availability;
  chatExists: (id: string) => boolean | Promise<boolean>;
  chats: () => { id: string; cwd: string; engine: string }[];
}) {
  const { manager } = options;
  const base = '/api/agent-browser';
  control.get(base + '/chats', async (req) => {
    const cwd = (req.query as { cwd?: unknown }).cwd;
    return { chats: options.chats().filter((chat) => {
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return true;
      const relative = path.relative(chat.cwd, cwd);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    }) };
  });
  control.post(base + '/:id/open', async (req, reply) => {
    const id = idOf(req);
    if (!UUID_RE.test(id) || !await options.chatExists(id)) return reply.code(404).send({ error: 'Чат не найден' });
    const available = options.available();
    if (!available.available) return reply.code(503).send({ error: available.reason || 'Браузер недоступен' });
    try { return await manager.open(id, (req.body as { url?: unknown } | null)?.url); }
    catch (error) { return browserRouteError(reply, error); }
  });
  control.post(base + '/:id/cdp', async (req, reply) => {
    const body = req.body as { method?: unknown; params?: unknown } | null;
    try { return await manager.command(idOf(req), body?.method, body?.params); }
    catch (error) {
      if (error instanceof LoginBrowserError) return browserRouteError(reply, error);
      return reply.code(502).send({ error: error instanceof Error ? error.message : 'Не удалось выполнить команду Chromium' });
    }
  });
  control.post(base + '/:id/close', async (req, reply) => {
    try { await manager.end(idOf(req)); return { ok: true }; }
    catch (error) { return browserRouteError(reply, error); }
  });
}
