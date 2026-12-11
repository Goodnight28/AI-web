import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserClipboard, browserDisplay, validLoginUrl } from './login-browser-runtime.ts';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createBrowserRuntime } from './login-browser-runtime.ts';

test('real agent VNC controller rotates credentials and can end independently of Chromium and its spectator', {
  skip: process.platform !== 'linux' || !process.env.CW_TEST_AGENT_VNC_CONFIG,
  timeout: 45_000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dedicated-agent-vnc-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  await fs.copyFile(process.env.CW_TEST_AGENT_VNC_CONFIG!, path.join(root, 'runtime.json'));
  const runtime = await createBrowserRuntime({width: 900, height: 600}, {dir: root, agent: true});
  t.after(() => runtime.close());
  const exited: boolean[] = [];
  runtime.onExit?.(() => { exited.push(true); });
  const banner = async (port: number) => {
    const socket = net.connect(port, '127.0.0.1');
    try { return (await once(socket, 'data', {signal: AbortSignal.timeout(3000)}))[0].toString().trim(); }
    finally { socket.destroy(); }
  };
  await runtime.open('about:blank');
  const targets = async () => {
    const { targetInfos } = await runtime.devtools!('Target.getTargets');
    assert.ok(Array.isArray(targetInfos));
    return targetInfos.filter(target => target.type === 'page').map(target => target.targetId);
  };
  const original = await targets();
  assert.ok(original.length);
  const first = await runtime.controlConnection!();
  assert.notEqual(first.port, runtime.port);
  assert.notEqual(first.password, runtime.password);
  assert.match(await banner(first.port), /^RFB 003\./);
  await assert.rejects(runtime.controlConnection!(), {status: 409});
  await first.close();
  await assert.rejects(banner(first.port), {code: 'ECONNREFUSED'});
  const second = await runtime.controlConnection!();
  assert.notEqual(first.password, second.password);
  await first.close(); // stale lease cleanup never closes the new controller
  assert.match(await banner(second.port), /^RFB 003\./);
  assert.match(await banner(runtime.port), /^RFB 003\./);
  assert.deepEqual(await targets(), original);
  assert.deepEqual(exited, []);
  await runtime.close();
  await second.close();
  await assert.rejects(banner(second.port), {code: 'ECONNREFUSED'});
  await assert.rejects(runtime.controlConnection!(), {status: 409});
});

test('login can only read its VPS display clipboard and agent displays have no clipboard access', () => {
  const env = { DISPLAY: ':1234', XAUTHORITY: '/private/display' };
  const signal = new AbortController().signal;
  const login = browserClipboard('login', '/usr/bin/xclip', '/tmp', env, signal);
  assert.equal(typeof login.readClipboard, 'function');
  assert.equal(login.setClipboard, undefined);
  assert.deepEqual(browserClipboard('login', undefined, '/tmp', env, signal), {});
  assert.deepEqual(browserClipboard('agent', '/usr/bin/xclip', '/tmp', env, signal), {});
  const workspace = browserClipboard('workspace', '/usr/bin/xclip', '/tmp', env, signal);
  assert.equal(typeof workspace.readClipboard, 'function');
  assert.equal(typeof workspace.setClipboard, 'function');
});

test('browser framebuffer respects device density and bounds its physical allocation', () => {
  const viewport = { width: 1200, height: 800 };
  assert.deepEqual(browserDisplay(viewport), { density: 1, pixelWidth: 1200, pixelHeight: 800 });
  assert.deepEqual(browserDisplay({ ...viewport, devicePixelRatio: 2 }), { density: 2, pixelWidth: 2400, pixelHeight: 1600 });
  assert.deepEqual(browserDisplay({ ...viewport, devicePixelRatio: 1.25 }), { density: 1.25, pixelWidth: 1500, pixelHeight: 1000 });
  assert.deepEqual(browserDisplay({ width: 390, height: 700, devicePixelRatio: 3 }), { density: 3, pixelWidth: 1170, pixelHeight: 2100 });
  assert.equal(browserDisplay({ ...viewport, devicePixelRatio: NaN }).density, 1);
  for (const size of [{ width: 3000, height: 600 }, { width: 2200, height: 1800 }]) {
    const { pixelWidth, pixelHeight, density } = browserDisplay({ ...size, devicePixelRatio: 100 });
    assert.ok(density >= 1);
    assert.ok(pixelWidth <= 4096 && pixelHeight <= 4096);
    assert.ok(pixelWidth * pixelHeight <= 3840 * 2160);
    assert.ok(Math.abs(pixelWidth - size.width * density) < 1);
    assert.ok(Math.abs(pixelHeight - size.height * density) < 1);
  }
});

test('only real provider HTTPS authorization pages may start the browser', () => {
  for (const url of ['https://claude.ai/oauth/authorize?a=1', 'https://claude.com/oauth/authorize', 'https://platform.claude.com/oauth/authorize', 'https://auth.openai.com/oauth/authorize', 'https://chatgpt.com/oauth/authorize']) assert.equal(validLoginUrl(url), true, url);
  for (const url of ['javascript:alert(1)', 'http://claude.ai/login', 'https://claude.ai.evil.test', 'https://user:pass@claude.ai/login', 'https://127.0.0.1', 'https://claude.ai:444/login', 'file:///etc/passwd', 'https://evil.test']) assert.equal(validLoginUrl(url), false, url);
});

test('only Gemini may open the exact Google OAuth endpoints', () => {
  const query = '?state=test&redirect_uri=http%3A%2F%2Flocalhost%3A38001%2Fauth%2Fcallback';
  for (const path of ['/o/oauth2/auth', '/o/oauth2/v2/auth']) {
    const url = `https://accounts.google.com${path}${query}`;
    assert.equal(validLoginUrl(url, 'gemini'), true);
    for (const provider of [undefined, 'claude', 'codex'] as const) assert.equal(validLoginUrl(url, provider), false);
  }
  for (const url of [
    'https://accounts.google.com/', 'https://accounts.google.com/o/oauth2/redirect',
    'https://accounts.google.com.evil.test/o/oauth2/v2/auth', 'https://test@accounts.google.com/o/oauth2/v2/auth',
    'https://accounts.google.com:444/o/oauth2/v2/auth', 'http://accounts.google.com/o/oauth2/v2/auth', 'https://claude.ai/oauth/authorize',
  ]) assert.equal(validLoginUrl(url + query, 'gemini'), false, url);
  const authorize = new URL('https://accounts.google.com/o/oauth2/auth');
  for (const redirect of ['', 'https://other.example/auth/callback', 'http://localhost.evil.test:38001/auth/callback', 'http://localhost:38001/elsewhere']) {
    authorize.searchParams.set('redirect_uri', redirect);
    assert.equal(validLoginUrl(authorize.href, 'gemini'), false);
  }
  authorize.searchParams.append('redirect_uri', 'http://localhost:38001/auth/callback');
  assert.equal(validLoginUrl(authorize.href, 'gemini'), false);
});

test('browser environment keeps all settings/cache and runtime files in the disposable session and drops arbitrary inherited secrets', async () => {
  const { runtimeEnvironment } = await import('./login-browser-runtime.ts');
  const env = runtimeEnvironment('/tmp/test-login', ':999', '/private/lib', { PATH: '/bin', HOME: '/home/test', LANG: 'C.UTF-8', XDG_CONFIG_HOME: '/home/test/config', DBUS_SESSION_BUS_ADDRESS: 'private', CUSTOM_CREDENTIAL: 'secret', API_KEY: 'secret' });
  assert.equal(env.XDG_CONFIG_HOME, '/tmp/test-login/config');
  assert.equal(env.XDG_CACHE_HOME, '/tmp/test-login/cache');
  assert.equal(env.XDG_DATA_HOME, '/tmp/test-login/data');
  assert.equal(env.XDG_RUNTIME_DIR, '/tmp/test-login/run');
  assert.equal(env.DISPLAY, ':999');
  assert.equal(env.HOME, '/home/test');
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, undefined);
  assert.equal(env.CUSTOM_CREDENTIAL, undefined);
  assert.equal(env.API_KEY, undefined);
});

test('Google profile is opt-in, keeps preferences, rotates downloads and can be forgotten independently', async t => {
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { remembersGoogle, setGoogleProfile, prepareGoogleProfile } = await import('./login-browser-runtime.ts');
  const root = fs.mkdtempSync(join(tmpdir(), 'google-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(remembersGoogle(root), false);
  fs.mkdirSync(join(root, 'workspace'));
  setGoogleProfile(true, root);
  const home = join(root, 'google-login');
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  const profile = join(home, 'profile');
  const prefs = join(profile, 'Default', 'Preferences');
  prepareGoogleProfile(profile, join(root, 'first'));
  const old = JSON.parse(fs.readFileSync(prefs, 'utf8'));
  old.profile.test = 42;
  fs.writeFileSync(prefs, JSON.stringify(old));
  setGoogleProfile(true, root);
  prepareGoogleProfile(profile, join(root, 'second'));
  const next = JSON.parse(fs.readFileSync(prefs, 'utf8'));
  assert.equal(next.profile.test, 42);
  assert.equal(next.profile.password_manager_enabled, false);
  assert.equal(next.download.default_directory, join(root, 'second'));
  assert.equal(remembersGoogle(root), true);
  setGoogleProfile(false, root);
  assert.equal(remembersGoogle(root), false);
  assert.equal(fs.existsSync(prefs), false);
  assert.ok(fs.existsSync(join(root, 'workspace')));
});
