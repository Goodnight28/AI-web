import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { DEFAULT_CONFIG, type TelegramBinding } from './config.ts';
import { telegramSettingsRoutes, type TelegramRole } from './telegram-settings.ts';

const token = (id: number, letter = 'x') => id + ':' + letter.repeat(35);
const privateMessage = (code: string, id = 19, update = 7) => ({
  update_id: update, message: { from: { id }, chat: { id, type: 'private' }, text: code },
});

function setup(t: TestContext, teamBotId?: string) {
  const app = Fastify();
  const cfg = structuredClone(DEFAULT_CONFIG);
  const owners = new Set(['A', 'B']);
  const calls: { method: string; args: any }[] = [];
  const commits: TelegramBinding[] = [];
  const verified: string[] = [];
  let respond = async (method: string, bot: string, _args: any): Promise<unknown> => {
    return method === 'getMe' ? { is_bot: true, username: 'test_' + bot, id: Number(bot), has_topics_enabled: true } : [];
  };
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    const [, bot, method] = /\/bot(\d+):[\w-]+\/(\w+)$/.exec(String(url))!;
    const args = JSON.parse(String(opts.body));
    calls.push({ method, args });
    return Response.json({ ok: true, result: await respond(method, bot, args) });
  });
  const commit = (role: TelegramRole, b: TelegramBinding) => {
    cfg[role === 'chat' ? 'chatBot' : 'telegram'] = b;
    commits.push(b);
  };
  app.addHook('onRequest', async req => {
    const owner = String(req.headers['x-test-owner'] || '');
    req.webSession = { hash: owner, id: owner };
  });
  telegramSettingsRoutes(app, {
    isAlive: hash => owners.has(hash),
    checkTotp: code => { verified.push(code); return code === '123456' ? 'ok' : code === '111111' ? 'reused' : 'wrong'; },
  }, () => cfg, commit, () => teamBotId ?? '');
  t.after(() => app.close());
  function post(path: string, payload = {}, owner = 'A') {
    return app.inject({ method: 'POST', url: '/api/telegram/' + path, headers: { 'x-test-owner': owner }, payload });
  }
  function get(owner = 'A') {
    return app.inject({ method: 'GET', url: '/api/telegram', headers: { 'x-test-owner': owner } });
  }
  return { cfg, calls, commits, owners, verified, post, get, telegram: (fn: typeof respond) => { respond = fn; } };
}

test('settings expose only connection status and name, including an older CLI binding', async t => {
  const s = setup(t);
  s.cfg.telegram = { botToken: token(1), chatId: '981' };
  const expected = { chat: { connected: false, username: null }, security: { connected: true, username: 'test_1' } };
  assert.deepEqual((await s.get()).json(), expected);
  assert.deepEqual((await s.get()).json(), expected);
  assert.equal(s.calls.length, 1);
  assert.equal((await s.get('revoked')).statusCode, 401);
  assert.equal((await s.post('chat/pair', { token: token(3) }, 'revoked')).statusCode, 401);
});

test('only the private owner message pairs, handed-off offset skips the code, repeated checks are idempotent', async t => {
  const s = setup(t);
  const start = await s.post('chat/pair', { token: token(3) });
  assert.equal(start.statusCode, 200);
  assert.ok(!start.body.includes(token(3)));
  const { code, id, username, topicsEnabled } = start.json();
  assert.equal(username, 'test_3');
  assert.equal(topicsEnabled, true);
  const resumed = await s.get();
  assert.deepEqual(resumed.json().chat.pairing, start.json());
  assert.ok(!resumed.body.includes(token(3)));
  assert.equal((await s.get('B')).json().chat.pairing, undefined);
  const path = 'chat/pair/' + id;
  assert.equal((await s.post(path + '/check', {}, 'B')).statusCode, 410);
  assert.equal((await s.post(path + '/cancel', {}, 'B')).statusCode, 410);
  assert.equal((await s.post('security/pair/' + id + '/check')).statusCode, 410);
  s.telegram(async () => [
    { ...privateMessage(code), message: { ...privateMessage(code).message, chat: { id: 19, type: 'group' } } },
    { ...privateMessage(code, 19, 8), message: { ...privateMessage(code).message, from: { id: 20 } } },
    privateMessage('wrong', 19, 9),
  ]);
  assert.deepEqual((await s.post(path + '/check')).json(), { status: 'waiting' });
  assert.equal(s.commits.length, 0);
  s.telegram(async (_method, _bot, args) => args.limit === 1 ? [] : [privateMessage(code, 19, 12)]);
  const result = await Promise.all([s.post(path + '/check'), s.post(path + '/check')]);
  for (const r of result) assert.deepEqual(r.json(), { status: 'connected' });
  assert.deepEqual(s.calls.filter(c => c.method === 'getUpdates').map(c => c.args.offset), [0, 10, 13]);
  assert.deepEqual(s.commits, [{ botToken: token(3), chatId: '19', username: 'test_3' }]);
  assert.deepEqual((await s.post(path + '/check')).json(), { status: 'connected' });
  assert.equal((await s.get()).json().chat.pairing, undefined);
  assert.equal((await s.get()).json().chat.username, 'test_3');
  assert.equal((await s.post(path + '/cancel')).statusCode, 409);
  assert.equal((await s.post('chat/disconnect')).statusCode, 200);
  assert.equal((await s.get()).json().chat.connected, false);
});

test('security replacement and disconnect require a fresh 2FA code and protect against repeated guesses', async t => {
  const s = setup(t);
  const old = { botToken: token(1), chatId: '19', username: 'old_bot' };
  s.cfg.telegram = old;
  assert.equal((await s.post('security/pair', { token: token(3) })).statusCode, 403);
  assert.equal((await s.post('security/pair', { token: token(3), totp: '111111' })).statusCode, 403);
  const start = await s.post('security/pair', { token: token(3), totp: '123456' });
  assert.equal(start.statusCode, 200);
  assert.equal(s.cfg.telegram, old);
  assert.equal((await s.post('security/pair/' + start.json().id + '/cancel')).statusCode, 200);
  assert.equal((await s.get()).json().security.pairing, undefined);
  assert.equal(s.cfg.telegram, old);
  for (let i = 0; i < 5; i++) assert.equal((await s.post('security/disconnect', { totp: '000000' })).statusCode, 403);
  assert.equal((await s.post('security/disconnect', { totp: '123456' })).statusCode, 429);
  assert.equal(s.commits.length, 0);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 15 * 60_000);
  assert.equal((await s.post('security/disconnect', { totp: '123456' })).statusCode, 200);
  assert.equal(s.cfg.telegram.botToken, '');
});

test('both roles reject the same bot identity, including rotated credentials, and reject config drift', async t => {
  const s = setup(t);
  s.cfg.telegram = { botToken: token(3), chatId: '5' };
  assert.equal((await s.post('chat/pair', { token: token(3, 'y') })).statusCode, 409);
  assert.equal((await s.post('security/pair', { token: token(3) })).statusCode, 409);
  const start = await s.post('chat/pair', { token: token(4) });
  assert.equal(start.statusCode, 200);
  assert.equal((await s.post('security/pair', { token: token(4, 'z'), totp: '123456' })).statusCode, 409);
  assert.equal((await s.post('chat/pair', { token: token(5) }, 'B')).statusCode, 409);
  s.cfg.chatBot = { botToken: token(7), chatId: '5' };
  assert.equal((await s.post('chat/pair/' + start.json().id + '/check')).statusCode, 409);
  assert.equal(s.cfg.chatBot.botToken, token(7));
  assert.equal(s.verified.length, 0);
});

test('cancel, expiry, and logout during in-flight Telegram requests cannot change the active binding', async t => {
  for (const change of ['cancel', 'expire', 'revoke']) {
    await t.test(change, async t => {
      const s = setup(t);
      const old = { botToken: token(7), chatId: '42' };
      s.cfg.chatBot = old;
      const { id, code } = (await s.post('chat/pair', { token: token(6) })).json();
      const path = 'chat/pair/' + id;
      let markHandshake!: () => void;
      const handshake = new Promise<void>(resolve => { markHandshake = resolve; });
      let allowCommit!: () => void;
      const resume = new Promise<void>(resolve => { allowCommit = resolve; });
      s.telegram(async (_method, _bot, args) => {
        if (args.limit !== 1) return [privateMessage(code)];
        markHandshake();
        await resume;
        return [];
      });
      const check = s.post(path + '/check').then(r => r.statusCode);
      await handshake;
      if (change === 'cancel') assert.equal((await s.post(path + '/cancel')).statusCode, 200);
      if (change === 'expire') {
        const now = Date.now();
        t.mock.method(Date, 'now', () => now + 180_001);
      }
      if (change === 'revoke') s.owners.delete('A');
      allowCommit();
      assert.equal(await check, change === 'revoke' ? 401 : 410);
      const restored = await s.get();
      if (change === 'revoke') assert.equal(restored.statusCode, 401);
      else assert.equal(restored.json().chat.pairing, undefined);
      assert.equal(s.cfg.chatBot, old);
      assert.equal(s.commits.length, 0);
    });
  }
});

test('malformed tokens never reach Telegram, and errors do not reveal submitted credentials', async t => {
  const s = setup(t);
  assert.equal((await s.post('chat/pair', { token: token(1) + '/getUpdates' })).statusCode, 400);
  assert.equal(s.calls.length, 0);
  s.telegram(async () => { throw new Error('Failure fetching ' + token(7)); });
  const result = await s.post('chat/pair', { token: token(7) });
  assert.equal(result.statusCode, 503);
  assert.ok(!result.body.includes(token(7)));
});

test('private bot settings cannot bind Linear or reuse the team bot', async t => {
  const s = setup(t, '3');
  s.cfg.chatBot = { botToken: token(1), chatId: '981', username: 'PrivateBot' };
  assert.equal((await s.post('linear', { groupId: -123 })).statusCode, 404);
  assert.equal((await s.post('chat/pair', { token: token(3) })).statusCode, 409);
  assert.deepEqual(s.commits, []);
  assert.deepEqual(s.calls, []);
});
