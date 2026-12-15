import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { currentStep, totpAt } from '../../server/src/crypto.ts';
import { prepareIdentityFile, sshArguments, stageRelease, VpsSetup, vpsTarget } from '../src/vps-setup.ts';

const target = { host: '45.67.89.10', port: 2222 };

test('downloaded SSH key permissions change only after confirmation and the original file stays local', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-key-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'server key.pem');
  const contents = '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----\n';
  await fs.writeFile(key, contents);
  await fs.chmod(key, 0o644);
  assert.equal(await prepareIdentityFile(key, async () => false), null);
  assert.equal((await fs.stat(key)).mode & 0o777, 0o644);
  assert.equal(await prepareIdentityFile(key, async (file) => file === key), key);
  assert.equal((await fs.stat(key)).mode & 0o777, 0o600);
  assert.equal(await prepareIdentityFile(key, async () => assert.fail()), key);
  const args = sshArguments(target, 'remote-command', key);
  assert.deepEqual(args.slice(args.indexOf('-i'), args.indexOf('-i') + 4), ['-i', key, '-o', 'IdentitiesOnly=yes']);
  assert.deepEqual(args.slice(-2), [target.host, 'remote-command']);
  assert.equal(sshArguments(target, 'remote-command').includes('-i'), false);
  assert.equal(await fs.readFile(key, 'utf8'), contents);
  await fs.writeFile(key, 'ssh-ed25519 fixture');
  await assert.rejects(prepareIdentityFile(key, async () => assert.fail()), /приватный/);
  await assert.rejects(prepareIdentityFile('relative-path', async () => assert.fail()), /ключа/);
});

test('only explicit public IPv4 targets and numeric SSH ports enter the installer', () => {
  for (const host of ['localhost', 'root@45.67.89.10', '--foo', '10.0.0.4',
    '127.1', '127.0.0.1', '169.254.169.254', '172.16.0.2', '100.64.0.1', '192.168.1.1',
    '192.0.2.1', '198.51.100.1', '203.0.113.1', '224.1.2.3', '255.255.255.255', '1.2.3.4;echo'])
    assert.throws(() => vpsTarget({ host }), /IPv4/);
  for (const port of [0, -1, 80, 443, 8787, 9443, 65536, 1.5, '22', null]) assert.throws(() => vpsTarget({ host: target.host, port }), /порт/);
  assert.deepEqual(vpsTarget({ host: target.host }), { host: target.host, port: 22 });
});

test('retry resumes the target, rejects concurrent changes, and never saves first-account credentials on Mac', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let configured = false, installs = 0, accounts = 0;
  const ops: ConstructorParameters<typeof VpsSetup>[1] = {
    async install(_target, progress, _signal, selectedKey) {
      progress('Проверяем пакеты');
      if (++installs === 1) throw new Error('Обрыв соединения');
      if (installs === 2) assert.equal(selectedKey, '/tmp/key fixture.pem');
    },
    async configured() { return configured; },
    async account(_target, data, _signal, selectedKey) {
      assert.deepEqual(_target, target);
      assert.equal(selectedKey, '/tmp/key fixture.pem');
      assert.equal(data.username, 'admin');
      assert.equal(data.password, 'local-fixture-password');
      if (++accounts === 1) throw new Error('Повторите вход');
      configured = true;
    },
  };
  const initial = new VpsSetup(dir, ops, () => {});
  await initial.restore();
  assert.equal(initial.state.phase, 'idle');
  const first = initial.install(target);
  assert.throws(() => initial.install(target), /уже выполняется/);
  await first;
  assert.equal(initial.state.phase, 'error');
  const wizard = new VpsSetup(dir, ops, () => {});
  await wizard.restore();
  assert.equal(wizard.state.host, target.host);
  assert.equal(wizard.state.port, target.port);
  assert.equal(wizard.state.phase, 'error');
  await wizard.install(target, '/tmp/key fixture.pem');
  assert.equal(wizard.state.phase, 'account');
  assert.equal(JSON.stringify(wizard.state).includes('key fixture.pem'), false);
  const secret = wizard.state.totpSecret!;
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.match(wizard.state.uri!, /otpauth:\/\/totp\//);
  assert.match(wizard.state.qrDataUrl!, /^data:image\/png;base64,/);
  const credentials = { username: 'admin', password: 'local-fixture-password', code: totpAt(secret, currentStep()) };
  assert.throws(() => wizard.account({ ...credentials, code: 'bad' }), /код/);
  await wizard.account(credentials);
  assert.equal(wizard.state.totpSecret, secret);
  assert.equal(wizard.state.message, 'Повторите вход');
  const done = wizard.account(credentials);
  assert.throws(() => wizard.account(credentials), /Сначала/);
  assert.equal(wizard.state.totpSecret, undefined);
  await done;
  assert.equal(wizard.state.phase, 'ready');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'vps-pending.json'), 'utf8')), target);
  await wizard.opened('https://other.invalid');
  await fs.access(path.join(dir, 'vps-pending.json'));
  await wizard.opened('https://' + target.host);
  assert.equal(wizard.state.phase, 'idle');
  assert.deepEqual(await fs.readdir(dir), []);
  await wizard.install(target);
  assert.equal(wizard.state.phase, 'ready');
  assert.equal(wizard.state.totpSecret, undefined);
  assert.throws(() => wizard.account(credentials), /Сначала/);
  assert.equal(accounts, 2);
});

test('failed HTTPS verification never offers credentials or a ready server', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-tls-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const wizard = new VpsSetup(dir, {
    async install() {}, async account() { assert.fail(); },
    async configured() { throw new Error('Ошибка HTTPS'); },
  }, () => {});
  await wizard.install(target);
  assert.equal(wizard.state.phase, 'error');
  assert.equal(wizard.state.message, 'Ошибка HTTPS');
  assert.equal(wizard.state.totpSecret, undefined);
});

test('existing VPS enables mobile from the Mac bundle without bootstrap, account creation or saved secrets', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mobile-setup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.match(stageRelease(true), /deploy\/mobile-access.sh migrate/);
  assert.doesNotMatch(stageRelease(true), /bootstrap-vps|\/home\/|setup-root/);
  assert.match(stageRelease(false), /bootstrap-vps/);
  let count = 0;
  let resume!: () => void;
  const wizard = new VpsSetup(dir, {
    async install() { assert.fail(); }, async account() { assert.fail(); }, async configured() { assert.fail(); },
    async mobile(t, signal, file) {
      count++;
      assert.deepEqual(t, target);
      assert.equal(signal.aborted, false);
      assert.equal(file, '/tmp/ssh-key');
      await new Promise<void>(resolve => { resume = resolve; });
    },
  }, () => {});
  const site = 'https://' + target.host;
  await assert.rejects(wizard.mobile(site + ':9443', 22), /без порта/);
  await assert.rejects(wizard.mobile('https://localhost', 22), /IPv4/);
  const started = wizard.mobile(site, target.port, '/tmp/ssh-key');
  assert.equal(wizard.busy, true);
  assert.throws(() => wizard.install(target), /уже выполняется/);
  await assert.rejects(wizard.mobile(site, target.port), /текущую настройку/);
  resume();
  await started;
  assert.equal(count, 1);
  assert.equal(wizard.busy, false);
  assert.equal(wizard.state.phase, 'idle');
  assert.deepEqual(await fs.readdir(dir), []);
});
