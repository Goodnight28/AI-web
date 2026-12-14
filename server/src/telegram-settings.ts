import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthService } from './auth.ts';
import type { Config, TelegramBinding } from './config.ts';
import { tgCall } from './telegram.ts';

export type TelegramRole = 'chat' | 'security';

const PAIR_TTL = 3 * 60_000;
const TOTP_WINDOW = 15 * 60_000;
const TOKEN = /^[1-9]\d{0,15}:[A-Za-z0-9_-]{30,128}$/;
const USERNAME = /^[A-Za-z0-9_]{1,32}$/;

interface Pairing {
  id: string;
  role: TelegramRole;
  owner: string;
  previous: TelegramBinding;
  token: string;
  username: string;
  topicsEnabled: boolean;
  code: string;
  expiresAt: number;
  offset: number;
  chatId?: string;
  connected?: boolean;
  check?: Promise<{ status: 'waiting' | 'connected' }>;
}

class SettingsError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function roleOf(req: FastifyRequest): TelegramRole {
  const { role } = req.params as { role: string };
  if (role !== 'security' && role !== 'chat') throw new SettingsError(404, 'Неизвестный бот');
  return role;
}

function binding(config: Config, role: TelegramRole): TelegramBinding {
  return role === 'chat' ? config.chatBot : config.telegram;
}

function connected(b: TelegramBinding) {
  return Boolean(b.chatId && b.botToken);
}

function botId(token: string) {
  return token.split(':', 1)[0];
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && USERNAME.test(name);
}

function pairingStep({ id, code, username, expiresAt, topicsEnabled }: Pairing) {
  return { id, code, username, expiresAt, topicsEnabled };
}

async function telegram(token: string, method: 'getUpdates' | 'getMe', body: Record<string, unknown> = {}) {
  try {
    return await tgCall(token, method, body, 6_000);
  } catch (error) {
    // Upstream errors can contain credentials. Only return messages we own.
    const reason = error instanceof Error ? error.message : '';
    if (/unauthorized|not found|conflict|webhook|\b(401|404|409)\b/i.test(reason)) {
      if (/conflict|webhook|\b409\b/i.test(reason)) throw new SettingsError(409, 'Обновления бота получает другой сервис. Освободите бота или используйте другого.');
      throw new SettingsError(409, 'Telegram отклонил токен. Проверьте его в @BotFather.');
    }
    throw new SettingsError(503, 'Telegram временно недоступен. Попробуйте ещё раз.');
  }
}

export function telegramSettingsRoutes(
  app: FastifyInstance,
  auth: Pick<AuthService, 'checkTotp' | 'isAlive'>,
  getConfig: () => Config,
  commit: (role: TelegramRole, value: TelegramBinding) => void,
  teamBotId?: () => string,
) {
  const attempts = new Map<TelegramRole, Pairing>();
  // CLI configurations predating the username field need a lookup for display.
  const legacyNames = new Map<TelegramRole, { token: string; until: number; name: Promise<string | null> }>();
  let failedCodes: number[] = [];

  function session(req: FastifyRequest) {
    const owner = req.webSession?.hash;
    if (!owner || !auth.isAlive(owner)) throw new SettingsError(401, 'Сессия завершена. Войдите снова.');
    return owner;
  }

  async function describe(role: TelegramRole, b: TelegramBinding) {
    if (!connected(b)) return { connected: false, username: null };
    if (validName(b.username)) return { connected: true, username: b.username };
    let cached = legacyNames.get(role);
    if (!cached || cached.token !== b.botToken || cached.until <= Date.now()) {
      const name = telegram(b.botToken, 'getMe').then(me => validName(me?.username) ? me.username as string : null).catch(() => null);
      cached = { token: b.botToken, until: Date.now() + 60_000, name };
      legacyNames.set(role, cached);
    }
    return { connected: true, username: await cached.name };
  }

  function authorizeChange(role: TelegramRole, current: TelegramBinding, code: unknown) {
    if (role !== 'security' || !connected(current)) return;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new SettingsError(403, 'Введите шестизначный код из приложения 2FA.');
    const now = Date.now();
    failedCodes = failedCodes.filter(at => now - at < TOTP_WINDOW);
    if (failedCodes.length >= 5) throw new SettingsError(429, 'Слишком много неверных кодов. Попробуйте через 15 минут.');
    const result = auth.checkTotp(code);
    if (result !== 'ok') {
      failedCodes.push(now);
      throw new SettingsError(403, result === 'reused' ? 'Код уже использован. Дождитесь следующего кода 2FA.' : 'Неверный код 2FA.');
    }
    failedCodes = [];
  }

  function validateCandidate(role: TelegramRole, token: string, previous: TelegramBinding, cfg: Config) {
    if (teamBotId?.() === botId(token)) throw new SettingsError(409, 'Этот бот используется командой.');
    const current = binding(cfg, role);
    if (current.botToken !== previous.botToken || current.chatId !== previous.chatId) {
      throw new SettingsError(409, 'Настройки бота изменились. Обновите страницу и повторите привязку.');
    }
    if (connected(current) && current.botToken === token) throw new SettingsError(409, 'Этот бот уже подключён с таким токеном.');
    const other = role === 'chat' ? 'security' : 'chat';
    const pending = attempts.get(other);
    if (botId(binding(cfg, other).botToken) === botId(token) ||
        (pending && !pending.connected && pending.expiresAt > Date.now() && botId(pending.token) === botId(token))) {
      throw new SettingsError(409, 'Для чатов и уведомлений безопасности нужны разные боты.');
    }
  }

  function assertPending(p: Pairing) {
    if (attempts.get(p.role) !== p || p.expiresAt <= Date.now()) throw new SettingsError(410, 'Срок привязки истёк или она отменена.');
    if (!auth.isAlive(p.owner)) throw new SettingsError(401, 'Сессия завершена. Войдите снова.');
    validateCandidate(p.role, p.token, p.previous, getConfig());
  }

  function resume(role: TelegramRole, owner: string) {
    const p = attempts.get(role);
    if (!p || p.owner !== owner || p.connected) return;
    try {
      assertPending(p);
      return pairingStep(p);
    } catch (error) {
      if (!(error instanceof SettingsError) || error.status === 401) throw error;
      attempts.delete(role);
    }
  }

  function find(req: FastifyRequest) {
    const owner = session(req);
    const p = attempts.get(roleOf(req));
    const { id } = req.params as { id: string };
    if (!p || p.owner !== owner || p.id !== id || p.expiresAt <= Date.now()) throw new SettingsError(410, 'Срок привязки истёк или она отменена.');
    return p;
  }

  async function check(p: Pairing): Promise<{ status: 'waiting' | 'connected' }> {
    assertPending(p);
    if (!p.chatId) {
      const updates = await telegram(p.token, 'getUpdates', { offset: p.offset, timeout: 0, allowed_updates: ['message'] });
      assertPending(p);
      for (const update of updates) {
        p.offset = update.update_id + 1;
        const m = update.message;
        if (m?.chat?.type === 'private' && Number.isSafeInteger(m.chat.id) && m.chat.id > 0 &&
            m.from?.id === m.chat.id && !m.from.is_bot && m.text?.trim() === p.code) {
          p.chatId = String(m.chat.id);
          break;
        }
      }
      if (!p.chatId) return { status: 'waiting' };
    }
    // Acknowledge up to and including the code. Later messages remain for the runtime poller.
    await telegram(p.token, 'getUpdates', { offset: p.offset, timeout: 0, limit: 1, allowed_updates: ['message', 'callback_query'] });
    assertPending(p);
    commit(p.role, { botToken: p.token, chatId: p.chatId, username: p.username });
    p.connected = true;
    legacyNames.delete(p.role);
    return { status: 'connected' };
  }

  app.register(async routes => {
    routes.setErrorHandler((error, _req, reply) => {
      if (error instanceof SettingsError) return reply.code(error.status).send({ error: error.message });
      // Parsing errors already carry an HTTP status. Never echo a body or token.
      const badRequest = (error as { statusCode?: number }).statusCode === 400;
      return reply.code(badRequest ? 400 : 500).send({ error: badRequest ? 'Неверный формат запроса.' : 'Не удалось сохранить или прочитать настройки Telegram.' });
    });

    routes.get('/api/telegram', async req => {
      session(req);
      const cfg = getConfig();
      const [chat, security] = await Promise.all([describe('chat', cfg.chatBot), describe('security', cfg.telegram)]);
      const owner = session(req);
      return { chat: { ...chat, pairing: resume('chat', owner) }, security: { ...security, pairing: resume('security', owner) } };
    });

    routes.post('/api/telegram/:role/pair', async req => {
      const owner = session(req);
      const role = roleOf(req);
      const body = req.body as { token?: unknown; totp?: unknown } | null;
      const token = typeof body?.token === 'string' ? body.token.trim() : '';
      if (!TOKEN.test(token)) throw new SettingsError(400, 'Введите токен бота из @BotFather.');
      const cfg = getConfig();
      const previous = { ...binding(cfg, role) };
      validateCandidate(role, token, previous, cfg);
      const prior = attempts.get(role);
      if (prior && !prior.connected && prior.owner !== owner && prior.expiresAt > Date.now() && auth.isAlive(prior.owner)) {
        throw new SettingsError(409, 'Привязка этого бота уже открыта в другой сессии.');
      }
      const me = await telegram(token, 'getMe');
      if (!me?.is_bot || String(me.id) !== botId(token) || !validName(me.username)) throw new SettingsError(400, 'Telegram не подтвердил данные бота.');
      session(req);
      validateCandidate(role, token, previous, getConfig());
      if (attempts.get(role) !== prior) throw new SettingsError(409, 'Привязка изменилась. Попробуйте ещё раз.');
      authorizeChange(role, previous, body?.totp);
      const p: Pairing = { id: randomUUID(), role, owner, previous, token, username: me.username, topicsEnabled: Boolean(me.has_topics_enabled),
        code: 'CW-' + randomBytes(12).toString('base64url'), expiresAt: Date.now() + PAIR_TTL, offset: 0 };
      attempts.set(role, p);
      setTimeout(() => { if (attempts.get(role) === p) attempts.delete(role); }, PAIR_TTL).unref();
      return pairingStep(p);
    });

    routes.post('/api/telegram/:role/pair/:id/check', async req => {
      const p = find(req);
      if (p.connected) return { status: 'connected' };
      p.check ??= check(p).catch(error => {
        // A terminal Telegram or configuration conflict cannot be resumed on a page reload.
        if (error instanceof SettingsError && error.status === 409 && attempts.get(p.role) === p) attempts.delete(p.role);
        throw error;
      }).finally(() => { p.check = undefined; });
      return p.check;
    });

    routes.post('/api/telegram/:role/pair/:id/cancel', async req => {
      const p = find(req);
      if (p.connected) throw new SettingsError(409, 'Бот уже подключён.');
      attempts.delete(p.role);
      return { ok: true };
    });

    routes.post('/api/telegram/:role/disconnect', async req => {
      session(req);
      const role = roleOf(req);
      const current = binding(getConfig(), role);
      authorizeChange(role, current, (req.body as { totp?: unknown } | null)?.totp);
      if (current.botToken || current.chatId) commit(role, { botToken: '', chatId: '' });
      attempts.delete(role);
      legacyNames.delete(role);
      return { ok: true };
    });
  });
}
