import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import Fastify from 'fastify';
import { enableMobileAccess, listAccess, registerAccessRoutes, setAccess, type AccessPaths, type AccessToggle, type Runner } from './access.ts';

const NOW_S = 1_800_000_000;
const NOW = NOW_S * 1000;
let dir: string;
let p: AccessPaths;

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const site = (id: string, text: string) => write(path.join(p.registryDir, `${id}.conf`), text);
const flag = (id: string, since: number, until: number) => write(path.join(p.stateDir, `${id}.on`), `since=${since}\nuntil=${until}\n`);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-access-'));
  p = {
    registryDir: path.join(dir, 'sites'),
    hostsFile: path.join(dir, 'hosts'),
    stateDir: path.join(dir, 'access'),
    tailscaleNet: path.join(dir, 'tailscale0'),
    tailscaleBin: path.join(dir, 'tailscaled'),
    helper: ['/fake/helper'],
  };
  site('examplesite', 'NAME=ExampleSite\nPORT=8443\nUPSTREAM=127.0.0.1:5173\n');
  write(p.hostsFile, 'PUBLIC_IP=203.0.113.10\nTAILSCALE_HOST=my-vps.tailnet-example.ts.net\n');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const find = (list: AccessToggle[], id: string) => list.find((t) => t.id === id);

test('listAccess: site off without flag', () => {
  const t = find(listAccess(p), 'examplesite');
  assert.deepEqual(t, {
    id: 'examplesite',
    kind: 'site',
    name: 'ExampleSite',
    port: 8443,
    url: 'https://203.0.113.10:8443',
    tailscaleUrl: 'https://my-vps.tailnet-example.ts.net:8443',
    on: false,
  });
});

test('listAccess: site on with valid flag', () => {
  flag('examplesite', NOW_S - 60, NOW_S + 10740);
  const t = find(listAccess(p), 'examplesite')!;
  assert.equal(t.on, true);
  assert.equal(t.since, (NOW_S - 60) * 1000);
  assert.equal(t.until, (NOW_S + 10740) * 1000);
});

test('listAccess: an expired flag still counts as on until the timer removes it', () => {
  // Caddy serves while the flag file exists, so the UI must not say "off" before the helper has run
  flag('examplesite', NOW_S - 10800, NOW_S);
  const t = find(listAccess(p), 'examplesite')!;
  assert.equal(t.on, true);
  assert.equal(t.until, NOW);
});

test('listAccess: an unreadable flag still counts as on', () => {
  write(path.join(p.stateDir, 'examplesite.on'), 'garbage');
  const t = find(listAccess(p), 'examplesite')!;
  assert.equal(t.on, true);
  assert.equal(t.since, undefined);
});

test('listAccess: error marker surfaces for sites and tailscale', () => {
  write(path.join(p.stateDir, 'examplesite.err'), 'Не удалось удалить правила ufw для examplesite\n');
  write(p.tailscaleBin, '');
  write(path.join(p.stateDir, 'tailscale.err'), 'Не удалось остановить Tailscale\n');
  const list = listAccess(p);
  assert.equal(find(list, 'examplesite')!.error, 'Не удалось удалить правила ufw для examplesite');
  assert.equal(find(list, 'examplesite')!.on, false);
  assert.equal(find(list, 'tailscale')!.error, 'Не удалось остановить Tailscale');
});

test('listAccess: no tailscaleUrl without TAILSCALE_HOST', () => {
  write(p.hostsFile, 'PUBLIC_IP=203.0.113.10\n');
  assert.equal(find(listAccess(p), 'examplesite')!.tailscaleUrl, undefined);
});

test('listAccess: tailscale hidden when tailscaleBin missing', () => {
  assert.equal(find(listAccess(p), 'tailscale'), undefined);
});

test('listAccess: tailscale on follows tailscaleNet', () => {
  write(p.tailscaleBin, '');
  assert.deepEqual(find(listAccess(p), 'tailscale'), { id: 'tailscale', kind: 'tailscale', name: 'Tailscale', on: false });
  write(p.tailscaleNet, '');
  const t = find(listAccess(p), 'tailscale')!;
  assert.equal(t.on, true);
  assert.equal(t.since, undefined);
  flag('tailscale', NOW_S - 5, NOW_S + 35995);
  assert.equal(find(listAccess(p), 'tailscale')!.until, (NOW_S + 35995) * 1000);
});

test('listAccess: skips bad registry entries', () => {
  site('bad-port', 'NAME=X\nPORT=abc\nUPSTREAM=127.0.0.1:5173\n');
  site('low-port', 'NAME=X\nPORT=443\nUPSTREAM=127.0.0.1:5173\n');
  site('remote', 'NAME=X\nPORT=9443\nUPSTREAM=10.0.0.1:80\n');
  site('noname', 'PORT=9444\nUPSTREAM=127.0.0.1:5173\n');
  site('Bad', 'NAME=X\nPORT=9445\nUPSTREAM=127.0.0.1:5173\n');
  site('tailscale', 'NAME=X\nPORT=9446\nUPSTREAM=127.0.0.1:5173\n');
  write(path.join(p.registryDir, 'notes.txt'), 'NAME=X\nPORT=9447\nUPSTREAM=127.0.0.1:5173\n');
  assert.deepEqual(listAccess(p).map((t) => t.id), ['examplesite']);
});

test('listAccess: missing registry dir gives an empty list', () => {
  fs.rmSync(p.registryDir, { recursive: true });
  assert.deepEqual(listAccess(p), []);
});

test('listAccess: order', () => {
  site('alpha', 'NAME=Alpha\nPORT=9443\nUPSTREAM=127.0.0.1:7000\n');
  write(p.tailscaleBin, '');
  assert.deepEqual(listAccess(p).map((t) => t.id), ['alpha', 'examplesite', 'tailscale']);
});

function fakeRunner(result: { code: number; stdout?: string; stderr?: string }, calls: string[][] = []): Runner {
  return async (cmd) => {
    calls.push(cmd);
    return { stdout: '', stderr: '', ...result };
  };
}

test('setAccess: runs helper with on/off and id', async () => {
  const calls: string[][] = [];
  await setAccess(p, 'examplesite', true, fakeRunner({ code: 0 }, calls));
  await setAccess(p, 'tailscale', false, fakeRunner({ code: 0 }, calls));
  assert.deepEqual(calls, [
    ['/fake/helper', 'on', 'examplesite'],
    ['/fake/helper', 'off', 'tailscale'],
  ]);
});

test('setAccess: helper failure surfaces stderr', async () => {
  await assert.rejects(
    setAccess(p, 'examplesite', false, fakeRunner({ code: 1, stderr: 'x\nне удалось удалить правила ufw\n\n' })),
    { message: 'не удалось удалить правила ufw' },
  );
  await assert.rejects(setAccess(p, 'examplesite', false, fakeRunner({ code: 1 })), { message: 'Не удалось переключить доступ' });
});

test('setAccess: real runner — silent failure gives a readable message', async () => {
  const script = path.join(dir, 'silent-fail');
  write(script, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(script, 0o755);
  await assert.rejects(setAccess({ ...p, helper: [script] }, 'examplesite', true), { message: 'Не удалось переключить доступ' });
});

test('setAccess: real runner — missing helper is named', async () => {
  await assert.rejects(setAccess({ ...p, helper: [path.join(dir, 'nope')] }, 'examplesite', true), /Не удалось запустить .*nope/);
});

test('setAccess: real runner — stderr wins', async () => {
  const script = path.join(dir, 'loud-fail');
  write(script, '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n');
  fs.chmodSync(script, 0o755);
  await assert.rejects(setAccess({ ...p, helper: [script] }, 'examplesite', true), { message: 'sudo: a password is required' });
});

test('setAccess: rejects bad id before running', async () => {
  const calls: string[][] = [];
  await assert.rejects(setAccess(p, '../x', true, fakeRunner({ code: 0 }, calls)));
  assert.deepEqual(calls, []);
});

async function app(run: Runner, changes: AccessToggle[][] = []) {
  const a = Fastify();
  registerAccessRoutes(a, () => p, (t) => changes.push(t), run);
  await a.ready();
  return a;
}

test('routes: GET lists toggles', async () => {
  const a = await app(fakeRunner({ code: 0 }));
  const r = await a.inject({ method: 'GET', url: '/api/access' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().toggles.map((t: AccessToggle) => t.id), ['examplesite']);
});

test('routes: POST switches and returns the new list', async () => {
  const changes: AccessToggle[][] = [];
  const run: Runner = async (cmd) => {
    flag(cmd.at(-1)!, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000) + 10800);
    return { code: 0, stdout: '', stderr: '' };
  };
  const a = await app(run, changes);
  const r = await a.inject({ method: 'POST', url: '/api/access/examplesite', payload: { on: true } });
  assert.equal(r.statusCode, 200);
  assert.equal(find(r.json().toggles, 'examplesite')!.on, true);
  assert.equal(changes.length, 1);
});

test('routes: POST validates body and id', async () => {
  const calls: string[][] = [];
  const a = await app(fakeRunner({ code: 0 }, calls));
  assert.equal((await a.inject({ method: 'POST', url: '/api/access/examplesite', payload: { on: 'yes' } })).statusCode, 400);
  assert.equal((await a.inject({ method: 'POST', url: '/api/access/unknown', payload: { on: true } })).statusCode, 404);
  assert.equal((await a.inject({ method: 'POST', url: '/api/access/..%2Fx', payload: { on: true } })).statusCode, 404);
  assert.deepEqual(calls, []);
});

test('routes: POST reports helper failure', async () => {
  const changes: AccessToggle[][] = [];
  const a = await app(fakeRunner({ code: 1, stderr: 'Не удалось остановить Tailscale\n' }), changes);
  const r = await a.inject({ method: 'POST', url: '/api/access/examplesite', payload: { on: false } });
  assert.equal(r.statusCode, 500);
  assert.equal(r.json().error, 'Не удалось остановить Tailscale');
  assert.equal(changes.length, 1, 'the real state is broadcast even after a failure');
});

test('mobile setup calls only the fixed root-owned action and filters raw sudo errors', async () => {
  await enableMobileAccess(async args => {
    assert.deepEqual(args, ['sudo', '-n', '/usr/local/sbin/claude-web-access', 'on', '@mobile']);
    return { code: 0, stdout: '', stderr: '' };
  });
  const denied = async () => ({ code: 1, stdout: '', stderr: 'sudo: internal details' });
  await assert.rejects(enableMobileAccess(denied), /с правами администратора/);
  await assert.rejects(enableMobileAccess(async () => ({ code: 1, stdout: '', stderr: 'AIWEB_ERROR Порт 9443 уже занят' })), /Порт 9443 уже занят/);
});
