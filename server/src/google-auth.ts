import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { loopbackLogin } from './oauth-loopback.ts';
import path from 'node:path';
import { CONFIG_DIR, writeJsonSync } from './config.ts';
import { LoginBrowserError, type LoginProviderAdapter } from './login-browser.ts';

type Grant = { access: string; refresh: string; expires: number; write: boolean; sheets?: boolean };
type Client = { id: string; secret: string; revision: string; grant?: Grant };
const file = path.join(CONFIG_DIR, 'google-workspace.json');
const unavailable = () => new LoginBrowserError(409, 'Подключите Google в разделе «Коннекторы».');
const failed = () => new LoginBrowserError(502, 'Не удалось авторизоваться в Google. Проверьте настройки OAuth и повторите вход.');
const scopes = (write: boolean, sheets: boolean) => ['drive.readonly', write ? 'documents' : 'documents.readonly', ...(sheets ? ['spreadsheets'] : [])]
  .map(name => 'https://www.googleapis.com/auth/' + name);
const nonce = () => randomBytes(32).toString('base64url');
const valid = (x: unknown): x is string => typeof x === 'string' && /^[!-~]{1,8192}$/.test(x);

function read(): Client | undefined {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!valid(c.id) || !valid(c.secret) || !valid(c.revision)) throw failed();
    if (c.grant !== undefined && (!valid(c.grant.access) || !valid(c.grant.refresh)
      || !Number.isFinite(c.grant.expires) || typeof c.grant.write !== 'boolean'
      || (c.grant.sheets !== undefined && typeof c.grant.sheets !== 'boolean'))) throw failed();
    return c;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new LoginBrowserError(500, 'Не удалось прочитать настройки Google на VPS.');
  }
}

function current(revision: string) {
  const c = read();
  if (!c || c.revision !== revision) throw unavailable();
  return c;
}

export function googleStatus(): { configured: boolean; connected: boolean; write: boolean; sheets?: boolean } {
  const c = read();
  return { configured: !!c, connected: !!c?.grant, write: !!c?.grant?.write, sheets: c?.grant?.sheets === true };
}

export function saveGoogleClient(clientId: string, clientSecret: string) {
  const id = clientId.trim(), secret = clientSecret.trim();
  if (!/^[a-zA-Z0-9_-]{1,256}\.apps\.googleusercontent\.com$/.test(id) || !valid(secret) || secret.length > 512) {
    throw new LoginBrowserError(400, 'Проверьте Client ID и Client Secret приложения Google типа Desktop app.');
  }
  if (read()?.grant) throw new LoginBrowserError(409, 'Перед сменой клиента отключите Google.');
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeJsonSync(file, { id, secret, revision: randomUUID() });
}

export async function disconnectGoogle() {
  const refresh = read()?.grant?.refresh;
  // Forget locally first. A late refresh or callback must never resurrect credentials.
  fs.rmSync(file, { force: true });
  if (!refresh) return;
  await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST', body: new URLSearchParams({ token: refresh }), redirect: 'error', signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

async function exchange(client: Client, fields: Record<string, string>, write: boolean, sheets: boolean, signal?: AbortSignal): Promise<Grant> {
  const timeout = AbortSignal.timeout(20_000);
  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...fields }),
    });
    const data = await response.json() as Record<string, unknown>;
    const refreshing = fields.grant_type === 'refresh_token';
    if (!response.ok) {
      if (refreshing && data.error === 'invalid_grant') {
        current(client.revision);
        writeJsonSync(file, { id: client.id, secret: client.secret, revision: randomUUID() });
        throw unavailable();
      }
      throw failed();
    }
    const refresh = data.refresh_token ?? (refreshing ? client.grant?.refresh : undefined);
    if (!valid(data.access_token) || !valid(refresh) || typeof data.expires_in !== 'number' || data.expires_in <= 0) throw failed();
    if (!refreshing || data.scope !== undefined) {
      const granted = new Set(String(data.scope ?? '').split(/\s+/));
      if (!scopes(write, sheets).every(scope => granted.has(scope))) {
        throw new LoginBrowserError(403, 'Google не предоставил все выбранные разрешения. Повторите вход и отметьте нужные разрешения.');
      }
    }
    return { access: data.access_token, refresh, expires: Date.now() + data.expires_in * 1000, write, sheets };
  } catch (error) {
    if (error instanceof LoginBrowserError) throw error;
    throw failed();
  }
}

// Only the AI-web server refreshes tokens. Concurrent tool calls share a refresh.
const pending = new Map<string, Promise<void>>();
export async function googleAccessToken(): Promise<string> {
  const client = read();
  if (!client?.grant) throw unavailable();
  if (client.grant.expires > Date.now() + 60_000) return client.grant.access;
  let refreshing = pending.get(client.revision);
  if (!refreshing) {
    refreshing = exchange(client, { grant_type: 'refresh_token', refresh_token: client.grant.refresh }, client.grant.write, client.grant.sheets === true)
      .then(grant => writeJsonSync(file, { ...current(client.revision), grant }))
      .finally(() => pending.delete(client.revision));
    pending.set(client.revision, refreshing);
  }
  await refreshing;
  const grant = current(client.revision).grant;
  if (!grant) throw unavailable();
  return grant.access;
}

type Verify = (token: string, write: boolean) => Promise<void>;
const verifyTools: Verify = async (token, write) => {
  const { verifyGoogleMcp } = await import('./google-tools.ts');
  await verifyGoogleMcp(token, write);
};

export function googleLogin(write: boolean, sheets = false, verify: Verify = verifyTools): LoginProviderAdapter {
  return {
    async begin(open, signal) {
      signal.throwIfAborted();
      const client = read();
      if (!client) throw unavailable();
      return loopbackLogin(open, signal, async (redirect, state, lifetime) => {
        const verifier = nonce();
        const params = new URLSearchParams({
          client_id: client.id, redirect_uri: redirect, response_type: 'code', scope: scopes(write, sheets).join(' '),
          access_type: 'offline', prompt: 'consent select_account', state, code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        });
        return {
          url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params,
          async exchange(code, issuer) {
            if (issuer !== undefined && issuer !== 'https://accounts.google.com') throw failed();
            const grant = await exchange(client, {
              grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier,
            }, write, sheets, lifetime);
            lifetime.throwIfAborted();
            current(client.revision);
            await verify(grant.access, write);
            lifetime.throwIfAborted();
            current(client.revision);
            writeJsonSync(file, { ...client, revision: randomUUID(), grant });
          },
        };
      }, failed);
    },
  };
}
