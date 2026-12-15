import { createPublicKey, randomBytes, randomInt, verify } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import type { AuthService } from './auth.ts';
import { base32Encode, randomToken, safeEqual } from './crypto.ts';

export const MOBILE_COOKIE = '__Host-cw-mobile';
const HANDOFF = '__Host-cw-pair';
const TTL = 300_000;
const prefix = '/api/mobile/';
export const MOBILE_PUBLIC = new Set(['prepare', 'claim', 'challenge', 'verify'].map(s => prefix + s));

interface Invitation {
  id: string;
  source: string;
  expires: number;
  secret: string;
  handoff?: string;
  claim?: { key: string; name: string; code: string };
}

function publicKey(raw: string) {
  // Accept only a canonical, uncompressed P-256 point, never client-specified algorithms.
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.length !== 65 || bytes[0] !== 4 || bytes.toString('base64url') !== raw) throw Error('Invalid key');
  return createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'P-256', x: bytes.subarray(1, 33).toString('base64url'), y: bytes.subarray(33).toString('base64url'),
  } });
}

function field(req: FastifyRequest, name: string) {
  const value = (req.body as Record<string, unknown> | null)?.[name];
  return typeof value === 'string' ? value : '';
}

export function mobileRoutes(app: FastifyInstance, auth: Pick<AuthService, 'configured' | 'isAlive' | 'mobileDevices' | 'trustDevice' | 'forgetDevice' | 'mobileSession' | 'getLock'>,
  origin: () => string, closeEndedSockets: () => void, enable?: () => Promise<void>) {
  let enabling: Promise<void> | undefined;
  const pending = new Map<string, Invitation>();
  const challenges = new Map<string, { id: string; expires: number }>();
  const attempts = new Map<string, number>();
  let windowEnd = 0;
  const options = { bodyLimit: 2048 };
  function cleanup() {
    const now = Date.now();
    for (const [id, p] of pending) if (p.expires <= now || !auth.isAlive(p.source)) pending.delete(id);
    for (const [nonce, c] of challenges) if (c.expires <= now) challenges.delete(nonce);
  }

  // Management is exclusively on the IP-filtered listener, bound to the session that created the QR.
  app.get('/api/devices', async () => ({
    origin: origin(), devices: auth.mobileDevices().map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt })),
  }));
  app.post('/api/devices/revoke', options, async req => {
    auth.forgetDevice(field(req, 'id'));
    closeEndedSockets();
    return { ok: true };
  });
  app.post('/api/devices/start', options, async (req, reply) => {
    const source = req.webSession!.hash;
    if (!auth.configured || auth.getLock() || !auth.isAlive(source)) return reply.code(403).send({ error: 'Вход заблокирован' });
    if (enable && (!origin() || enabling)) {
      try {
        enabling ??= enable().finally(() => { enabling = undefined; });
        await enabling;
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
      if (!auth.isAlive(source) || auth.getLock()) return reply.code(403).send({ error: 'Сеанс завершён' });
    }
    const url = origin();
    if (!url) return reply.code(409).send({ error: 'Мобильный вход не настроен' });
    cleanup();
    for (const [id, p] of pending) if (p.source === source) pending.delete(id);
    if (pending.size >= 16 || auth.mobileDevices().length + pending.size >= 32) return reply.code(409).send({ error: 'Слишком много устройств или заявок' });
    const id = randomToken(16), secret = base32Encode(randomBytes(16));
    const expires = Date.now() + TTL;
    pending.set(id, { id, source, expires, secret });
    // The fragment never reaches Caddy logs. A 60-bit manual code still needs approval in the originating web session.
    const qr = await QRCode.toDataURL(url + '/#pair=' + secret, { width: 280, margin: 4 });
    return { id, qr, manual: secret.slice(0, 12), expires };
  });
  app.post('/api/devices/pair', options, async (req, reply) => {
    cleanup();
    const p = pending.get(field(req, 'id'));
    if (!p || p.source !== req.webSession!.hash) return reply.code(410).send({ error: 'Запрос истёк. Создайте новый QR-код.' });
    if (field(req, 'action') === 'cancel') {
      pending.delete(p.id);
      return { ok: true };
    }
    if (field(req, 'action') !== 'approve') return p.claim ? { name: p.claim.name, code: p.claim.code } : {};
    if (!origin() || !p.claim || !safeEqual(field(req, 'code'), p.claim.code)) return reply.code(409).send({ error: 'Сверьте код на телефоне' });
    pending.delete(p.id);
    const now = Date.now();
    auth.trustDevice({ id: randomToken(18), publicKey: p.claim.key, name: p.claim.name, createdAt: now, lastSeenAt: now });
    return { ok: true };
  });

  // Bound unauthenticated work and memory even when addresses change.
  app.addHook('preValidation', async (req, reply) => {
    if (!MOBILE_PUBLIC.has(req.routeOptions.url ?? '')) return;
    if (Date.now() >= windowEnd) {
      windowEnd = Date.now() + 60_000;
      attempts.clear();
    }
    const n = attempts.get(req.ip) ?? 0;
    if (n >= 100 || (!n && attempts.size >= 1024)) return reply.code(429).send({ error: 'Повторите через минуту' });
    attempts.set(req.ip, n + 1);
    if (!auth.configured || auth.getLock()) return reply.code(423).send({ error: 'Вход заблокирован на сервере' });
    cleanup();
  });

  // iOS copies cookies at installation, but not IndexedDB. This cookie cannot open a session.
  app.post(prefix + 'prepare', options, async (req, reply) => {
    const secret = field(req, 'secret');
    const p = [...pending.values()].find(p => !p.claim && !p.handoff && safeEqual(p.secret, secret));
    if (!p) return reply.code(410).send({ error: 'QR-код недействителен. Создайте новый на компьютере.' });
    p.handoff = randomToken();
    reply.header('set-cookie', HANDOFF + '=' + p.handoff + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300');
    return { ok: true };
  });
  app.post(prefix + 'claim', options, async (req, reply) => {
    const manual = field(req, 'manual').toUpperCase().replace(/[\s-]/g, '');
    const cookie = req.cookiesByName[HANDOFF] ?? '';
    const p = [...pending.values()].find(p => !p.claim && (manual ? safeEqual(p.secret.slice(0, 12), manual) : p.handoff && safeEqual(p.handoff, cookie)));
    if (!p) return reply.code(410).send({ error: 'Проверьте код или создайте новый на компьютере.' });
    const key = field(req, 'key');
    try { publicKey(key); } catch { return reply.code(400).send({ error: 'Некорректный ключ' }); }
    if (auth.mobileDevices().some(d => d.publicKey === key) || [...pending.values()].some(q => q.claim?.key === key)) {
      return reply.code(409).send({ error: 'Ключ уже используется' });
    }
    const name = /iPhone|iPad|Android/.exec(req.headers['user-agent'] ?? '')?.[0] ?? 'AI-web PWA';
    p.claim = { key, name, code: String(randomInt(1_000_000)).padStart(6, '0') };
    reply.header('set-cookie', HANDOFF + '=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
    return { code: p.claim.code };
  });
  app.post(prefix + 'challenge', options, async (req, reply) => {
    const key = field(req, 'key');
    const p = [...pending.values()].find(p => p.claim?.key === key);
    if (p?.claim) return { code: p.claim.code };
    const device = auth.mobileDevices().find(d => d.publicKey === key);
    if (!device) return { unknown: true };
    if (challenges.size >= 512) return reply.code(429).send({ error: 'Повторите через минуту' });
    const nonce = randomToken();
    challenges.set(nonce, { id: device.id, expires: Date.now() + 60_000 });
    return { nonce };
  });
  app.post(prefix + 'verify', options, async (req, reply) => {
    const nonce = field(req, 'nonce'), c = challenges.get(nonce);
    challenges.delete(nonce);
    const device = c && auth.mobileDevices().find(d => d.id === c.id);
    const signature = Buffer.from(field(req, 'signature'), 'base64url');
    if (!device || signature.length !== 64 || !verify('sha256', Buffer.from('ai-web/mobile/v1/' + nonce),
      { key: publicKey(device.publicKey), dsaEncoding: 'ieee-p1363' }, signature)) {
      return reply.code(403).send({ error: 'Не удалось подтвердить устройство' });
    }
    const session = auth.mobileSession(device.id, req.ip, req.headers['user-agent'] ?? '');
    if (!session) return reply.code(403).send({ error: 'Доступ отозван' });
    reply.header('set-cookie', MOBILE_COOKIE + '=' + session.token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + session.maxAgeSec);
    return { ok: true };
  });
}
