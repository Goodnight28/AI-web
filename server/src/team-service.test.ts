import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { Team, teamRoutes } from './team/service.ts';
import { tailDial, TEAM_PORT } from './team/network.ts';
import { certificate, generateCertificate, invitation, inviteCode } from './team/peers.ts';

const key = 'tskey-auth-1234567890123456';
const botToken = '333:' + 'b'.repeat(32);
const address = '100.77.88.99';
async function until(predicate: () => boolean) {
  for (let i = 0; i < 180; i++) {
    if (predicate()) return;
    await delay(50);
  }
  assert.fail('Timed out: ' + predicate.toString());
}

test('Tailscale LocalAPI: only private destinations and upgraded tunnels, no direct fallback', async t => {
  const dir = mkdtempSync('/tmp/aiw-');
  const path = join(dir, 'cli');
  const api = createServer();
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  api.on('upgrade', (req, stream) => {
    assert.equal(req.headers['dial-port'], String(TEAM_PORT));
    assert.equal(req.url, '/localapi/v0/dial');
    assert.equal(req.method, 'POST');
    if (req.headers['dial-host'] !== address) return stream.end('HTTP/1.1 200 OK\r\nDial-Self: true\r\n\r\n');
    stream.write('HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: ts-dial\r\n\r\n');
    stream.once('data', data => stream.end(data));
  });
  api.listen(path);
  await once(api, 'listening');
  const signal = AbortSignal.timeout(3000);
  for (const host of ['127.0.0.1', '100.100.100.100', '100.128.0.1', 'google.com']) {
    assert.throws(() => tailDial(path, host, signal));
  }
  await assert.rejects(tailDial(path, '100.64.1.1', signal));
  const socket = await tailDial(path, address, signal);
  socket.write('hello');
  assert.equal((await once(socket, 'data'))[0].toString(), 'hello');
  socket.destroy();
});

test('one receiver and two participants use separate AI-web instances, private Telegram proofs and local agents', async t => {
  const dir = mkdtempSync('/tmp/aiw-');
  let port = 0;
  let seq = 0;
  const replies: any[] = [];
  const menus = new Map<string, string[]>();
  let canJoin = false;
  const calls: { name: string; engine: string; prompt: string; choice?: unknown }[] = [];
  const published: string[] = [];
  const queue: any[] = [];
  const hosts = new Set<Team>();
  const telegram = async (token: string, method: string, body: any, _timeout?: number, signal?: AbortSignal) => {
    assert.equal(token, botToken);
    if (method === 'getMe') return { id: 333, username: 'OurBot', can_join_groups: canJoin, can_read_all_group_messages: true };
    if (method === 'setMyCommands' || method === 'deleteMyCommands') {
      menus.set(String(body.scope.chat_id ?? body.scope.type), body.commands?.map((row: any) => row.command) ?? []);
      return true;
    }
    if (method === 'getWebhookInfo') return { url: '' };
    if (method === 'sendMessage' || method === 'editMessageText') { replies.push(body); return; }
    if (method === 'answerCallbackQuery') return true;
    assert.equal(method, 'getUpdates');
    assert.ok(body.allowed_updates.includes('callback_query'));
    while (!queue.length) await delay(10, undefined, { signal });
    return queue.splice(0);
  };
  let issued = 0;
  let failDelete = false;
  const revoked: string[] = [];
  const oauth = { clientId: 'private-id', clientSecret: 'tskey-client-never-leak-this', tag: 'tag:ai-web-member' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === 'https://api.tailscale.com/api/v2/oauth/token') {
      if ((init.body as URLSearchParams).get('client_secret') !== oauth.clientSecret) {
        return Response.json({ error: oauth.clientSecret }, { status: 401 });
      }
      return Response.json({ access_token: 'oauth-bearer' });
    }
    if (url.startsWith('https://api.tailscale.com/api/v2/tailnet/-/keys')) {
      if (init.method === 'DELETE') {
        if (failDelete) return new Response(oauth.clientSecret, { status: 403 });
        revoked.push(url.split('/').pop()!);
        return new Response(null, { status: 204 });
      }
      issued++;
      return Response.json({ key: key + issued, id: 'key-' + issued, expires: new Date(Date.now() + 599_000),
        capabilities: JSON.parse(String(init.body)).capabilities });
    }
    assert.equal(url, 'https://api.linear.app/graphql');
    assert.equal(new Headers(init.headers).get('authorization'), 'linear-key');
    const req = JSON.parse(String(init.body));
    if (req.query.includes('Destination')) return Response.json({ data: { teams: { nodes: [{ id: 'dest', projects: { nodes: [{ id: 'p' }] } }] } } });
    assert.equal(req.variables.input.teamId, 'dest');
    published.push(req.variables.input.title);
    return Response.json({ data: { issueCreate: { success: true, issue: { identifier: 'A-7', url: 'https://linear.app/x/issue/A-7' } } } });
  });
  function instance(name: string) {
    const team = new Team({
      root: join(dir, name), allowed: () => true, reserved: id => id === '888', telegram,
      network: () => ({
        async start() { return address; },
        async serve(p) { port = p; },
        async stop() {},
        async dial(host) {
          assert.equal(host, address);
          const socket = createConnection(port, '127.0.0.1');
          await once(socket, 'connect');
          return socket;
        },
      }),
      async models(engine) {
        return [{ value: name + '-model', displayName: engine + ' ' + name, supportedEffortLevels: ['low', 'high'] }];
      },
      async draft(engine, prompt, _signal, choice) {
        calls.push({ name, engine, prompt, choice });
        if (prompt.includes('unclear')) return '{}';
        return JSON.stringify({ title: name, description: 'draft' });
      },
    });
    hosts.add(team);
    return team;
  }
  const api = Fastify();
  t.after(async () => {
    await api.close();
    for (const team of hosts) await team.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function send(id: number, text: string, group: boolean | number = false, extra = {}) {
    queue.push({ update_id: ++seq, message: { date: Math.floor(Date.now() / 1000), message_id: seq, from: { id }, text,
      chat: group ? { id: group === true ? -200 : group, type: 'supergroup', title: group === true ? 'Development' : 'New' } :
        { id, type: 'private' }, ...extra } });
  }
  const proof = (team: Team) => '/start ' + new URL(team.status().confirm!).searchParams.get('start');
  let owner = instance('owner');
  teamRoutes(api, owner);
  const fields = { botToken, engine: 'claude', key, teamKey: 'A', apiKey: 'linear-key', project: 'My Project' };
  await assert.rejects(owner.change('create', { ...fields, botToken: botToken.replace('333', '888') }), /отдельный/);
  await assert.rejects(owner.change('create', fields), /setjoingroups/);
  canJoin = true;
  const created = await api.inject({ method: 'POST', url: '/api/team/create', payload: fields });
  assert.equal(created.statusCode, 200, created.body);
  assert.deepEqual(menus.get('all_private_chats'), ['model', 'start']);
  assert.deepEqual(menus.get('all_group_chats'), ['team']);
  send(10, proof(owner));
  send(11, '/team@OurBot', true);
  send(10, '/team@OurBot', true);
  await until(() => !!owner.status().groupName);
  assert.deepEqual(menus.get('-200'), ['task', 'model', 'help']);
  assert.deepEqual(menus.get('all_group_chats'), []);
  const enroll = async (telegramId: number, name: string, engine: string) => {
    const data = await owner.change('invite', telegramId === 11 ? { key, telegramId } : { telegramId });
    assert.ok('invitation' in data);
    const code = data.invitation;
    const ticket = invitation(code);
    assert.doesNotMatch(JSON.stringify(ticket), /linear-key|bbb{20}|tskey-client|private-id|oauth-bearer/);
    assert.equal(ticket.key, telegramId === 11 ? key : key + issued);
    assert.throws(() => invitation(inviteCode({ ...ticket, host: '127.0.0.1' })));
    assert.throws(() => invitation(inviteCode({ ...ticket, expiresAt: Date.now() - 1 })));
    if (telegramId === 11) {
      generateCertificate(dir);
      const swapped = inviteCode({ ...ticket, cert: certificate(dir) });
      await assert.rejects(instance('swapped').change('join', { engine, invitation: swapped }));
      const wrongUser = inviteCode({ ...ticket, telegramId: 99 });
      await assert.rejects(instance('wrong').change('join', { engine, invitation: wrongUser }));
    }
    const member = instance(name);
    await member.change('join', { engine, invitation: code });
    const text = proof(member);
    send(999, text);
    send(telegramId, text, true);
    await delay(80);
    assert.ok(!owner.status().members?.some(m => m.telegramId === telegramId));
    send(telegramId, text);
    await assert.rejects(instance(name + '-copy').change('join', { engine, invitation: code }));
    return member;
  };
  let a = await enroll(11, 'first', 'gemini');
  const configure = await api.inject({ method: 'POST', url: '/api/team/tailscale', payload: oauth });
  assert.equal(configure.statusCode, 200);
  assert.equal(configure.json().inviteTag, oauth.tag);
  assert.doesNotMatch(configure.body, /tskey-|private-id|oauth-bearer/);
  const configFile = join(dir, 'owner', 'data', 'team.json');
  assert.equal(statSync(configFile).mode & 0o777, 0o600);
  assert.equal(issued, 0);
  const rejected = await api.inject({ method: 'POST', url: '/api/team/tailscale',
    payload: { ...oauth, clientSecret: 'tskey-client-wrong-password' } });
  assert.equal(rejected.statusCode, 400);
  assert.doesNotMatch(rejected.body, /tskey-|private-id|oauth-bearer/);
  const firstTicket = await owner.change('invite', { telegramId: 20 });
  assert.ok('invitation' in firstTicket);
  await owner.change('invite', { telegramId: 20 });
  assert.deepEqual(revoked, ['key-1']);
  await assert.rejects(owner.change('cancel', { telegramId: 20, ref: firstTicket.ref }));
  assert.equal(owner.status().invitations?.filter(t => t.telegramId === 20).length, 1);
  assert.doesNotMatch(JSON.stringify(owner.status()), /key-2|tskey-|oauth-bearer|private-id/);
  assert.doesNotMatch(readFileSync(configFile, 'utf8'), /tskey-auth|oauth-bearer/);
  await owner.change('cancel', { telegramId: 20 });
  assert.deepEqual(revoked, ['key-1', 'key-2']);
  await assert.rejects(instance('cancelled').change('join', { engine: 'codex', invitation: firstTicket.invitation }));
  const b = await enroll(12, 'second', 'codex');
  await assert.rejects(b.change('tailscale', oauth));
  assert.equal(b.status().inviteTag, undefined);
  await until(() => !!a.status().online && !!b.status().online);
  assert.equal((await a.shared({ action: 'list' })).name, 'My Project');
  assert.equal(owner.projectName, a.projectName);
  const sharedId = crypto.randomUUID();
  await a.shared({ action: 'sync', id: sharedId, title: 'Archive test', messages: [{ role: 'user', text: 'Hello' }] });
  const projectRequest = async (action: string) => {
    const response = await api.inject({ method: 'POST', url: '/api/team/project', payload: { action, id: sharedId } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  assert.equal((await projectRequest('archive')).archived, true);
  assert.equal((await a.shared({ action: 'list' })).chats[0].archived, 1);
  assert.equal((await projectRequest('unarchive')).archived, false);
  assert.equal((await projectRequest('list')).chats[0].archived, 0);
  await a.shared({ action: 'archive', id: sharedId });
  assert.equal((await projectRequest('list')).chats[0].archived, 1);
  await projectRequest('delete');
  const click = (id: number, data: string) => queue.push({ update_id: ++seq, callback_query: {
    id: String(seq), data, from: { id }, message: { message_id: 50, chat: { id, type: 'private' } },
  } });
  send(11, '/model@OurBot', true);
  await until(() => replies.some(r => r.chat_id === 11 && r.reply_markup?.inline_keyboard));
  const keyboard = () => replies.filter(r => r.chat_id === 11).at(-1).reply_markup.inline_keyboard;
  assert.equal(keyboard()[0][0].text, 'gemini first');
  const pick = keyboard()[0][0].callback_data;
  click(12, pick);
  click(11, pick);
  await until(() => keyboard()[1]?.[0]?.text === 'Высокое');
  const high = keyboard()[1][0].callback_data;
  click(11, high);
  await until(() => a.status().choice?.effort === 'high');
  assert.deepEqual(a.status().choice, { model: 'first-model', effort: 'high' });
  assert.equal(owner.status().choice, undefined);
  assert.equal(b.status().choice, undefined);
  click(11, high);
  await until(() => replies.some(r => r.chat_id === 11 && r.text.includes('устарело')));
  for (const team of [owner, a, b]) assert.doesNotMatch(JSON.stringify(team.status()), /tskey-|bbb{20}|linear-key|credential|BEGIN CERTIFICATE/);
  send(99, 'Экспорт отчётов в PDF', true);
  send(11, '/task@OurBot', true);
  send(12, '@OurBot заведи задачу', true);
  send(10, '/task', true);
  await until(() => replies.filter(x => x.text.includes('linear.app')).length === 3);
  assert.deepEqual(published.sort(), ['first', 'owner', 'second']);
  assert.deepEqual(calls.map(x => x.name + ':' + x.engine).sort(), ['first:gemini', 'owner:claude', 'second:codex']);
  assert.ok(calls.every(x => x.prompt.includes('Экспорт отчётов в PDF')));
  assert.deepEqual(calls.find(x => x.name === 'first')?.choice, a.status().choice);
  assert.ok(calls.filter(x => x.name !== 'first').every(x => !x.choice));
  await a.close();
  await until(() => !owner.status().members?.find(m => m.telegramId === 11)?.online);
  send(11, '/task offline', true);
  await until(() => replies.some(x => x.text.includes('не в сети')));
  a = instance('first');
  await a.start();
  await until(() => !!a.status().online);
  send(11, '/task', true);
  await until(() => published.length === 4);
  assert.equal(published[3], 'first');
  assert.deepEqual(calls[3].choice, { model: 'first-model', effort: 'high' });
  assert.match(calls[3].prompt, /Экспорт отчётов/);
  await owner.close();
  await until(() => !a.status().online && !b.status().online);
  owner = instance('owner');
  await owner.start();
  await until(() => !!a.status().online && !!b.status().online);
  assert.equal(owner.status().members?.length, 2);
  assert.equal(owner.status().inviteTag, oauth.tag);
  await assert.rejects(owner.change('cancel', { telegramId: 12 }));
  assert.equal(owner.status().members?.length, 2);
  await owner.change('invite', { telegramId: 21 });
  failDelete = true;
  await assert.rejects(owner.change('cancel', { telegramId: 21 }), /отменено в AI-web/);
  assert.deepEqual(owner.status().invitations, []);
  failDelete = false;
  await owner.change('invite', { telegramId: 22 });
  await owner.change('tailscale', { disable: true });
  assert.equal(owner.status().inviteTag, undefined);
  assert.deepEqual(revoked, ['key-1', 'key-2', 'key-5']);
  assert.doesNotMatch(readFileSync(configFile, 'utf8'), /tskey-client/);
  await assert.rejects(owner.change('invite', { telegramId: 23 }), /одноразовый/);
  await owner.change('revoke', { telegramId: 11 });
  await until(() => !a.status().online);
  send(11, '/task forbidden', true);
  await b.change('engine', { engine: 'codex', enabled: false });
  send(12, '/task paused', true);
  await until(() => replies.some(x => x.text.includes('подготовить задачу')));
  assert.equal(published.length, 4);
  assert.equal(calls.length, 4);
  await assert.rejects(b.change('switchGroup'));
  await owner.change('switchGroup');
  assert.ok(owner.status().switchUntil);
  assert.deepEqual(menus.get('all_group_chats'), ['team']);
  await owner.change('cancelSwitch');
  send(10, '/team@OurBot', -333);
  send(10, '/help', true);
  await until(() => replies.some(x => x.text.includes('экспорт отчётов')));
  assert.equal(owner.status().groupName, 'Development');
  await owner.change('switchGroup');
  send(12, '/team@OurBot', -333);
  send(10, '/team@OtherBot', -333);
  send(10, '/team@OurBot', -333, { forward_origin: {} });
  send(10, '/team@OurBot', -333, { date: Math.floor(Date.now()/1000)-30 });
  send(10, '/team@OurBot', true);
  send(10, '/help@OurBot', true);
  await until(() => replies.filter(x => x.text.includes('экспорт отчётов')).length === 2);
  assert.ok(owner.status().switchUntil);
  assert.equal(owner.status().groupName, 'Development');
  await b.change('engine', { engine: 'codex', enabled: true });
  send(10, '/team@OurBot', -333);
  await until(() => b.status().groupName === 'New');
  assert.equal(owner.status().switchUntil, undefined);
  assert.deepEqual(menus.get('-200'), []);
  assert.deepEqual(menus.get('-333'), ['task', 'model', 'help']);
  assert.deepEqual(menus.get('all_group_chats'), []);
  send(10, '/team@OurBot', true);
  send(12, '/task old', true);
  send(99, 'Новый контекст', -333);
  send(12, '/task', -333);
  await until(() => published.length === 5);
  assert.equal(calls.length, 5);
  assert.match(calls[4].prompt, /Новый контекст/);
  assert.doesNotMatch(calls[4].prompt, /Экспорт отчётов|old/);
  assert.equal(owner.status().groupName, 'New');
  await b.close();
  await until(() => !owner.status().members?.find(m => m.telegramId === 12)?.online);
  await owner.change('switchGroup');
  send(10, '/team@OurBot', true);
  await until(() => owner.status().groupName === 'Development');
  const returning = instance('second');
  await returning.start();
  await until(() => !!returning.status().online);
  assert.equal(returning.status().groupName, 'Development');
  send(12, '/task после возвращения', true);
  await until(() => published.length === 6);
  assert.doesNotMatch(calls[5].prompt, /Экспорт отчётов|Новый контекст/);
  send(10, '/start model');
  await until(() => replies.some(r => r.chat_id === 10 && r.reply_markup?.inline_keyboard));
  const ownMenu = () => replies.filter(r => r.chat_id === 10).at(-1).reply_markup.inline_keyboard;
  click(10, ownMenu()[0][0].callback_data);
  await until(() => ownMenu()[0]?.[0]?.text === 'Низкое');
  click(10, ownMenu()[0][0].callback_data);
  await until(() => owner.status().choice?.effort === 'low');
  send(10, '/task unclear', true);
  await until(() => replies.some(r => r.text.includes('Не хватило деталей')));
  assert.deepEqual(calls[6].choice, { model: 'owner-model', effort: 'low' });
  assert.equal(published.length, 6);
  await owner.change('engine', { engine: 'codex', enabled: true });
  assert.equal(owner.status().choice, undefined);
  await returning.change('leave');
  assert.equal(returning.status().role, null);
});

test('browser enrollment needs no auth key, supports cancellation and never persists a login URL', async t => {
  const { loginUrl } = await import('./team/network.ts');
  const url = 'https://login.tailscale.com/a/abcdefgh';
  assert.equal(loginUrl(JSON.stringify({ AuthURL: url })), url);
  assert.equal(loginUrl(JSON.stringify({ AuthURL: url.replace('.com', '.com.example') })), undefined);
  const root = mkdtempSync('/tmp/aiw-');
  let approve!: () => void;
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { teams: { nodes: [{ id: 'dest' }] } } }));
  const team = new Team({
    root, allowed: () => true, reserved: () => false, draft: async () => '',
    telegram: async (_token, method, _args, _timeout, signal) => {
      if (method === 'getMe') return { id: 333, username: 'OurBot', can_join_groups: true, can_read_all_group_messages: true };
      if (method.endsWith('MyCommands')) return true;
      if (method === 'getWebhookInfo') return { url: '' };
      polls++;
      await delay(10000, undefined, { signal });
      return [];
    },
    network: () => ({
      async start(key, login) {
        assert.equal(key, undefined);
        login!.show(url);
        return new Promise<string>((resolve, reject) => {
          login!.signal.addEventListener('abort', () => reject(Error('cancelled')));
          approve = () => resolve(address);
        });
      },
      async serve() {}, async stop() {}, async dial() { throw Error(); },
    }),
  });
  t.after(async () => { await team.close(); rmSync(root, { recursive: true, force: true }); });
  const fields = { network: 'browser', botToken, engine: 'codex', teamKey: 'A', apiKey: 'linear-key' };
  const pending = await team.change('create', fields);
  assert.equal(team.botId, '333');
  assert.equal(team.status().loginUrl, url);
  assert.doesNotMatch(JSON.stringify(pending), /linear-key|bbb{20}/);
  assert.equal(polls, 0);
  await assert.rejects(team.change('join'), /вход/);
  await team.change('cancelLogin');
  assert.equal(team.botId, '');
  assert.equal(team.status().connecting, undefined);
  await team.change('create', fields);
  approve();
  await until(() => !!team.status().confirm);
  assert.equal(polls, 1);
  assert.doesNotMatch(readFileSync(join(root, 'data/team.json'), 'utf8'), /tailscale.com/);
});
