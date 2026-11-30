import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const TTL = 5 * 60_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
type Request = { challenge: string; name: string; code: string; expiresAt: number; source?: string; denied?: boolean };
export class DesktopAuthError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** Short-lived, single-use browser grants. The browser never receives the verifier. */
export class DesktopAuth {
  private requests = new Map<string, Request>();
  private starts = new Map<string, number[]>();
  private now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  start(ip: string, challenge: unknown, name: unknown) {
    if (typeof challenge !== 'string' || !TOKEN.test(challenge)) throw new DesktopAuthError(400, 'Некорректный запрос входа');
    this.prune();
    const recent = this.starts.get(ip) ?? [];
    if (recent.length >= 5 || this.requests.size >= 256) throw new DesktopAuthError(429, 'Слишком много запросов. Попробуйте позже');
    recent.push(this.now()); this.starts.set(ip, recent);
    const id = randomBytes(32).toString('base64url');
    const request: Request = {
      challenge, name: typeof name === 'string' ? name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80) || 'Mac' : 'Mac',
      code: String(randomInt(100000, 1000000)), expiresAt: this.now() + TTL,
    };
    this.requests.set(id, request);
    return { id, ...this.publicInfo(request) };
  }

  info(id: string) { return this.publicInfo(this.get(id)); }
  approve(id: string, code: unknown, source: string) {
    const request = this.get(id);
    if (request.source || request.denied) throw new DesktopAuthError(409, 'Запрос уже обработан');
    if (code !== request.code) throw new DesktopAuthError(400, 'Код подтверждения не совпадает');
    request.source = source;
  }
  deny(id: string) {
    const request = this.get(id);
    if (request.source) throw new DesktopAuthError(409, 'Запрос уже обработан');
    request.denied = true;
  }
  poll(id: string, verifier: unknown, issue: (source: string) => { token: string; maxAgeSec: number } | null) {
    const request = this.verify(id, verifier);
    if (request.denied) { this.requests.delete(id); throw new DesktopAuthError(403, 'Вход отменён в браузере'); }
    if (!request.source) return { state: 'pending' as const };
    this.requests.delete(id); // Consume before minting a session; parallel polls cannot replay it.
    const session = issue(request.source);
    if (!session) throw new DesktopAuthError(403, 'Сессия браузера завершена. Начните вход заново');
    return { state: 'complete' as const, ...session };
  }
  cancel(id: string, verifier: unknown) {
    this.verify(id, verifier);
    this.requests.delete(id);
  }
  private verify(id: string, verifier: unknown) {
    const request = this.get(id);
    if (typeof verifier !== 'string' || !TOKEN.test(verifier)) throw new DesktopAuthError(400, 'Некорректный запрос входа');
    const proof = createHash('sha256').update(verifier).digest('base64url');
    if (!timingSafeEqual(Buffer.from(proof), Buffer.from(request.challenge))) throw new DesktopAuthError(403, 'Не удалось подтвердить приложение');
    return request;
  }
  private publicInfo(request: Request) {
    return { name: request.name, code: request.code, expiresAt: request.expiresAt, state: request.denied ? 'denied' : request.source ? 'approved' : 'pending' };
  }
  private get(id: string) {
    this.prune();
    const request = TOKEN.test(id) ? this.requests.get(id) : undefined;
    if (!request) throw new DesktopAuthError(410, 'Запрос входа истёк. Начните вход из приложения заново');
    return request;
  }
  private prune() {
    const now = this.now();
    for (const [id, request] of this.requests) if (request.expiresAt <= now) this.requests.delete(id);
    for (const [ip, times] of this.starts) {
      const recent = times.filter(time => now - time < 10 * 60_000);
      if (recent.length) this.starts.set(ip, recent); else this.starts.delete(ip);
    }
  }
}
