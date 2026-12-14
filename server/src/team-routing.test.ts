import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { teamSender, receiveTeamFrames, MAX_TEAM_BYTES } from './team/channel.ts';
import { test, type TestContext } from 'node:test';
import { GroupIssues } from './group-issues.ts';
import { TeamMembers, type TeamMember } from './team/members.ts';
import { acceptTeamFrame, routeTeamUpdate, type Deliver, type TeamFrame } from './team/routing.ts';
import type { Engine } from './engine.ts';

const scope = { groupId: -1001234567890, username: 'OurTeamBot' };
const dm = (id: number, code: string) => ({
  chat: { id, type: 'private' }, from: { id, is_bot: false }, text: '/start ' + code,
});

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ai-web-team-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('membership requires a live invitation and the intended private Telegram sender, survives restarts and can be revoked', t => {
  const path = join(directory(t), 'members.sqlite');
  let now = Date.now();
  let team = new TeamMembers(path, () => now);
  t.after(() => team.close());
  const nodeId = team.nodeId;
  const { code } = team.invite(11);
  const proof = team.claim(code, nodeId);
  assert.throws(() => team.claim(code, randomUUID()));
  assert.equal(team.confirm(dm(22, proof)), undefined);
  assert.equal(team.confirm({ ...dm(11, proof), chat: { id: scope.groupId, type: 'group' } }), undefined);
  for (const extra of [{ from: { id: 11, is_bot: true } }, { via_bot: {} }, { forward_origin: {} }, { sender_chat: {} }]) {
    assert.equal(team.confirm({ ...dm(11, proof), ...extra }), undefined);
  }
  assert.equal(team.find(11), undefined);
  assert.deepEqual(team.confirm(dm(11, proof)), { nodeId, telegramId: 11 });
  assert.equal(team.confirm(dm(11, proof)), undefined);
  team.close();
  team = new TeamMembers(path, () => now);
  assert.equal(team.nodeId, nodeId);
  assert.equal(team.find(11)?.nodeId, nodeId);
  assert.throws(() => team.invite(11));
  assert.throws(() => team.claim(team.invite(22).code, nodeId));
  team.revoke(11);
  assert.equal(team.find(11), undefined);
  const first = team.claim(team.invite(11).code, nodeId);
  const second = team.claim(team.invite(11).code, nodeId);
  assert.equal(team.confirm(dm(11, first)), undefined);
  now += 10 * 60_000;
  assert.equal(team.confirm(dm(11, second)), undefined);
  assert.deepEqual(team.all(), []);
});

function update(id: number, senderId: number, text: string, extra = {}) {
  return {
    update_id: id, message: {
      chat: { id: scope.groupId, type: 'supergroup' }, from: { id: senderId, first_name: 'not-for-replication' },
      message_id: id, date: Math.floor(Date.now() / 1000), text, is_topic_message: true, message_thread_id: 7, ...extra,
    },
  };
}

function fixture(t: TestContext) {
  const dir = directory(t);
  const team = new TeamMembers(join(dir, 'members.sqlite'));
  const nodes = new Map<string, GroupIssues>();
  const calls: { sender: number; engine: Engine; prompt: string }[] = [];
  const replies: { sender: number; draft: unknown }[] = [];
  const locked = new Set<number>();
  const offline = new Set<string>();
  const deliveries: { target: string; frame: TeamFrame }[] = [];
  const since = Date.now() - 10_000;
  t.after(() => { for (const node of nodes.values()) node.stop(); team.close(); });
  function start({ telegramId, nodeId }: TeamMember, engine: Engine) {
    nodes.get(nodeId)?.stop();
    const groups = new GroupIssues(join(dir, nodeId + '.sqlite'), {
      ...scope, telegramId, engine, since,
      allowed: () => !locked.has(telegramId),
      draft: async (engine, prompt) => {
        calls.push({ sender: telegramId, engine, prompt });
        return JSON.stringify({ title: 'Экспорт', description: 'В CSV' });
      },
      deliver: (_, draft) => replies.push({ sender: telegramId, draft }),
    });
    nodes.set(nodeId, groups);
  }
  const members = new Map<string, TeamMember>();
  for (const [id, engine] of [[11, 'claude'], [22, 'codex'], [33, 'gemini']] as const) {
    const nodeId = id === 11 ? team.nodeId : randomUUID();
    const proof = team.claim(team.invite(id).code, nodeId);
    const member = team.confirm(dm(id, proof))!;
    members.set(nodeId, member);
    start(member, engine);
  }
  const send: Deliver = async (target, frame) => {
    deliveries.push({ target, frame });
    if (offline.has(target)) return 'offline';
    return acceptTeamFrame(scope, members.get(target)!, nodes.get(target)!, structuredClone(frame));
  };
  const route = (u: ReturnType<typeof update>, deliver: Deliver = send) => routeTeamUpdate(scope, team, u, deliver);
  return { team, start, route, calls, replies, locked, offline, deliveries, send };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('one bot, three independent workers: ordinary text is replicated but each command runs only on its author’s worker', async t => {
  const s = fixture(t);
  await s.route(update(1, 44, 'Экспорт в CSV'));
  assert.equal(s.deliveries.length, 3);
  assert.doesNotMatch(JSON.stringify(s.deliveries), /not-for-replication|local-key/);
  await s.route(update(2, 33, 'другая тема', { message_thread_id: 10 }));
  await s.route(update(3, 11, '123456'));
  await s.route(update(4, 33, '/task@OtherBot'));
  await s.route(update(5, 11, '/task', { forward_origin: {} }));
  await s.route(update(6, 22, '/task', { chat: { type: 'group', id: -200 } }));
  await s.route(update(7, 44, '/task'));
  assert.equal(s.deliveries.length, 6);
  assert.equal(s.calls.length, 0);
  await Promise.all([
    s.route(update(8, 22, '/task@OurTeamBot', { reply_to_message: { message_id: 1 } })),
    s.route(update(9, 33, '@OurTeamBot заведи задачу про экспорт')),
    s.route(update(10, 11, '/task')),
  ]);
  await settle();
  assert.equal(s.deliveries.length, 9);
  assert.deepEqual(s.calls.map(({ sender, engine }) => [sender, engine]), [[22, 'codex'], [33, 'gemini'], [11, 'claude']]);
  assert.match(s.calls[0].prompt, /"selected":true/);
  for (const c of s.calls) {
    assert.match(c.prompt, /Экспорт в CSV/);
    assert.doesNotMatch(c.prompt, /другая тема|local-key|123456/);
  }
  assert.deepEqual(s.replies.map(r => r.sender).sort(), [11, 22, 33]);
  for (const r of s.replies) assert.deepEqual(r.draft, { title: 'Экспорт', description: 'В CSV' });
});

test('offline, locked or revoked owner never falls back to receiver. Lost ACK and restart do not repeat a task', async t => {
  const s = fixture(t);
  const owner = s.team.find(22)!;
  await s.route(update(1, 33, 'Обсуждение'));
  s.offline.add(owner.nodeId);
  assert.equal(await s.route(update(2, 22, '/task')), 'offline');
  s.offline.clear();
  s.locked.add(22);
  await s.route(update(3, 22, '/task'));
  assert.equal(s.replies[0].sender, 22);
  assert.equal(s.calls.length, 0);
  s.locked.clear();
  const cmd = update(4, 22, '/task');
  assert.equal(await s.route(cmd, async (id, frame) => { await s.send(id, frame); throw new Error('dropped'); }), 'unknown');
  await settle();
  const last = s.deliveries.at(-1)!;
  assert.equal(await s.send(s.team.nodeId, last.frame), 'ignored');
  s.start(owner, 'codex');
  await s.route(cmd);
  s.team.revoke(22);
  assert.equal(await s.route(update(5, 22, '/task')), 'ignored');
  await settle();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.replies.filter(r => r.draft).map(r => r.sender), [22]);
});

test('three loopback WebSocket links isolate the owner and tolerate a receiver change with redelivery', { timeout: 8000 }, async t => {
  const s = fixture(t);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_TEAM_BYTES });
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  const url = 'ws://127.0.0.1:' + address.port;
  // Test-only, one-use capabilities for local connections. No team credentials leave the process.
  const tickets = new Map<string, string>();
  const received: string[] = [];
  server.on('connection', (ws, req) => {
    const key = req.headers.authorization ?? '';
    const nodeId = tickets.get(key);
    if (!nodeId) return ws.terminate();
    tickets.delete(key);
    receiveTeamFrames(ws, frame => {
      received.push(nodeId);
      return s.send(nodeId, frame);
    });
  });
  async function connect() {
    const links = new Map<string, ReturnType<typeof teamSender>>();
    const sockets: WebSocket[] = [];
    for (const { nodeId } of s.team.all()) {
      const ticket = randomUUID();
      tickets.set(ticket, nodeId);
      const ws = new WebSocket(url, { headers: { authorization: ticket }, maxPayload: MAX_TEAM_BYTES });
      sockets.push(ws);
      await once(ws, 'open');
      links.set(nodeId, teamSender(ws));
    }
    const deliver: Deliver = (id, frame) => links.get(id)!(frame);
    return { deliver, close: () => sockets.forEach(ws => ws.terminate()) };
  }
  const first = await connect();
  assert.equal(await s.route(update(1, 11, 'Показывать прогресс экспорта'), first.deliver), 'accepted');
  assert.equal(new Set(received).size, 3);
  const cmd = update(2, 33, '/task@OurTeamBot');
  assert.equal(await s.route(cmd, first.deliver), 'accepted');
  assert.equal(received[3], s.team.find(33)?.nodeId);
  first.close();
  assert.equal(await s.route(update(3, 11, '/task'), first.deliver), 'offline');
  const second = await connect();
  await s.route(cmd, second.deliver);
  await s.route(update(4, 22, '/task'), second.deliver);
  await settle();
  assert.deepEqual(s.calls.map(c => c.sender), [33, 22]);
  assert.deepEqual(s.replies.map(r => r.sender), [33, 22]);
  assert.ok(s.calls.every(c => c.prompt.includes('прогресс экспорта')));
  second.close();
});

test('team drafts keep selected messages within the context limit and reject missing context', async t => {
  const s = fixture(t);
  await s.route(update(1, 11, '/task'));
  assert.deepEqual(s.replies, [{ sender: 11, draft: 'context' }]);
  await s.route(update(2, 22, 'первая идея'));
  for (let id = 3; id < 10; id++) await s.route(update(id, 22, 'я'.repeat(4000)));
  await s.route(update(10, 11, '/task', { reply_to_message: { message_id: 2 } }));
  await settle();
  const data = JSON.parse(s.calls[0].prompt.split('\n').at(-1)!);
  assert.deepEqual(data.messages[0], { text: 'первая идея', selected: true });
  assert.equal(data.messages.map((m: { text: string }) => m.text).join('').length, 20_000);
});

test('team workers suppress malformed drafts and discard results after revocation or shutdown', async t => {
  const member = { telegramId: 11 };
  const results: unknown[] = [];
  let allowed = true;
  let finish!: (value: string) => void;
  const groups = new GroupIssues(join(directory(t), 'worker.sqlite'), {
    ...scope, ...member, engine: 'codex', since: 0, allowed: () => allowed,
    draft: () => new Promise(resolve => { finish = resolve; }),
    deliver: (_, draft) => results.push(draft),
  });
  t.after(() => groups.stop());
  const run = (id: number) => acceptTeamFrame(scope, member, groups, {
    groupId: scope.groupId, topicId: null, senderId: 11, date: Math.floor(Date.now()/1000),
    updateId: id, messageId: id, text: '/task export',
  });
  await run(1);
  finish('raw error');
  await settle();
  await run(2);
  allowed = false;
  finish('{"title":"Test","description":"No"}');
  await settle();
  allowed = true;
  await run(3);
  groups.stop();
  finish('{"title":"Test","description":"No"}');
  await settle();
  assert.deepEqual(results, [null, null]);
});
