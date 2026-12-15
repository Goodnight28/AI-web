import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import Fastify from 'fastify';
import QRCode from 'qrcode';
import { mobileRoutes } from './mobile-auth.ts';
import { randomToken, sha256 } from './crypto.ts';

const mobile = 'https://203.0.113.12:9443';
const trusted = 'https://203.0.113.12';
const admin = randomToken(), other = randomToken();
const adminHeaders = { cookie: '__Host-cw=' + admin, 'x-forwarded-for': '198.51.100.1' };
const phoneHeaders = { 'x-cw-mobile': '1', 'x-forwarded-for': '192.0.2.1', 'user-agent': 'iPhone' };

test('PWA pairing, mobile-only sessions, IP changes, replay and revocation on the real HTTP and WS routes', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp('/tmp/aim-');
  const src = path.join(root, 'server');
  await fs.cp(import.meta.dirname, path.join(src, 'src'), { recursive: true });
  if (process.platform !== 'linux') await fs.writeFile(path.join(src, 'src/system.ts'), 'export const disks=()=>[];export const historySince=()=>[];export const onSample=()=>()=>{};export const saveHistory=()=>{};export const systemNow=()=>({});export const topProcesses=async()=>[];');
  await fs.copyFile(path.join(import.meta.dirname, '../package.json'), path.join(src, 'package.json'));
  await fs.symlink(path.join(import.meta.dirname, '../node_modules'), path.join(src, 'node_modules'));
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  server.close();
  const flag = root + '/mobile-origin';
  await fs.writeFile(root + '/allowed', '198.51.100.1\n');
  await fs.writeFile(root + '/config.json', JSON.stringify({ port, publicOrigins: [trusted], ipAllowlistFile: root + '/allowed', mobileOriginFile: flag, updates: { autoUpdate: false } }));
  await fs.writeFile(root + '/auth.json', JSON.stringify({ username: 'test', passwordHash: 'unusable', totpSecret: 'test' }));
  const session = { ip: '198.51.100.1', createdAt: Date.now(), lastSeenAt: Date.now(), userAgent: 'Mac' };
  await fs.writeFile(root + '/state.json', JSON.stringify({ webSessions: {
    [sha256(admin)]: { ...session, id: 'a' }, [sha256(other)]: { ...session, id: 'b' },
  } }));
  const child = spawn(process.execPath, ['src/index.ts'], { cwd: src, env: { ...process.env, HOME: root, CLAUDE_WEB_CONFIG_DIR: root,
    CLAUDE_WEB_DATA_DIR: root, CLAUDE_CONFIG_DIR: root + '/claude', XDG_DATA_HOME: root + '/xdg', CODEX_HOME: root + '/codex' } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    await fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  for (let i = 0; i < 200 && !log.includes('claude-web listening') && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 50));
  assert.match(log, /claude-web listening/);
  function api(origin: string, url: string, payload?: unknown, expected = 200, headers: Record<string, string> = {}) {
    return new Promise<{ data: any; cookie: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: url, method: payload === undefined ? 'GET' : 'POST',
        headers: { host: new URL(origin).host, origin, 'x-cw': '1', 'content-type': 'application/json',
          ...(origin === mobile ? phoneHeaders : adminHeaders), ...headers } }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== expected) return reject(new Error(url + ' expected ' + expected + ', got ' + res.statusCode + ' ' + body));
          resolve({ data: body.startsWith('{') ? JSON.parse(body) : body, cookie: res.headers['set-cookie']?.[0].split(';')[0] ?? '' });
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify(payload));
    });
  }
  await api(trusted, '/api/devices/start', {}, 409);
  await api(mobile, '/api/auth/status', undefined, 403);
  await fs.writeFile(flag, mobile);
  await api(trusted, '/api/auth/status', undefined, 403, { 'x-forwarded-for': '192.0.2.1' });
  await api(mobile, '/api/auth/status', undefined, 403, { 'x-cw-mobile': '' });
  await api(mobile, '/api/auth/login', {}, 404);
  await api(mobile, '/api/auth/desktop/start', {}, 404);
  await api(mobile, '/api/devices/start', {}, 404, { cookie: adminHeaders.cookie });
  await api(mobile, '/api/auth/sessions', undefined, 401, { cookie: adminHeaders.cookie });
  await api(mobile, '/api/mobile/claim', {}, 403, { origin: trusted });
  await api(mobile, '/api/mobile/claim', {}, 403, { 'x-cw': '' });
  await api(mobile, '/api/mobile/prepare', { secret: 'invalid' }, 410);
  await api(trusted, '/api/mobile/claim', {}, 404);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const key = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url');
  async function enroll() {
    const { data: { id, qr, manual } } = await api(trusted, '/api/devices/start', {});
    assert.match(qr, /^data:image\/png/);
    await api(mobile, '/api/mobile/claim', { manual, key: 'bad' }, 400);
    const { data: { code } } = await api(mobile, '/api/mobile/claim', { manual, key });
    assert.match(code, /^\d{6}$/);
    await api(mobile, '/api/mobile/claim', { manual, key }, 410);
    assert.deepEqual((await api(mobile, '/api/mobile/challenge', { key })).data, { code });
    const approval = { id, action: 'approve', code };
    await api(trusted, '/api/devices/pair', approval, 410, { cookie: '__Host-cw=' + other });
    await api(trusted, '/api/devices/pair', { ...approval, code: 'bad' }, 409);
    await api(trusted, '/api/devices/pair', approval);
    await api(trusted, '/api/devices/pair', approval, 410);
  }
  const proof = async () => {
    const { data: { nonce } } = await api(mobile, '/api/mobile/challenge', { key });
    assert.ok(nonce);
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, Buffer.from('ai-web/mobile/v1/' + nonce));
    return { nonce, signature: Buffer.from(sig).toString('base64url') };
  };
  await enroll();
  const invalid = await proof();
  await api(mobile, '/api/mobile/verify', { ...invalid, signature: randomToken(64) }, 403);
  await api(mobile, '/api/mobile/verify', invalid, 403);
  const credentials = await proof();
  const { cookie } = await api(mobile, '/api/mobile/verify', credentials);
  assert.match(cookie, /^__Host-cw-mobile=/);
  await api(mobile, '/api/mobile/verify', credentials, 403);
  await api(mobile, '/api/auth/sessions', undefined, 200, { cookie, 'x-forwarded-for': '192.0.2.54' });
  await api(trusted, '/api/auth/sessions', undefined, 401, { cookie: cookie.replace('-mobile', '') });
  await api(mobile, '/api/auth/sessions', undefined, 401, { cookie: adminHeaders.cookie.replace('cw=', 'cw-mobile=') });
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/ws', { origin: mobile, headers: { host: new URL(mobile).host, ...phoneHeaders, cookie } });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  const { data: { devices } } = await api(trusted, '/api/devices');
  assert.equal(devices.length, 1);
  assert.equal(devices[0].name, 'iPhone');
  const outstanding = await proof();
  const closed = once(ws, 'close');
  await api(trusted, '/api/devices/revoke', { id: devices[0].id });
  assert.equal((await closed)[0], 4001);
  await api(mobile, '/api/mobile/verify', outstanding, 403);
  await api(mobile, '/api/auth/sessions', undefined, 401, { cookie });
  assert.equal((await api(mobile, '/api/mobile/challenge', { key })).data.unknown, true);
  await enroll();
  await fs.writeFile(root + '/login-lock.json', JSON.stringify({ reason: 'test', at: Date.now() }));
  await api(mobile, '/api/mobile/challenge', { key }, 423);
  await fs.unlink(root + '/login-lock.json');
  await api(trusted, '/api/auth/revoke', { all: true });
  assert.equal((await api(mobile, '/api/mobile/challenge', { key })).data.unknown, true);
  await fs.unlink(flag);
  await api(mobile, '/api/auth/status', undefined, 403);
});

test('QR fragment becomes a single-use HttpOnly handoff, with cancellation, expiry and source revocation', async t => {
  const app = Fastify();
  t.after(() => app.close());
  let live = true;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const qr = t.mock.method(QRCode, 'toDataURL');
  app.addHook('onRequest', async req => {
    req.webSession = { hash: 'desktop', id: 'one' };
    req.cookiesByName = Object.fromEntries((req.headers.cookie ?? '').split('; ').map(x => x.split('=')));
  });
  mobileRoutes(app, {
    configured: true, isAlive: () => live, getLock: () => null, mobileDevices: () => [],
    trustDevice: () => assert.fail('invalid approval'), forgetDevice: () => {}, mobileSession: () => assert.fail('invalid login'),
  }, () => mobile, () => {});
  const post = (url: string, payload: object, cookie = '') => app.inject({ method: 'POST', url: '/api/' + url, payload, headers: { cookie } });
  const start = async () => {
    const { id } = (await post('devices/start', {})).json();
    const url = new URL(String(qr.mock.calls.at(-1)!.arguments[0]));
    assert.equal(url.origin, mobile);
    assert.equal(url.search, '');
    const secret = url.hash.slice('#pair='.length);
    const prepared = await post('mobile/prepare', { secret });
    assert.equal(prepared.statusCode, 200);
    const header = String(prepared.headers['set-cookie']);
    assert.match(header, /^__Host-cw-pair=.*; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=300$/);
    assert.ok(!header.includes(secret));
    assert.equal((await post('mobile/prepare', { secret })).statusCode, 410);
    return { id, cookie: header.split(';')[0] };
  };
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const key = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url');
  const first = await start();
  assert.equal((await post('mobile/claim', { key }, first.cookie)).statusCode, 200);
  assert.equal((await post('mobile/claim', { key }, first.cookie)).statusCode, 410);
  await post('devices/pair', { id: first.id, action: 'cancel' });
  assert.equal((await post('mobile/challenge', { key })).json().unknown, true);
  const expired = await start();
  now += 300_001;
  assert.equal((await post('mobile/claim', { key }, expired.cookie)).statusCode, 410);
  const revoked = await start();
  live = false;
  assert.equal((await post('mobile/claim', { key }, revoked.cookie)).statusCode, 410);
});

test('only an explicit pairing request provisions the listener and waits for verified readiness', async t => {
  const app = Fastify();
  t.after(() => app.close());
  let url = '', calls = 0, live = true;
  app.addHook('onRequest', async req => { req.webSession = { hash: 'trusted', id: 'one' }; });
  mobileRoutes(app, {
    configured: true, isAlive: () => live, getLock: () => null, mobileDevices: () => [],
    trustDevice: () => assert.fail(), forgetDevice: () => {}, mobileSession: () => assert.fail(),
  }, () => url, () => {}, async () => {
    calls++;
    if (calls === 1) throw Error('Порт занят');
    if (calls === 2) return;
    if (calls === 3) { live = false; return; }
    url = mobile;
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  const start = () => app.inject({ method: 'POST', url: '/api/devices/start', payload: {} });
  await app.inject({ method: 'GET', url: '/api/devices' });
  assert.equal(calls, 0);
  assert.equal((await start()).json().error, 'Порт занят');
  assert.equal((await start()).statusCode, 409);
  assert.equal((await start()).statusCode, 403);
  live = true;
  const results = await Promise.all([start(), start()]);
  assert.ok(results.every(r => r.json().qr.startsWith('data:image/png')));
  assert.equal((await start()).statusCode, 200);
  assert.equal(calls, 4);
});
