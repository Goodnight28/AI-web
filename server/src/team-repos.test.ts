import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { TeamProject } from './team/project.ts';
import { repoNameFromUrl } from './team/project-types.ts';
import {
  RepoCloneError,
  classifyCloneError,
  detectRemoteUrl,
  normalizeRemoteUrl,
  resolveCloneDir,
} from './team/repos.ts';
import { Team } from './team/service.ts';

const key = 'tskey-auth-1234567890123456';
const botToken = '333:' + 'b'.repeat(32);
const address = '100.77.88.99';

function initGitRepo(dir: string, origin?: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  if (origin) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
}

async function until(predicate: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 180; i++) {
    if (await predicate()) return;
    await delay(40);
  }
  assert.fail('Timed out waiting for condition');
}

test('normalizeRemoteUrl validates, strips credentials, normalizes GitHub SSH to HTTPS and rejects unsafe URLs', () => {
  assert.equal(normalizeRemoteUrl(undefined), null);
  assert.equal(normalizeRemoteUrl(''), null);
  assert.equal(normalizeRemoteUrl('https://github.com/Goodnight28/AI-web'), 'https://github.com/Goodnight28/AI-web.git');
  assert.equal(normalizeRemoteUrl('https://github.com/Goodnight28/AI-web/'), 'https://github.com/Goodnight28/AI-web.git');
  assert.equal(normalizeRemoteUrl('git@github.com:Goodnight28/AI-web.git'), 'https://github.com/Goodnight28/AI-web.git');
  assert.equal(normalizeRemoteUrl('git@github.com:Goodnight28/AI-web'), 'https://github.com/Goodnight28/AI-web.git');
  assert.equal(normalizeRemoteUrl('ssh://git@github.com/Goodnight28/AI-web.git'), 'https://github.com/Goodnight28/AI-web.git');
  assert.equal(
    normalizeRemoteUrl('https://ghp_supersecret@github.com/Goodnight28/AI-web'),
    'https://github.com/Goodnight28/AI-web.git',
  );
  assert.equal(
    normalizeRemoteUrl('https://user:pass@gitlab.example.com/group/app.git'),
    'https://gitlab.example.com/group/app.git',
  );
  assert.equal(
    normalizeRemoteUrl('git@gitlab.example.com:group/sub/app.git'),
    'git@gitlab.example.com:group/sub/app.git',
  );

  assert.equal(repoNameFromUrl('https://github.com/Goodnight28/AI-web.git'), 'AI-web');
  assert.equal(repoNameFromUrl('git@github.com:Goodnight28/AI-web.git'), 'AI-web');
  assert.equal(repoNameFromUrl('https://gitlab.example.com/group/my-service/'), 'my-service');

  for (const bad of [
    'http://github.com/org/repo.git',
    'file:///etc/passwd',
    '/var/lib/ai-web/code/AI-web',
    'ext::sh -c id',
    '-oProxyCommand=id',
    'https://localhost/org/repo.git',
    'https://127.0.0.1/org/repo.git',
    'https://github.com/only-owner',
    'https://github.com/org/repo?token=secret',
    'https://github.com/org/../repo',
    'git@localhost:org/repo.git',
  ]) {
    assert.throws(() => normalizeRemoteUrl(bad), `Expected rejection for ${bad}`);
  }
});

test('detectRemoteUrl and resolveCloneDir handle git origin, reuse and directory collisions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'team-repos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repoA = join(dir, 'repo-a');
  initGitRepo(repoA, 'git@github.com:Goodnight28/AI-web.git');
  assert.equal(await detectRemoteUrl(repoA), 'https://github.com/Goodnight28/AI-web.git');

  const repoLocal = join(dir, 'repo-local');
  initGitRepo(repoLocal, '/tmp/local-origin');
  assert.equal(await detectRemoteUrl(repoLocal), null);

  const projectsDir = join(dir, 'teams', '11111111-1111-4111-8111-111111111111', 'projects');
  const first = await resolveCloneDir(projectsDir, {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'AI-web',
    remoteUrl: 'https://github.com/Goodnight28/AI-web.git',
  });
  assert.equal(first.reuse, false);
  assert.ok(first.dir.endsWith('/AI-web'));

  // Populate matching git repo at that path -> should reuse it.
  initGitRepo(first.dir, 'https://github.com/Goodnight28/AI-web.git');
  const reused = await resolveCloneDir(projectsDir, {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'AI-web',
    remoteUrl: 'https://github.com/Goodnight28/AI-web.git',
  });
  assert.equal(reused.reuse, true);
  assert.equal(reused.dir, first.dir);

  // Different repo with same slug -> avoids collision with short id suffix.
  const collision = await resolveCloneDir(projectsDir, {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    name: 'AI-web',
    remoteUrl: 'https://github.com/other/AI-web.git',
  });
  assert.equal(collision.reuse, false);
  assert.ok(collision.dir.endsWith('/AI-web-bbbbbbbb'));
});

test('classifyCloneError marks GitHub auth errors with needsGitHub', () => {
  const ghAuth = classifyCloneError(
    { stderr: 'fatal: could not read Username for \'https://github.com\': terminal prompts disabled' },
    'https://github.com/Goodnight28/private.git',
  );
  assert.equal(ghAuth.needsGitHub, true);
  assert.match(ghAuth.message, /GitHub/);

  const otherAuth = classifyCloneError(
    { stderr: 'fatal: Authentication failed for \'https://gitlab.example.com/a/b.git\'' },
    'https://gitlab.example.com/a/b.git',
  );
  assert.equal(otherAuth.needsGitHub, false);

  const net = classifyCloneError(
    { stderr: 'fatal: unable to access: Could not resolve host: github.com' },
    'https://github.com/Goodnight28/AI-web.git',
  );
  assert.equal(net.needsGitHub, false);
  assert.match(net.message, /сеть/i);
});

test('TeamProject migrates repos table, deduplicates by remoteUrl and guards setRepoUrl permissions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'team-proj-'));
  const file = join(dir, 'project.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const legacy = new DatabaseSync(file);
  legacy.exec('CREATE TABLE repos(id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL) STRICT');
  legacy.prepare('INSERT INTO repos VALUES (?, ?)').run('11111111-1111-4111-8111-111111111111', 'Legacy');
  legacy.close();

  const project = new TeamProject(file);
  t.after(() => project.close());

  // Member can backfill a missing remoteUrl.
  const backfilled = project.run(2, 1, {
    action: 'setRepoUrl',
    id: '11111111-1111-4111-8111-111111111111',
    remoteUrl: 'git@github.com:org/legacy.git',
  });
  assert.equal(backfilled.repo?.remoteUrl, 'https://github.com/org/legacy.git');
  assert.equal(backfilled.updated, true);

  // Member cannot overwrite an already configured remoteUrl, while owner can.
  assert.throws(() => project.run(2, 1, {
    action: 'setRepoUrl',
    id: '11111111-1111-4111-8111-111111111111',
    remoteUrl: 'https://github.com/evil/hijack.git',
  }), /создатель/);
  const updatedByOwner = project.run(1, 1, {
    action: 'setRepoUrl',
    id: '11111111-1111-4111-8111-111111111111',
    remoteUrl: 'https://github.com/org/legacy-v2.git',
  });
  assert.equal(updatedByOwner.repo?.remoteUrl, 'https://github.com/org/legacy-v2.git');

  // addRepo infers name from URL and deduplicates by remoteUrl.
  const added = project.run(1, 1, { action: 'addRepo', remoteUrl: 'https://github.com/org/backend' });
  assert.equal(added.repo?.name, 'backend');
  assert.equal(added.repo?.remoteUrl, 'https://github.com/org/backend.git');
  const dup = project.run(2, 1, { action: 'addRepo', name: 'OtherName', remoteUrl: 'git@github.com:org/backend.git' });
  assert.equal(dup.repo?.id, added.repo?.id);
});

test('member auto-clones existing and newly added team repos into teams/<teamId>/projects with retry on error', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'team-autoclone-'));
  let port = 0;
  let seq = 0;
  const queue: any[] = [];
  const hosts = new Set<Team>();
  const cloneCalls: Array<{ who: string; url: string; projectsDir: string; name: string }> = [];
  let failMemberSecondRepo = true;

  const telegram = async (_token: string, method: string, _body: any, _timeout?: number, signal?: AbortSignal) => {
    if (method === 'getMe') return { id: 333, username: 'OurBot', can_join_groups: true, can_read_all_group_messages: true };
    if (method === 'setMyCommands' || method === 'deleteMyCommands' || method === 'answerCallbackQuery') return true;
    if (method === 'getWebhookInfo') return { url: '' };
    if (method === 'sendMessage' || method === 'editMessageText') return;
    while (!queue.length) await delay(10, undefined, { signal });
    return queue.splice(0);
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: { teams: { nodes: [{ id: 'dest', projects: { nodes: [{ id: 'p' }] } }] } },
  }));

  function instance(who: string) {
    const projectsRoot = join(dir, who, 'teams');
    const team = new Team({
      root: join(dir, who, 'team'),
      projectsRoot,
      allowed: () => true,
      reserved: () => false,
      telegram,
      history: async () => ({ start: 0, items: [] }),
      cloneRepo: async (remoteUrl, projectsDir, repo) => {
        cloneCalls.push({ who, url: remoteUrl, projectsDir, name: repo.name });
        if (who === 'member' && repo.name === 'private-api' && failMemberSecondRepo) {
          throw new RepoCloneError('Нет доступа к репозиторию на GitHub.', true);
        }
        const dest = join(projectsDir, repo.name);
        initGitRepo(dest, remoteUrl);
        return dest;
      },
      network: () => ({
        async start() { return address; },
        async serve(p) { port = p; },
        async stop() {},
        async dial() {
          const socket = createConnection(port, '127.0.0.1');
          await once(socket, 'connect');
          return socket;
        },
      }),
      draft: async () => '{}',
    });
    hosts.add(team);
    return { team, projectsRoot };
  }

  t.after(async () => {
    for (const team of hosts) await team.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function send(id: number, text: string, group = false) {
    queue.push({
      update_id: ++seq,
      message: {
        date: Math.floor(Date.now() / 1000),
        message_id: seq,
        from: { id },
        text,
        chat: group ? { id: -200, type: 'supergroup', title: 'DevTeam' } : { id, type: 'private' },
      },
    });
  }
  const proof = (team: Team) => '/start ' + new URL(team.status().confirm!).searchParams.get('start');

  // 1. Owner creates team and registers a local Git repo with an SSH GitHub origin.
  const ownerInst = instance('owner');
  await ownerInst.team.change('create', {
    botToken, engine: 'claude', key, teamKey: 'A', apiKey: 'linear-key', project: 'My Project',
  });
  send(10, proof(ownerInst.team));
  send(10, '/team@OurBot', true);
  await until(() => !!ownerInst.team.status().groupName);

  const stableTeamId = ownerInst.team.teamId();
  assert.ok(stableTeamId && /^[0-9a-f-]{36}$/.test(stableTeamId));

  const ownerLocalRepo = join(dir, 'owner-existing', 'AI-web');
  initGitRepo(ownerLocalRepo, 'git@github.com:Goodnight28/AI-web.git');
  const boundOwner = await ownerInst.team.bindRepository({
    projectKey: ownerInst.team.projectKey(),
    name: 'AI-web',
    cwd: ownerLocalRepo,
  });
  assert.equal(boundOwner.remoteUrl, 'https://github.com/Goodnight28/AI-web.git');
  assert.equal(boundOwner.cwd, ownerLocalRepo);

  // 2. Member joins team -> confirms Telegram -> auto-clones AI-web into teams/<teamId>/projects/AI-web!
  const invite = await ownerInst.team.change('invite', { telegramId: 11, key });
  assert.ok('invitation' in invite);
  const memberInst = instance('member');
  await memberInst.team.change('join', { engine: 'codex', invitation: invite.invitation });
  send(11, proof(memberInst.team));

  const expectedMemberRepo = join(memberInst.projectsRoot, stableTeamId, 'projects', 'AI-web');
  await until(() => memberInst.team.folder(boundOwner.id) === expectedMemberRepo);
  assert.equal(memberInst.team.teamId(), stableTeamId);
  assert.ok(existsSync(join(expectedMemberRepo, '.git')));

  // 3. Owner adds a second repo by Git URL only -> owner clones it, member gets broadcast & attempts auto-clone.
  const addedByUrl = await ownerInst.team.bindRepository({
    projectKey: ownerInst.team.projectKey(),
    remoteUrl: 'https://github.com/Goodnight28/private-api',
  });
  assert.equal(addedByUrl.name, 'private-api');
  assert.equal(addedByUrl.remoteUrl, 'https://github.com/Goodnight28/private-api.git');

  const expectedOwnerSecond = join(ownerInst.projectsRoot, stableTeamId, 'projects', 'private-api');
  await until(() => ownerInst.team.folder(addedByUrl.id) === expectedOwnerSecond);

  // Member failed with GitHub auth error -> should expose needsGitHub and NOT spam retries on list().
  await until(async () => {
    const listed = await memberInst.team.shared({ action: 'list' });
    const second = listed.repos.find((r: any) => r.id === addedByUrl.id);
    return second?.clone?.status === 'error' && second.clone.needsGitHub === true;
  });
  const callsBeforeExtraList = cloneCalls.filter(c => c.who === 'member' && c.name === 'private-api').length;
  await memberInst.team.shared({ action: 'list' });
  await delay(60);
  assert.equal(cloneCalls.filter(c => c.who === 'member' && c.name === 'private-api').length, callsBeforeExtraList);

  // 4. Member connects GitHub and clicks Retry (cloneRepo) -> succeeds and binds folder!
  failMemberSecondRepo = false;
  await memberInst.team.cloneRepositoryAction({
    projectKey: memberInst.team.projectKey(),
    id: addedByUrl.id,
  });
  const expectedMemberSecond = join(memberInst.projectsRoot, stableTeamId, 'projects', 'private-api');
  await until(() => memberInst.team.folder(addedByUrl.id) === expectedMemberSecond);

  // 4b. Member syncs a chat over the peer relay -> engine is preserved in host project list & read.
  const memberChatId = '11111111-2222-4333-8444-555555555555';
  await memberInst.team.shared({
    action: 'sync',
    id: memberChatId,
    repo: boundOwner.id,
    engine: 'gemini',
    title: 'Member Gemini chat',
    messages: [{ role: 'user', text: 'Check agent icon' }],
  });
  const ownerListed = await ownerInst.team.shared({ action: 'list' });
  assert.equal(ownerListed.chats.find((c: any) => c.id === memberChatId)?.engine, 'gemini');
  const memberListed = await memberInst.team.shared({ action: 'list' });
  assert.equal(memberListed.chats.find((c: any) => c.id === memberChatId)?.engine, 'gemini');

  // 4c. Tracked team chats expose team name and repository metadata on both host and member.
  ownerInst.team.track(ownerInst.team.projectKey()!, 'owner-repo-chat', 'Owner repo chat', boundOwner.id, 'claude');
  ownerInst.team.track(ownerInst.team.projectKey()!, 'owner-norepo-chat', 'Owner no repo', undefined, 'codex');
  assert.deepEqual(ownerInst.team.chatInfo('owner-repo-chat'), {
    teamName: 'My Project',
    teamRepo: { id: boundOwner.id, name: 'AI-web' },
  });
  assert.deepEqual(ownerInst.team.chatInfo('owner-norepo-chat'), { teamName: 'My Project' });
  assert.equal(ownerInst.team.chatInfo('private-chat'), undefined);

  memberInst.team.track(memberInst.team.projectKey()!, 'member-repo-chat', 'Member repo chat', addedByUrl.id, 'gemini');
  assert.deepEqual(memberInst.team.chatInfo('member-repo-chat'), {
    teamName: 'My Project',
    teamRepo: { id: addedByUrl.id, name: 'private-api' },
  });
  assert.equal(memberInst.team.chatInfo('member-private-chat'), undefined);

  // 5. Leaving the team removes team/data but keeps cloned repos under teams/<teamId>/projects intact!
  await memberInst.team.change('leave');
  assert.equal(existsSync(join(dir, 'member', 'team', 'data')), false);
  assert.ok(existsSync(join(expectedMemberRepo, 'README.md')));
  assert.ok(existsSync(join(expectedMemberSecond, 'README.md')));
});
