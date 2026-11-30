import { createHash, randomBytes } from 'node:crypto';

export interface BrowserLoginState { state: 'starting' | 'waiting' | 'error'; code?: string; name?: string; error?: string }
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export class BrowserLogin {
  state?: BrowserLoginState;
  private attempt?: { id?: string; verifier: string; controller: AbortController; url?: string };
  private timer?: ReturnType<typeof setTimeout>;
  private site: string; private name: string; private fetch: Fetch; private open: (url: string) => Promise<void>; private changed: () => void; private complete: () => void;
  constructor(site: string, name: string, fetch: Fetch, open: (url: string) => Promise<void>, changed: () => void, complete: () => void) { this.site=site;this.name=name;this.fetch=fetch;this.open=open;this.changed=changed;this.complete=complete; }

  async start() {
    if (this.state?.state === 'starting' || this.state?.state === 'waiting') return;
    this.cancel();
    const attempt = { verifier: randomBytes(32).toString('base64url'), controller: new AbortController() } as NonNullable<BrowserLogin['attempt']>;
    this.attempt = attempt;
    this.state = { state: 'starting' }; this.changed();
    try {
      const data = await this.request('/api/auth/desktop/start', { challenge: createHash('sha256').update(attempt.verifier).digest('base64url'), name: this.name }, attempt);
      if (this.attempt !== attempt) return;
      if (!/^[A-Za-z0-9_-]{43}$/.test(data.id) || !/^\d{6}$/.test(data.code) || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now() || data.expiresAt > Date.now() + 10 * 60_000) throw new Error('Сервер вернул некорректный запрос входа');
      attempt.id = data.id; attempt.url = this.site + '/desktop-login?request=' + data.id;
      this.state = { state: 'waiting', code: data.code, name: this.name }; this.changed();
      await this.open(attempt.url);
      if (this.attempt === attempt) this.poll(attempt, data.expiresAt);
    } catch (error) { this.failed(attempt, error); }
  }
  async reopen() { if (this.attempt?.url) await this.open(this.attempt.url); }
  callback(id: string) { return this.attempt?.id === id && this.state?.state === 'waiting'; }
  cancel() {
    clearTimeout(this.timer);
    const previous = this.attempt; this.attempt = undefined;
    previous?.controller.abort(); this.state = undefined;
    if (previous?.id) void this.fetch(this.site + '/api/auth/desktop/cancel', { method: 'POST', headers: this.headers(), redirect: 'error', signal: AbortSignal.timeout(5000), body: JSON.stringify({ id: previous.id, verifier: previous.verifier }) }).catch(() => {});
    this.changed();
  }
  private headers() { return { 'content-type': 'application/json', 'x-cw': '1', origin: this.site }; }
  private async request(route: string, body: unknown, attempt: NonNullable<BrowserLogin['attempt']>) {
    const response = await this.fetch(this.site + route, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), credentials: 'include', redirect: 'error', signal: AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(10000)]) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || (response.status === 404 ? 'Обновите сервер AI-web для входа через браузер' : 'Не удалось выполнить вход'));
    return data;
  }
  private poll(attempt: NonNullable<BrowserLogin['attempt']>, expiresAt: number) {
    this.timer = setTimeout(async () => {
      if (this.attempt !== attempt) return;
      try {
        if (Date.now() >= expiresAt) throw new Error('Время входа истекло. Начните заново');
        const data = await this.request('/api/auth/desktop/poll', { id: attempt.id, verifier: attempt.verifier }, attempt);
        if (this.attempt !== attempt) return;
        if (data.state === 'complete') { this.attempt = undefined; this.state = undefined; this.changed(); this.complete(); }
        else if (data.state === 'pending') this.poll(attempt, expiresAt);
        else throw new Error('Не удалось проверить результат входа');
      } catch (error) { this.failed(attempt, error); }
    }, 1000);
  }
  private failed(attempt: NonNullable<BrowserLogin['attempt']>, error: unknown) {
    if (this.attempt !== attempt) return;
    this.cancel();
    this.state = { state: 'error', error: error instanceof Error ? error.message : 'Не удалось открыть браузер' }; this.changed();
  }
}
