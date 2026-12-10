import { randomUUID } from 'node:crypto';
import {
  discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization, extractWWWAuthenticateParams, refreshAuthorization, registerClient, startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { checkResourceAllowed } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import type { OAuthClientInformationFull, OAuthMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { LoginBrowserError, type LoginProviderAdapter } from './login-browser.ts';
import { loopbackLogin } from './oauth-loopback.ts';
import { publicFetch, assertPublicUrl } from './connector-fetch.ts';
import { getConnector, readOAuth, saveOAuth, refreshConnector } from './connectors.ts';

export interface OAuthCredentials {
  revision: string;
  client?: OAuthClientInformationFull;
  dynamic?: boolean;
  metadata?: OAuthMetadata;
  resource?: string;
  tokens?: OAuthTokens;
  expires?: number;
}

const failed = () => new LoginBrowserError(502, 'Не удалось подключить MCP. Проверьте адрес, настройки OAuth и поддержку PKCE.');
const reconnect = () => new LoginBrowserError(409, 'Войдите в коннектор ещё раз.');
const urlEqual = (a: string, b: string) => new URL(a).href === new URL(b).href;

interface Services {
  getConnector(id: string): { url: string; auth: string } | undefined;
  readOAuth(id: string): OAuthCredentials | undefined;
  saveOAuth(id: string, credentials: OAuthCredentials): void;
  refreshConnector(id: string): Promise<unknown>;
  publicFetch: typeof publicFetch;
  assertPublicUrl: typeof assertPublicUrl;
}

// Follow the resource server's challenge, then RFC 9728 and RFC 8414. Older
// servers without a resource document can publish metadata at their origin.
async function discover(url: string, fetchFn: typeof publicFetch, check: typeof assertPublicUrl) {
  const probe = await fetchFn(url, {
    method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'AI-web', version: '1.0' },
    } }),
  });
  const challenge = extractWWWAuthenticateParams(probe);
  await probe.body?.cancel();
  if (challenge.resourceMetadataUrl) await check(challenge.resourceMetadataUrl);
  let missing = false;
  const resourceInfo = await discoverOAuthProtectedResourceMetadata(url, challenge, async (input, init) => {
    missing = false;
    const response = await fetchFn(input, init);
    missing = response.status === 404;
    return response;
  }).catch(error => {
    if (!missing || challenge.resourceMetadataUrl) throw error;
    return undefined;
  });
  const resource = resourceInfo?.resource ?? url;
  if (!checkResourceAllowed({ requestedResource: url, configuredResource: resource })) throw failed();
  const issuer = resourceInfo?.authorization_servers?.[0] ?? new URL(url).origin;
  await check(new URL(issuer));
  const info = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  if (!info || !urlEqual(info.issuer, issuer) || !info.code_challenge_methods_supported?.includes('S256')) throw failed();
  await check(new URL(info.authorization_endpoint));
  await check(new URL(info.token_endpoint));
  if (info.registration_endpoint) await check(new URL(info.registration_endpoint));
  const scope = challenge.scope || resourceInfo?.scopes_supported?.join(' ');
  const metadata: OAuthMetadata = {
    issuer: info.issuer, authorization_endpoint: info.authorization_endpoint, token_endpoint: info.token_endpoint,
    registration_endpoint: info.registration_endpoint, response_types_supported: info.response_types_supported,
    token_endpoint_auth_methods_supported: info.token_endpoint_auth_methods_supported,
    code_challenge_methods_supported: info.code_challenge_methods_supported,
    authorization_response_iss_parameter_supported: 'authorization_response_iss_parameter_supported' in info && info.authorization_response_iss_parameter_supported === true,
  };
  return { metadata, resource, scope };
}

function grant(tokens: OAuthTokens) {
  if (!/^[!-~]{1,65536}$/.test(tokens.access_token) || tokens.token_type.toLowerCase() !== 'bearer') throw failed();
  const expires = tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
  return { tokens: { access_token: tokens.access_token, token_type: tokens.token_type, refresh_token: tokens.refresh_token }, expires };
}

export function connectorOAuth(api: Services) {
  function current(id: string, revision?: string) {
    const connector = api.getConnector(id);
    const saved = api.readOAuth(id);
    if (!connector || connector.auth !== 'oauth' || !saved || (revision && saved.revision !== revision)) throw reconnect();
    return { url: connector.url, saved };
  }

  function connectorLogin(id: string): LoginProviderAdapter {
    return {
      async begin(open, signal) {
        const { url, saved } = current(id);
        return loopbackLogin(open, signal, async (redirect, state, lifetime) => {
          const guard = () => {
            lifetime.throwIfAborted();
            if (current(id, saved.revision).url !== url) throw reconnect();
          };
          const fetchFn: typeof publicFetch = (input, init) => {
            guard();
            return api.publicFetch(input, { ...init, redirect: 'error', signal: lifetime });
          };
          const { metadata, resource, scope } = await discover(url, fetchFn, api.assertPublicUrl);
          const issuer = metadata.issuer;
          if (saved.metadata && (!urlEqual(saved.metadata.issuer, issuer)
            || !urlEqual(saved.metadata.token_endpoint, metadata.token_endpoint))) throw failed();
          const dynamic = !saved.client || !!saved.dynamic;
          if (dynamic && !metadata.registration_endpoint) {
            throw new LoginBrowserError(400, 'Этот MCP не регистрирует клиентов автоматически. Укажите Client ID из настроек сервиса.');
          }
          const client = !dynamic && saved.client ? saved.client : await registerClient(issuer, {
            metadata, scope, fetchFn, clientMetadata: {
              client_name: 'AI-web', redirect_uris: [redirect], response_types: ['code'],
              grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none',
            },
          });
          const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
            metadata, clientInformation: client, redirectUrl: redirect, resource, state, scope,
          });
          await api.assertPublicUrl(authorizationUrl);
          guard();
          return {
            url: authorizationUrl.href,
            async exchange(authorizationCode, returnedIssuer) {
              if ((metadata.authorization_response_iss_parameter_supported && !returnedIssuer)
                || (returnedIssuer !== undefined && !urlEqual(returnedIssuer, issuer))) throw failed();
              const tokens = await exchangeAuthorization(issuer, {
                metadata, clientInformation: client, authorizationCode, codeVerifier, redirectUri: redirect, resource, fetchFn,
              });
              guard();
              const revision = randomUUID();
              api.saveOAuth(id, { revision, client, dynamic, metadata, resource, ...grant(tokens) });
              // The registry needs this token for MCP initialize/tools/list.
              // Roll back only our own provisional grant if validation fails.
              const rollback = () => {
                try {
                  if (api.getConnector(id) && api.readOAuth(id)?.revision === revision) api.saveOAuth(id, saved);
                } catch { /* The registry may already be removed during shutdown. */ }
              };
              lifetime.addEventListener('abort', rollback, { once: true });
              try {
                await api.refreshConnector(id);
                lifetime.throwIfAborted();
                current(id, revision);
              } catch {
                rollback();
                throw new LoginBrowserError(502, 'Не удалось получить инструменты MCP. Проверьте доступ к сервису.');
              } finally { lifetime.removeEventListener('abort', rollback); }
            },
          };
        }, failed);
      },
    };
  }

  const pending = new Map<string, Promise<void>>();
  async function refresh(id: string, saved: OAuthCredentials) {
    const { revision, client, metadata, resource, tokens } = saved;
    try {
      if (!client || !metadata || !tokens?.refresh_token) throw reconnect();
      // Use the exact token endpoint validated at consent, never rediscover it
      // before transmitting a previously issued refresh token or client secret.
      const renewed = await refreshAuthorization(metadata.issuer, {
        metadata, clientInformation: client, resource, refreshToken: tokens.refresh_token, fetchFn: api.publicFetch,
      });
      current(id, revision);
      api.saveOAuth(id, { ...saved, ...grant(renewed) });
    } catch (e) {
      if (e instanceof InvalidGrantError || e instanceof InvalidClientError || !tokens?.refresh_token) {
        current(id, revision);
        api.saveOAuth(id, { ...saved, revision: randomUUID(), tokens: undefined, expires: undefined });
      }
      throw reconnect();
    }
  }

  async function accessToken(id: string): Promise<string> {
    const { saved } = current(id);
    if (!saved.tokens) throw reconnect();
    if (saved.expires !== undefined && saved.expires <= Date.now() + 30_000) {
      const key = saved.revision;
      let task = pending.get(key);
      if (!task) {
        task = refresh(id, saved).finally(() => pending.delete(key));
        pending.set(key, task);
      }
      await task;
    }
    const token = current(id, saved.revision).saved.tokens?.access_token;
    if (!token) throw reconnect();
    return token;
  }
  return { connectorLogin, accessToken };
}

export const { connectorLogin, accessToken } = connectorOAuth({
  getConnector, readOAuth, saveOAuth, refreshConnector, publicFetch, assertPublicUrl,
});
