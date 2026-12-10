import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connectorOAuth, type OAuthCredentials } from './connector-oauth.ts';

const url = 'https://mcp.example/tools', issuer = 'https://auth.example';
function fixture() {
  const state = {
    saved: { revision: 'original' } as OAuthCredentials,
    issuer, resource: url, authUrl: issuer + '/auth', tokenUrl: issuer + '/token',
    requests: [] as Request[], verified: 0, rejectTools: false, rejectRefresh: false,
  };
  const check = async (u: URL) => {
    if (!['https://mcp.example', issuer].includes(u.origin)) throw new Error('PRIVATE');
  };
  const api = connectorOAuth({
    getConnector: () => ({ url, auth: 'oauth' }),
    readOAuth: () => state.saved,
    saveOAuth: (_id, value) => { state.saved = value; },
    refreshConnector: async () => { if (state.rejectTools) throw new Error('PRIVATE'); state.verified++; },
    assertPublicUrl: check,
    publicFetch: async (input, init) => {
      const req = new Request(input, init);
      await check(new URL(req.url));
      state.requests.push(req.clone());
      if (req.url === url) return new Response(null, { status: 401, headers: {
        'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example/prm", scope="read offline_access"',
      } });
      if (req.url === 'https://mcp.example/prm') return Response.json({
        resource: state.resource, authorization_servers: [issuer], scopes_supported: ['admin'],
      });
      if (req.url === issuer + '/.well-known/oauth-authorization-server') return Response.json({
        issuer: state.issuer, authorization_endpoint: state.authUrl, token_endpoint: state.tokenUrl,
        registration_endpoint: issuer + '/register', response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
      });
      if (req.url === issuer + '/register') return Response.json({ ...await req.json() as object, client_id: 'dynamic' }, { status: 201 });
      if (req.url === issuer + '/token') {
        const fields = new URLSearchParams(await req.text());
        if (fields.get('grant_type') === 'refresh_token') {
          if (state.rejectRefresh) return Response.json({ error: 'invalid_grant', error_description: 'PRIVATE' }, { status: 400 });
          return Response.json({ access_token: 'renewed', token_type: 'Bearer', expires_in: 3600 });
        }
        return Response.json({ access_token: 'first', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh' });
      }
      throw new Error('Unexpected outbound request');
    },
  });
  const begin = async () => {
    let page!: URL;
    const controller = new AbortController();
    const attempt = await api.connectorLogin('test').begin(async value => { page = new URL(value); }, controller.signal);
    const callback = new URL(page.searchParams.get('redirect_uri')!);
    callback.searchParams.set('state', page.searchParams.get('state')!);
    callback.searchParams.set('iss', issuer);
    callback.searchParams.set('code', 'one-time');
    return { page, callback, attempt, controller };
  };
  return { state, begin, token: () => api.accessToken('test') };
}

test('MCP challenge, dynamic registration, loopback PKCE, tool discovery and pinned refresh', async t => {
  const { state, begin, token } = fixture();
  const { page, callback, attempt } = await begin();
  t.after(attempt.cancel);
  assert.equal(page.origin + page.pathname, issuer + '/auth');
  assert.equal(page.searchParams.get('client_id'), 'dynamic');
  assert.equal(page.searchParams.get('scope'), 'read offline_access');
  assert.equal(page.searchParams.get('resource'), url);
  assert.equal(callback.hostname, '127.0.0.1');
  const registration = await state.requests.at(-1)!.json() as { redirect_uris: string[] };
  assert.deepEqual(registration.redirect_uris, [callback.origin + callback.pathname]);
  const forged = new URL(callback);
  forged.searchParams.set('state', 'wrong');
  assert.equal((await fetch(forged)).status, 400);
  await fetch(callback);
  await attempt.done;
  const fields = new URLSearchParams(await state.requests.at(-1)!.text());
  assert.equal(fields.get('resource'), url);
  assert.equal(fields.get('code'), 'one-time');
  assert.equal(createHash('sha256').update(fields.get('code_verifier')!).digest('base64url'), page.searchParams.get('code_challenge'));
  assert.equal(state.verified, 1);
  assert.equal(await token(), 'first');
  state.saved.expires = 0;
  state.tokenUrl = 'https://attacker.example/token';
  const count = state.requests.length;
  assert.deepEqual(await Promise.all([token(), token()]), ['renewed', 'renewed']);
  assert.equal(state.requests.length, count + 1);
  assert.equal(state.requests.at(-1)!.url, issuer + '/token');
  assert.equal(state.saved.tokens?.refresh_token, 'refresh');
  state.saved.expires = 0;
  state.rejectRefresh = true;
  await assert.rejects(token(), { status: 409 });
  assert.equal(state.saved.tokens, undefined);
});

test('manual OAuth client skips DCR and never puts its secret in the browser URL', async t => {
  const { state, begin } = fixture();
  state.saved.client = { client_id: 'manual', client_secret: 'PRIVATE', redirect_uris: [] };
  const { page, callback, attempt } = await begin();
  t.after(attempt.cancel);
  assert.equal(page.searchParams.get('client_id'), 'manual');
  assert.ok(!page.href.includes('PRIVATE'));
  assert.ok(!state.requests.some(r => r.url.endsWith('/register')));
  await fetch(callback);
  await attempt.done;
  assert.equal(state.requests.at(-1)!.headers.get('authorization'), 'Basic ' + Buffer.from('manual:PRIVATE').toString('base64'));
});

test('OAuth refuses mismatched resource/issuer and nonpublic discovery endpoints before opening Chromium', async () => {
  for (const patch of [{ resource: issuer }, { issuer: url }, { authUrl: 'http://127.0.0.1/auth' }, { tokenUrl: 'https://internal.local/token' }]) {
    const { state, begin } = fixture();
    Object.assign(state, patch);
    await assert.rejects(begin(), (e: Error) => !e.message.includes('PRIVATE'));
    assert.ok(!state.requests.some(r => r.url.endsWith('/register')));
  }
});

test('wrong callback issuer, cancellation, removal and failed tool validation leave no credentials', async t => {
  for (const mode of ['issuer', 'abort', 'removed', 'tools']) {
    const { state, begin } = fixture();
    const { callback, attempt, controller } = await begin();
    t.after(attempt.cancel);
    const rejected = assert.rejects(attempt.done, (e: Error) => !e.message.includes('PRIVATE'));
    if (mode === 'abort') controller.abort();
    else {
      if (mode === 'issuer') callback.searchParams.set('iss', url);
      if (mode === 'removed') state.saved = { revision: 'replaced' };
      if (mode === 'tools') state.rejectTools = true;
      await fetch(callback);
    }
    await rejected;
    assert.equal(state.saved.tokens, undefined);
    assert.equal(state.requests.some(r => r.url.endsWith('/token')), mode === 'tools');
  }
});
