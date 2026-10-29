import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import WebSocket from 'ws';
import { currentStep, generateTotpSecret, hashPassword, totpAt } from '../crypto.ts';

const THREAD = '11111111-1111-4111-8111-111111111111';
const ORIGIN = 'http://127.0.0.1';
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const text = (value: string) => ({ type: 'agentMessage', id: 'answer', text: value });
const thought = (value: string) => ({ type: 'reasoning', id: 'reasoning', summary: [value], content: [] });
const note = (method: string, params: object) => ({ method, params: { threadId: THREAD, turnId: 'turn', ...params } });

test('a subscribed Codex feed keeps growing stream visible and resets to complete text after preliminary HTTP history', { timeout: 20_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-feed-'));
  const scenario = path.join(dir, 'scenario.json');
  const readTurn = { id: 'turn', status: 'inProgress', items: [thought('first thought'), text('first ')] };
  fs.writeFileSync(scenario, JSON.stringify({ mode: 'byMethod', handlers: {
    'account/read': { result: { account: { type: 'chatgpt', planType: 'plus' } } },
    'account/rateLimits/read': { result: { rateLimitsByLimitId: {} } },
    'model/list': { result: { data: [{ model: 'gpt-test', isDefault: true, supportedReasoningEfforts: [], serviceTiers: [], additionalSpeedTiers: [] }], nextCursor: null } },
    'thread/start': { result: { thread: { id: THREAD, cwd: dir, turns: [] } } },
    'thread/list': { result: { data: [], nextCursor: null } },
    'thread/read': { result: { thread: { id: THREAD, cwd: dir, turns: [readTurn] } } },
    'turn/start': { result: { turn: { id: 'turn', status: 'inProgress' } }, emit: [
      note('turn/started', { turn: { id: 'turn', status: 'inProgress' } }),
      note('item/started', { item: thought('') }),
      note('item/reasoning/summaryTextDelta', { itemId: 'reasoning', delta: 'first thought' }),
      note('item/started', { item: text('') }),
      note('item/agentMessage/delta', { itemId: 'answer', delta: 'first ' }),
    ] },
    'thread/name/set': [
      { result: {}, emit: [note('item/agentMessage/delta', { itemId: 'answer', delta: 'final answer' }), note('item/reasoning/summaryTextDelta', { itemId: 'reasoning', delta: ', final reasoning' })] },
      { result: {}, emit: [note('item/completed', { item: thought('first thought, final reasoning') }), note('item/completed', { item: text('first final answer') }), note('turn/completed', { turn: { id: 'turn', status: 'completed', items: [thought('first thought, final reasoning'), text('first final answer')] } })] },
    ],
  } }));
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(import.meta.dirname, 'fake-appserver.ts'))} ${quote(scenario)}\n`, { mode: 0o755 });
  const preload = path.join(dir, 'port.mjs');
  fs.writeFileSync(preload, `import net from 'node:net';
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function(...args) {
  this.once('listening', () => { const address = this.address(); if (address && typeof address !== 'string') process.send({port: address.port}); });
  return listen.apply(this, args);
};`);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 0, host: '127.0.0.1', disableIpAllowlist: true, publicOrigins: [ORIGIN], codexPath: bin, claudePath: '/nonexistent/claude', chatBot: { botToken: '', chatId: '' } }));
  const secret = generateTotpSecret();
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ username: 'test', passwordHash: await hashPassword('test'), totpSecret: secret }), { mode: 0o600 });
  const child = spawn(process.execPath, ['--import', preload, path.resolve(import.meta.dirname, '../index.ts')], { env: { ...process.env, CLAUDE_WEB_CONFIG_DIR: dir, CLAUDE_WEB_DATA_DIR: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), XDG_DATA_HOME: path.join(dir, 'xdg') }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const lines = createInterface({ input: child.stdout! });
  let socket: WebSocket | undefined;
  let stderr = '';
  child.stderr!.on('data', (data) => { stderr += data; });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('message', (message: any) => resolve(message.port));
      child.once('exit', () => reject(new Error(`test server exited: ${stderr}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    let cookie = '';
    const api = (method: string, url: string, body?: object): Promise<any> => new Promise((resolve, reject) => {
      const request = http.request(base + url, { method, headers: { host: '127.0.0.1', origin: ORIGIN, 'x-cw': '1', 'user-agent': 'test-agent', ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, (response) => {
        let payload = '';
        response.on('data', (chunk) => { payload += chunk; });
        response.on('end', () => {
          try {
            assert.equal(response.statusCode, 200, url);
            const json = JSON.parse(payload);
            cookie ||= response.headers['set-cookie']?.[0]?.split(';')[0] || '';
            resolve(json);
          } catch (error) { reject(error); }
        });
      });
      request.on('error', reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
    await api('POST', '/api/auth/login', { username: 'test', password: 'test', code: totpAt(secret, currentStep()) });
    assert.equal((await api('POST', '/api/sessions', { cwd: dir, engine: 'codex', text: 'test' })).id, THREAD);
    const initial = await api('GET', `/api/sessions/${THREAD}/messages?tail=10`);
    assert.deepEqual(initial.items.map((i: any) => i.blocks[0].text), ['first thought', 'first ']);
    const messages: any[] = [];
    const listeners = new Set<() => void>();
    socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { origin: ORIGIN, headers: { host: '127.0.0.1', cookie, 'user-agent': 'test-agent' } });
    socket.on('message', (data) => { messages.push(JSON.parse(String(data))); for (const listener of listeners) listener(); });
    const wait = (predicate: (message: any) => boolean) => new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => { listeners.delete(check); reject(new Error('missing WebSocket update')); }, 6_000);
      function check() { const found = messages.find(predicate); if (found) { clearTimeout(timeout); listeners.delete(check); resolve(found); } }
      listeners.add(check); check();
    });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'subscribe', sessionId: THREAD, total: initial.total, epoch: initial.epoch }));
    const runner = await wait((m) => m.type === 'runner' && m.state?.stream?.blocks?.some((b: any) => b.text === 'first '));
    assert.equal(runner.state.stream.msgId, 'turn');
    await api('POST', `/api/sessions/${THREAD}/rename`, { title: 'grow' });
    await wait((m) => m.type === 'stream' && m.events?.some((e: any) => e.k === 'd' && e.t === 'final answer'));
    // The HTTP snapshot is still provisional while the stream continues.
    const growing = await api('GET', `/api/sessions/${THREAD}/messages?tail=10`);
    assert.equal(growing.items.find((i: any) => i.uuid === 'answer').provisional, true);
    await api('POST', `/api/sessions/${THREAD}/rename`, { title: 'complete' });
    await wait((m) => m.type === 'reset' && m.epoch > initial.epoch);
    const final = await api('GET', `/api/sessions/${THREAD}/messages?tail=10`);
    assert.deepEqual(final.items.map((i: any) => i.blocks[0].text), ['first thought, final reasoning', 'first final answer']);
    assert.equal(final.items.filter((i: any) => i.uuid === 'answer').length, 1);
    assert.equal(final.items.filter((i: any) => i.uuid === 'reasoning').length, 1);
    assert.ok(final.items.every((i: any) => !i.provisional));
  } finally {
    if (socket) { const closed = once(socket, 'close'); socket.close(); await closed; }
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    lines.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
