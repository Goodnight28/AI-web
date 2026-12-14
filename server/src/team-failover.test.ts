import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Team } from './team/service.ts';
import { Quorum } from './team/failover.ts';

test('a late grant cannot start polling, and a witness never leases two sides of a partition', () => {
  let mono = 0;
  let wall = 0;
  const clock = () => ({ mono, wall });
  const primary = new Quorum(100, clock);
  const witness = new Quorum(100, clock);
  const req = primary.request(1);
  assert.ok(witness.primary());
  mono = 51;
  primary.acknowledge(1, req);
  assert.ok(!primary.active());
  assert.ok(!witness.backup());
  mono = 101;
  assert.ok(witness.backup());
  assert.ok(!witness.primary());
  mono += 60;
  assert.ok(!witness.backup());
  assert.ok(!witness.primary());
  mono += 41;
  assert.ok(witness.primary());
  primary.acknowledge(1, primary.request(1));
  assert.ok(primary.active());
  wall += 1000;
  assert.ok(!primary.active());
  assert.ok(!witness.backup());
  const restarted = new Quorum(100, clock);
  restarted.recoverWitness();
  assert.ok(!restarted.primary() && !restarted.backup());
});

async function until(fn: () => boolean) {
  for (let i = 0; i < 350; i++) {
    if (fn()) return;
    await sleep(30);
  }
  assert.fail('Timed out waiting for ' + fn.toString());
}

test('two run without failover, four survive a lost primary with author ownership, handover, restart and quorum loss', async t => {
  const root = mkdtempSync('/tmp/aiw-ha-');
  const ports = new Map<string, number>();
  const address = (id: number) => '100.70.10.' + id;
  const teams = new Set<Team>();
  const token = '765:' + 'b'.repeat(32);
  const key = 'tskey-auth-1234567890123456';
  const queue: any[] = [];
  let seq = 0;
  const calls: number[] = [];
  const replies: string[] = [];
  const writes: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let overlap = false;
  const polling = new Set<number>();
  let groupId = -321;
  function send(id: number, text: string, group = true) {
    const event = { update_id: ++seq, message: { date: Math.floor(Date.now() / 1000), message_id: seq,
      chat: group ? { id: groupId, type: 'supergroup', title: 'Team ' + groupId } : { type: 'private', id }, from: { id }, text } };
    queue.push(event);
    return event;
  }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.query.includes('Destination')) return Response.json({ data: { teams: { nodes: [{ id: 'dest' }] } } });
    writes.push(body.variables.input.id);
    return Response.json({ data: { issueCreate: { success: true, issue: { identifier: 'A-7', url: 'https://linear.app/x/issue/A-7' } } } });
  });
  let historyText = 'Текст'.repeat(16000);
  const make = (id: number) => {
    const team = new Team({
      root: join(root, String(id)), termMs: 900, allowed: () => true, reserved: () => false,
      history: async session => {
        assert.equal(id, 4);
        assert.equal(session, 'local-only');
        return { start: 0, items: [
          { seq: 0, uuid: 'local-file', kind: 'user', text: historyText },
          { seq: 1, uuid: 'reply', kind: 'assistant', blocks: [{ type: 'text', text: 'Да' }, { type: 'thinking', text: 'private' }] },
        ] };
      },
      network: () => ({
        async start() { return address(id); },
        async stop() { ports.delete(address(id)); },
        async serve(port) { ports.set(address(id), port); },
        async dial(host) {
          const port = ports.get(host);
          if (!port) throw Error();
          const socket = createConnection(port, '127.0.0.1');
          await once(socket, 'connect');
          return socket;
        },
      }),
      async telegram(bot, method, body: any, _timeout, signal) {
        assert.equal(bot, token);
        if (method === 'getMe') return { id: 765, username: 'OurBot', can_join_groups: true, can_read_all_group_messages: true };
        if (method.endsWith('MyCommands')) return true;
        if (method === 'getWebhookInfo') return { url: '' };
        if (method === 'sendMessage') { replies.push(body.text); return; }
        if ([...polling].some(x => x !== id)) overlap = true;
        polling.add(id);
        const stop = () => { polling.delete(id); };
        signal!.addEventListener('abort', stop, { once: true });
        try {
          while (!queue.length) await sleep(8, undefined, { signal });
          return queue.splice(0);
        } finally { signal!.removeEventListener('abort', stop); stop(); }
      },
      async draft(_engine, prompt) {
        calls.push(id);
        if (prompt.includes('slow')) await gate;
        return JSON.stringify({ title: String(id), description: 'draft' });
      },
    });
    teams.add(team);
    return team;
  };
  t.after(async () => {
    release();
    for (const team of teams) await team.close();
    rmSync(root, { force: true, recursive: true });
  });
  const confirm = (team: Team, id: number) =>
    send(id, '/start ' + new URL(team.status().confirm!).searchParams.get('start'), false);
  let owner = make(1);
  await owner.change('create', { botToken: token, apiKey: 'secret-linear', key, teamKey: 'A', engine: 'codex' });
  confirm(owner, 1);
  send(1, '/team@OurBot');
  await until(() => !!owner.status().groupName);
  const enroll = async (id: number) => {
    const invite = await owner.change('invite', { key, telegramId: id });
    assert.ok('invitation' in invite);
    const team = make(id);
    await team.change('join', { invitation: invite.invitation, engine: 'claude' });
    confirm(team, id);
    await until(() => !!team.status().online);
    return team;
  };
  const b = await enroll(2);
  const plan = { backupId: 2, witnessId: 3, trust: true };
  await assert.rejects(owner.change('failover', plan));
  send(2, '/task pair');
  await until(() => writes.length === 1);
  const [w, extra] = await Promise.all([enroll(3), sleep(80).then(() => enroll(4))]);
  await assert.rejects(owner.change('failover', plan));
  await b.change('offer', { enabled: true });
  await until(() => !!owner.status().members?.find(m => m.telegramId === 2)?.offered);
  await assert.rejects(owner.change('failover', { ...plan, trust: false }));
  await owner.change('failover', plan);
  await until(() => !!owner.status().failover?.ready && !!extra.status().failover?.ready);
  await assert.rejects(owner.change('revoke', { telegramId: 3 }));
  for (const id of [3, 4]) assert.doesNotMatch(readFileSync(join(root, String(id), 'data/team.json'), 'utf8'), /secret-linear|765:bbb/);
  assert.doesNotMatch(JSON.stringify(b.status()), /secret-linear|765:bbb|credential/);
  extra.track('stale-team-key', 'private', 'private');
  assert.equal(extra.inProject('private'), false);
  const mine = join(realpathSync(root), 'owner-code');
  const theirs = join(realpathSync(root), 'member-code');
  for (const dir of [mine, theirs]) execFileSync('git', ['init', '-q', dir]);
  await assert.rejects(owner.bindRepository({ projectKey: owner.projectKey(), name: 'API', cwd: root }), /Git/);
  const repo = await owner.bindRepository({ projectKey: owner.projectKey(), name: 'API', cwd: mine });
  assert.equal((await extra.shared({ action: 'list' })).repos[0].cwd, undefined);
  await assert.rejects(extra.bindRepository({ projectKey: 'stale', id: repo.id, cwd: theirs }));
  await extra.bindRepository({ projectKey: extra.projectKey(), id: repo.id, cwd: theirs });
  assert.equal((await owner.shared({ action: 'list' })).repos[0].cwd, mine);
  assert.equal((await extra.shared({ action: 'list' })).repos[0].cwd, theirs);
  assert.doesNotMatch(JSON.stringify(await w.shared({ action: 'list' })), /member-code|owner-code/);
  extra.track(extra.projectKey()!, 'local-only', 'Отчёты', repo.id);
  async function waitForTitle(title: string) {
    for (let i = 0; i < 100; i++) {
      const row = (await w.shared({ action: 'list' })).chats[0];
      if (row?.title === title) return row;
      await sleep(50);
    }
    assert.fail('missing synced chat');
  }
  const publication = await waitForTitle('Отчёты');
  assert.equal(publication.localId, undefined);
  assert.equal(publication.repo, repo.id);
  assert.equal((await extra.shared({ action: 'list' })).chats[0].localId, 'local-only');
  const result = await w.shared({ action: 'read', id: publication.id });
  assert.equal(result.chat.author, 4);
  assert.equal(result.chat.repo, repo.id);
  assert.equal(result.chat.messages[0].text.length, 80000);
  assert.doesNotMatch(JSON.stringify(result), /local-file|local-only|private/);
  historyText = 'Вторая версия';
  extra.changed('local-only', 'Новое название');
  assert.equal((await waitForTitle('Новое название')).id, publication.id);
  assert.equal((await b.shared({ action: 'read', id: publication.id })).chat.messages[0].text, historyText);
  await assert.rejects(b.shared({ action: 'delete', id: publication.id }));
  await assert.rejects(b.shared({ action: 'sync', id: publication.id, title: 'Изменено', messages: result.chat.messages }));
  assert.equal((await owner.shared({ action: 'list' }) as any).chats.length, 1);
  const projectKey = owner.projectKey();
  await owner.change('switchGroup');
  groupId = -456;
  send(1, '/team');
  await until(() => [owner, b, w, extra].every(team => team.status().groupName === 'Team -456') &&
    !!owner.status().failover?.ready && !!extra.status().failover?.ready);
  assert.equal(owner.projectKey(), projectKey);
  assert.equal((await extra.shared({ action: 'list' })).chats[0].id, publication.id);
  const original = send(4, '/task slow');
  await until(() => calls.length === 2);
  await owner.close();
  release();
  await until(() => !!b.status().failover?.receiving);
  await until(() => writes.length === 2);
  queue.push(original);
  send(2, '/task from standby');
  send(3, '/task from witness');
  send(4, '/task from fourth');
  await until(() => writes.length === 5);
  assert.deepEqual(calls, [2, 4, 2, 3, 4]);
  assert.equal(new Set(writes).size, 5);
  assert.ok(writes.every(x => /^[\da-f-]{36}$/.test(x)));
  await w.close();
  await until(() => !b.status().failover?.receiving && !polling.size);
  assert.equal(polling.size, 0);
  owner = make(1);
  await owner.start();
  await until(() => !!owner.status().failover?.receiving && !!owner.status().members?.find(m => m.telegramId === 4)?.online);
  assert.equal((await extra.shared({ action: 'list' })).chats[0].id, publication.id);
  await extra.shared({ action: 'delete', id: publication.id });
  assert.equal((await b.shared({ action: 'list' })).chats.length, 0);
  send(4, '/task restored');
  await until(() => writes.length === 6);
  assert.equal(overlap, false);
  await owner.change('failover', { disable: true });
  assert.equal(owner.status().failover, undefined);
  assert.doesNotMatch(readFileSync(join(root, '2/data/team.json'), 'utf8'), /secret-linear|765:bbb/);
  assert.equal(replies.filter(x => x.includes('linear.app')).length, 6);
  // A permanently unavailable standby can be retired through the remaining voter.
  const returningWitness = make(3);
  await returningWitness.start();
  await until(() => !!owner.status().members?.find(m => m.telegramId === 3)?.online);
  await owner.change('failover', plan);
  await until(() => !!owner.status().failover?.ready);
  await b.close();
  await until(() => !owner.status().members?.find(m => m.telegramId === 2)?.online);
  await owner.change('failover', { disable: true });
  assert.equal(owner.status().failover, undefined);
  assert.equal(owner.status().online, true);
  assert.equal(overlap, false);
});
