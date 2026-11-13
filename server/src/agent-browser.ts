import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LoginBrowserError, type BrowserRuntime } from './login-browser.ts';
import { browserRouteError, registerBrowserSocket, type BrowserAccess } from './login-browser-routes.ts';

type JsonObject = Record<string, unknown>;
type ReadyBrowser = BrowserRuntime & { devtools: NonNullable<BrowserRuntime['devtools']> };
interface Session {
  id: string;
  starting: Promise<ReadyBrowser>;
  runtime?: ReadyBrowser;
  touched: number;
  closing?: Promise<void>;
  tab?: { targetId: string; sessionId: string };
  operations: Promise<unknown>;
}

const IDLE_MS = 10 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const AGENT_BROWSER_PAGE_METHODS = new Set([
  'Page.navigate', 'Page.reload', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Page.captureScreenshot',
  'Runtime.evaluate', 'DOM.getDocument', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.getBoxModel',
  'Accessibility.getFullAXTree', 'Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent',
]);

export const AGENT_BROWSER_INSTRUCTIONS = 'For visible browsing requested by the user on this AI-web server, use the isolated chat Chromium. Run `claude-web browser chats` to find the chat ID (use the ID supplied by the user when ambiguous). Then use `claude-web browser open <chat-id> [https://url]` and `claude-web browser cdp <chat-id> <method> [JSON]`; see `claude-web browser help` for examples. The user can watch the Chromium window from the chat. Use this browser instead of a separate headless instance for visible browsing.';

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

  constructor(createRuntime: () => Promise<BrowserRuntime>, idleMs = IDLE_MS) {
    this.createRuntime = createRuntime;
    this.timer = setInterval(() => {
      const session = this.session;
      if (session && Date.now() - session.touched >= idleMs) void this.close(session);
    }, Math.min(idleMs, 15_000)).unref();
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
      await session.starting;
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

  async command(id: string, method: unknown, raw: unknown = {}) {
    if (typeof method !== 'string' || !(AGENT_BROWSER_PAGE_METHODS.has(method) || method === 'Target.getTargets' || method === 'Target.activateTarget')) {
      throw new LoginBrowserError(400, 'Команда Chromium не поддерживается. Список команд: claude-web browser help');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LoginBrowserError(400, 'Параметры должны быть объектом JSON');
    let params = raw as JsonObject;
    if (method === 'Page.navigate') params = { url: browserUrl(params.url) };
    if (method === 'Runtime.evaluate') params = { ...params, returnByValue: params.returnByValue ?? true, awaitPromise: params.awaitPromise ?? true };
    const session = this.require(id);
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
        return activated;
      }
      const tab = await this.tab(runtime, session);
      try {
        return await runtime.devtools(method, params, tab.sessionId);
      } catch (err) {
        // If the tab was closed, the next command can attach to a remaining page.
        if (err instanceof Error && /session.*(?:not found|closed)|target.*(?:not found|closed)/i.test(err.message)) session.tab = undefined;
        throw err;
      }
    });
    session.operations = result.catch(() => {});
    return result;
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

  async end(id: string) { await this.close(this.require(id)); }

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
  app.get(base, async (req) => ({ ...options.available(), active: manager.active(idOf(req)) }));
  app.get(base + '/connection', async (req, reply) => {
    try { return { password: connection(idOf(req), options.owner(req)).password }; }
    catch (error) { return browserRouteError(reply, error); }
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
