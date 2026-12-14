import { authKey } from './network.ts';
import { INVITE_TTL } from './members.ts';

const API = 'https://api.tailscale.com/api/v2';
const KEYS = API + '/tailnet/-/keys';
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

export interface TailscaleOAuth {
  clientId: string;
  clientSecret: string;
  tag: string;
}

export interface EnrollmentKey {
  id: string;
  key: string;
  expiresAt: number;
}

export class KeyError extends Error {}

// Access tokens are scoped to one tag, used only for the current operation and never persisted.
export async function authKeys(config: TailscaleOAuth, signal: AbortSignal) {
  const { clientId, clientSecret, tag } = config;
  if (!validId(clientId) || !/^tskey-client-[\w-]{12,512}$/.test(clientSecret) || !/^tag:[a-z][a-z0-9-]{0,62}$/.test(tag)) {
    throw new KeyError('Проверьте Client ID, Client secret и тег вида tag:ai-web-member.');
  }
  async function request(url: string, init: RequestInit) {
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    } catch { throw new KeyError('Tailscale не ответил. Проверьте соединение и список ключей в панели Tailscale.'); }
  }

  const response = await request(API + '/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret,
      scope: 'auth_keys', tags: tag }),
  });
  const result = await response.json().catch(() => null);
  const token = result?.access_token;
  if (!response.ok || typeof token !== 'string' || !token || /\s/.test(token) ||
      (result.scope !== undefined && result.scope !== 'auth_keys')) {
    throw new KeyError('Tailscale не подтвердил доступ. Проверьте OAuth, право Auth Keys → Write и тег участника.');
  }
  const headers = { authorization: 'Bearer ' + token };

  async function revoke(id: string) {
    if (!validId(id)) throw new KeyError('Неверный ID ключа Tailscale.');
    const res = await request(KEYS + '/' + id, { method: 'DELETE', headers });
    // Tailscale removes single-use keys after enrollment.
    if (!res.ok && res.status !== 404) throw new KeyError('Проверьте отзыв ключа в панели Tailscale.');
  }

  async function issue(): Promise<EnrollmentKey> {
    const res = await request(KEYS, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [tag] } } },
        expirySeconds: INVITE_TTL / 1000, description: 'AI-web invite',
      }),
    });
    if (!res.ok) throw new KeyError('Не удалось выпустить ключ. Проверьте тег и право Auth Keys → Write в Tailscale.');
    const data = await res.json().catch(() => null);
    const expiresAt = Date.parse(data?.expires);
    const rights = data?.capabilities?.devices?.create;
    if (!validId(data?.id) || !authKey(data.key) || !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now() || expiresAt > Date.now() + INVITE_TTL + 30_000 ||
        rights?.reusable !== false || rights.ephemeral !== false || rights.preauthorized !== true ||
        !Array.isArray(rights.tags) || rights.tags.length !== 1 || rights.tags[0] !== tag) {
      if (validId(data?.id)) await revoke(data.id);
      throw new KeyError('Tailscale не подтвердил параметры одноразового ключа. Проверьте ключи в панели Tailscale.');
    }
    return { id: data.id, key: data.key, expiresAt };
  }

  return { issue, revoke };
}
