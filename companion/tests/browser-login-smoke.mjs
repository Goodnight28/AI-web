import fs from 'node:fs/promises';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { X509Certificate, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { sessionPartition } from '../src/site-policy.ts';
import { hashPassword, generateTotpSecret, totpAt, currentStep } from '../../server/src/crypto.ts';
const exec = promisify(execFile), require = createRequire(import.meta.url);
const { _electron } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const project = path.resolve(import.meta.dirname, '..');
const directory = await fs.mkdtemp('/tmp/aw-login-');
const profile = path.join(directory, 'profile'), fixture = path.join(directory, 'fixture');
for (const dir of ['profile', 'config', 'data', 'claude', 'home', 'fixture/server', 'fixture/web']) await fs.mkdir(path.join(directory, dir), { recursive: true });
await fs.cp(path.join(project, '../server/src'), path.join(fixture, 'server/src'), { recursive: true });
// The production server targets Linux; only host metrics are stubbed on a Mac.
if (process.platform !== 'linux') await fs.writeFile(path.join(fixture, 'server/src/system.ts'), `export const disks=()=>[];export const historySince=()=>[];export const onSample=()=>()=>{};export const saveHistory=()=>{};export const systemNow=()=>({});export const topProcesses=async()=>[];`);
await fs.copyFile(path.join(project, '../server/package.json'), path.join(fixture, 'server/package.json'));
await fs.symlink(path.join(project, '../server/node_modules'), path.join(fixture, 'server/node_modules'));
await fs.symlink(path.join(project, '../web/dist'), path.join(fixture, 'web/dist'));
await exec('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(directory, 'key.pem'), '-out', path.join(directory, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost']);
const cert = await fs.readFile(path.join(directory, 'cert.pem')), key = await fs.readFile(path.join(directory, 'key.pem'));
const fingerprint = new X509Certificate(cert).fingerprint256;
const reservation = net.createServer(); await new Promise(r => reservation.listen(0, '127.0.0.1', r)); const port = reservation.address().port; await new Promise(r => reservation.close(r));
const proxy = https.createServer({ key, cert }, (req, res) => {
  const upstream = http.request({ hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, received => { res.writeHead(received.statusCode, received.headers); received.pipe(res); });
  upstream.on('error', () => { res.writeHead(502); res.end(); }); req.pipe(upstream);
});
await new Promise(r => proxy.listen(0, '127.0.0.1', r)); const site = 'https://localhost:' + proxy.address().port;
const secret = generateTotpSecret();
await fs.writeFile(path.join(directory, 'config/config.json'), JSON.stringify({ port, host: '127.0.0.1', disableIpAllowlist: true, publicOrigins: [site] }));
await fs.writeFile(path.join(directory, 'config/auth.json'), JSON.stringify({ username: 'fixture', passwordHash: await hashPassword('fixture-password'), totpSecret: secret }), { mode: 0o600 });
const initial = { id: randomUUID(), name: 'Fixture Mac', host: '', sshUser: 'dev', cliPath: '~/.local/bin/claude-web', roots: [], commands: false, login: false, mcps: [], webUrl: '', autoCheckUpdates: false, appearance: { theme: 'light', compact: false, minimizeToMenu: true } };
await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify(initial));
let logs = '', application;
const server = spawn(process.execPath, ['src/index.ts'], { cwd: path.join(fixture, 'server'), env: { ...process.env, HOME: path.join(directory, 'home'), CLAUDE_WEB_CONFIG_DIR: path.join(directory, 'config'), CLAUDE_WEB_DATA_DIR: path.join(directory, 'data'), CLAUDE_CONFIG_DIR: path.join(directory, 'claude'), XDG_DATA_HOME: path.join(directory, 'xdg'), CODEX_HOME: path.join(directory, 'codex') }, stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.on('data', b => { logs += b; }); server.stderr.on('data', b => { logs += b; });
const pause = ms => new Promise(r => setTimeout(r, ms));
async function remote(prefix, excludedUrl) { for (let i = 0; i < 100; i++) { const page = application.context().pages().find(page => !page.isClosed() && page.url().startsWith(prefix) && page.url() !== excludedUrl); if (page) return page; await pause(50); } throw new Error('Page missing: ' + prefix); }
async function launch() {
  application = await _electron.launch({ executablePath: process.env.CONNECT_EXECUTABLE || require('electron'), args: process.env.CONNECT_EXECUTABLE ? [] : [project], env: { ...process.env, AI_WEB_CONNECT_DATA_DIR: profile } });
  const native = await application.firstWindow(); native.setDefaultTimeout(10000);
  await application.evaluate(({ session, shell, BrowserWindow }, { partition, fingerprint }) => {
    const trust = (req, callback) => { const X509 = process.getBuiltinModule('node:crypto').X509Certificate; callback(req.hostname === 'localhost' && new X509(req.certificate.data).fingerprint256 === fingerprint ? 0 : -3); };
    session.fromPartition(partition).setCertificateVerifyProc(trust);
    session.fromPartition('browser-login-fixture').setCertificateVerifyProc(trust);
    shell.openExternal = async url => { globalThis.fixtureBrowser?.destroy(); const browser = new BrowserWindow({ width: 620, height: 850, webPreferences: { partition: 'browser-login-fixture', nodeIntegration: false, contextIsolation: true, sandbox: true } }); globalThis.fixtureBrowser = browser; await browser.loadURL(url); };
  }, { partition: sessionPartition(site), fingerprint });
  return native;
}
try {
  for (let i = 0; i < 150 && !logs.includes('claude-web listening'); i++) { if (server.exitCode !== null) throw new Error(logs.slice(-2000)); await pause(100); }
  assert.match(logs, /claude-web listening/);
  const native = await launch();
  await native.getByLabel('Адрес сайта AI-web', { exact: true }).fill(site); await native.getByRole('button', { name: 'Открыть чаты', exact: true }).click();
  const chat = await remote(site + '/'); chat.setDefaultTimeout(10000);
  await chat.getByRole('link', { name: 'Войти через браузер', exact: true }).click({ noWaitAfter: true });
  await native.getByRole('heading', { name: 'Завершите вход в браузере' }).waitFor();
  const canceledUrl = (await remote(site + '/desktop-login?')).url();
  await native.getByRole('button', { name: 'Отмена', exact: true }).click();
  assert.equal((await native.evaluate(() => window.computer.state())).chat.browserLogin, undefined);
  assert.equal((await native.evaluate(() => window.computer.state())).chat.state, 'ready');
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith('file:')).contentView.children.some(view => view.webContents && view.getVisible())), true);
  await chat.getByRole('link', { name: 'Войти через браузер', exact: true }).click({ noWaitAfter: true });
  let browser = await remote(site + '/desktop-login?', canceledUrl); browser.setDefaultTimeout(10000);
  await browser.getByRole('textbox', { name: 'Логин', exact: true }).fill('fixture');
  await browser.getByLabel('Пароль', { exact: true }).fill('fixture-password');
  await browser.getByLabel('Код из приложения', { exact: true }).fill(totpAt(secret, currentStep()));
  await browser.getByRole('button', { name: 'Войти', exact: true }).click();
  await browser.getByRole('heading', { name: 'Войти в настольный AI-web?' }).waitFor();
  await browser.getByRole('button', { name: 'Отмена', exact: true }).click();
  const deniedUrl = browser.url();
  await native.getByRole('heading', { name: 'Не удалось войти', exact: true }).waitFor();
  await native.getByRole('button', { name: 'Начать заново', exact: true }).click();
  browser = await remote(site + '/desktop-login?', deniedUrl); browser.setDefaultTimeout(10000);
  await browser.getByRole('heading', { name: 'Войти в настольный AI-web?' }).waitFor();
  const code = await native.getByLabel('Код подтверждения', { exact: true }).innerText();
  await native.screenshot({ path: '/tmp/ai-web-browser-login-native.png' });
  assert.equal(await browser.getByLabel('Код подтверждения', { exact: true }).innerText(), code);
  assert.equal((await native.evaluate(() => window.computer.state())).chat.browserLogin.state, 'waiting');
  await browser.screenshot({ path: '/tmp/ai-web-browser-login-confirm.png' });
  await browser.getByRole('button', { name: 'Подтвердить вход', exact: true }).click();
  await browser.getByRole('heading', { name: 'Вход в приложение разрешён' }).waitFor();
  await chat.waitForFunction(() => !document.querySelector('input[type=password]') && document.querySelector('.shell'), { timeout: 15000 });
  assert.deepEqual(await chat.evaluate(() => ({ computer: typeof window.computer, require: typeof require, process: typeof process })), { computer: 'undefined', require: 'undefined', process: 'undefined' });
  assert.equal(await chat.evaluate(() => document.cookie.includes('__Host-cw')), false);
  const cookies = await application.evaluate(({ session }, partition) => session.fromPartition(partition).cookies.get({ name: '__Host-cw' }).then(values => values.map(({ name, secure, httpOnly, sameSite }) => ({ name, secure, httpOnly, sameSite }))), sessionPartition(site));
  assert.deepEqual(cookies, [{ name: '__Host-cw', secure: true, httpOnly: true, sameSite: 'strict' }]);
  await application.close(); application = undefined;
  const reopened = await launch(); const resumed = await remote(site + '/'); resumed.setDefaultTimeout(10000);
  await resumed.locator('.shell').waitFor(); assert.equal((await reopened.evaluate(() => window.computer.state())).settings.id, initial.id);
  console.log('Passed: real isolated server + browser login, password/2FA, native cancellation, browser rejection/retry, matching-code approval, HttpOnly desktop session, sandbox isolation and login persistence.');
} finally {
  await application?.close(); server.kill('SIGTERM'); await Promise.race([new Promise(r => server.once('exit', r)), pause(8000)]); if (server.exitCode === null) server.kill('SIGKILL');
  proxy.closeAllConnections(); await new Promise(r => proxy.close(r));
  if (process.env.KEEP_LOGIN_FIXTURE) console.log('Fixture retained:', directory); else await fs.rm(directory, { recursive: true, force: true });
}
