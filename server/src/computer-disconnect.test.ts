import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { ComputerManager } from './computer/manager.ts';
import { MAX_FRAME_BYTES, PROTOCOL_VERSION, textResult, type WireMessage } from './computer/protocol.ts';
import { registerComputerControl } from './computer/routes.ts';

// ws can enter CLOSING before it emits close. Keep those events separate so the
// handler's awaited reply always lands in that window, without a timing race.
class Socket extends EventEmitter {
  readyState = 1;
  sent: WireMessage[] = [];
  writeError?: Error;
  send(data: string, done?: (error?: Error) => void) {
    assert.equal(this.readyState, 1, 'cannot write to a closing socket');
    this.sent.push(JSON.parse(data));
    const error = this.writeError;
    queueMicrotask(() => done?.(error));
  }
  receive(message: WireMessage) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  close() { this.readyState = 2; }
  terminate() { this.readyState = 3; }
  finishClose() { this.readyState = 3; this.emit('close'); }
}

function setup(t: TestContext) {
  const manifest = { id: 'mac', name: 'Mac', platform: 'macos', roots: [{ id: 'project', name: 'Project', path: '/project' }], commands: false, mcps: [] };
  const binding = { id: 'binding', sessionId: 'chat', computerId: manifest.id, rootId: 'project', cwd: '/project', mcpIds: [] };
  const manager = new ComputerManager({ computers: {}, computerBindings: { binding } }, () => {}, () => 'default', () => {}, () => {});
  t.after(() => manager.stop());
  let connect!: (socket: Socket) => void;
  registerComputerControl({
    get(path: string, _options: unknown, handler: typeof connect) {
      assert.equal(path, '/computer/connect');
      connect = handler;
    },
    post() {},
  } as unknown as FastifyInstance, manager);
  async function register() {
    const socket = new Socket();
    connect(socket);
    socket.receive({ id: 'register', method: 'register', params: { protocolVersion: PROTOCOL_VERSION, manifest } });
    await nextTurn();
    assert.deepEqual(socket.sent.shift(), { id: 'register', result: { computerId: manifest.id } });
    return socket;
  }
  const read = () => manager.call(binding.id, 'read_file', { path: 'file.txt' }, 'read');
  return { manager, register, read };
}

for (const method of ['ping', 'unknown']) {
  test('closing WebSocket while replying to ' + method + ' does not leak a rejection', { timeout: 3000 }, async t => {
    const { register, read, manager } = setup(t);
    const socket = await register();
    const interrupted = assert.rejects(read(), { status: 503 });
    assert.equal(socket.sent.shift()?.method, 'execute');
    socket.receive({ id: 'late', method });
    socket.close();
    // node:test fails on any unhandled rejection, including a failed error reply.
    await nextTurn();
    assert.deepEqual(socket.sent, []);
    await interrupted;
    assert.equal(manager.list()[0].online, false);
    socket.finishClose();
  });
}

test('reconnect replaces a closing peer and a stale close cannot interrupt the replacement', { timeout: 3000 }, async t => {
  const { register, read, manager } = setup(t);
  const old = await register();
  const interrupted = assert.rejects(read(), { status: 503 });
  const oldRequest = old.sent.shift()!;
  assert.equal(oldRequest.method, 'execute');
  old.close();
  const current = await register();
  await interrupted;
  const result = read();
  const request = current.sent.shift()!;
  assert.equal(request.method, 'execute');
  old.receive({ id: oldRequest.id, result: textResult('stale') });
  old.finishClose();
  assert.equal(manager.list()[0].online, true);
  current.receive({ id: request.id, result: textResult('replacement') });
  assert.equal((await result).content[0].text, 'replacement');
});

test('asynchronous WebSocket write failure rejects outstanding calls before close', { timeout: 3000 }, async t => {
  const { register, read, manager } = setup(t);
  const socket = await register();
  const first = assert.rejects(read(), { status: 503 });
  socket.writeError = new Error('write EPIPE');
  const second = assert.rejects(read(), { status: 503 });
  await Promise.all([first, second]);
  assert.equal(manager.list()[0].online, false);
  assert.notEqual(socket.readyState, 1);
  socket.finishClose();
});

test('a synchronous write failure closes only the failed connection', { timeout: 3000 }, async t => {
  const { register, read, manager } = setup(t);
  const socket = await register();
  t.mock.method(socket, 'send', () => { throw new Error('socket closed during send'); });
  await assert.rejects(read(), { status: 503 });
  assert.equal(manager.list()[0].online, false);
  const replacement = await register();
  socket.finishClose();
  replacement.receive({ id: 'check', method: 'ping' });
  await nextTurn();
  assert.deepEqual(replacement.sent.shift(), { id: 'check', result: {} });
});

test('an oversized reply returns a bounded error and keeps a healthy socket usable', async t => {
  const { register, manager } = setup(t);
  const socket = await register();
  t.mock.method(manager, 'elicit', async () => ({ action: 'accept', content: { text: 'a'.repeat(MAX_FRAME_BYTES) } }));
  socket.receive({ id: 'large', method: 'elicit', params: { bindingId: 'binding', request: {} } });
  await nextTurn();
  const reply = socket.sent.shift();
  assert.equal(reply?.id, 'large');
  assert.match(reply?.error?.message ?? '', /размер/);
  socket.receive({ id: 'check', method: 'ping' });
  await nextTurn();
  assert.deepEqual(socket.sent.shift(), { id: 'check', result: {} });
  assert.equal(manager.list()[0].online, true);
});

test('real WebSocket accepts the same Mac after repeated disconnects during ping', { timeout: 10000 }, async t => {
  const app = Fastify();
  const manager = new ComputerManager({ computers: {}, computerBindings: {} }, () => {}, () => 'default', () => {}, () => {});
  await app.register(websocket);
  registerComputerControl(app, manager);
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const socket of app.websocketServer.clients) socket.terminate();
    manager.stop();
    await app.close();
  });
  const manifest = { id: 'reconnecting', name: 'Mac', platform: 'macos', roots: [], commands: false, mcps: [] };
  for (let i = 0; i <= 20; i++) {
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/computer/connect');
    await once(socket, 'open');
    const registered = once(socket, 'message');
    socket.send(JSON.stringify({ id: 'register', method: 'register', params: { protocolVersion: PROTOCOL_VERSION, manifest } }));
    assert.equal(JSON.parse((await registered)[0].toString()).result.computerId, manifest.id);
    const closed = once(socket, 'close');
    const reply = i === 20 ? once(socket, 'message') : undefined;
    socket.send(JSON.stringify({ id: 'ping', method: 'ping' }));
    if (reply) assert.deepEqual(JSON.parse((await reply)[0].toString()), { id: 'ping', result: {} });
    socket.close();
    await closed;
  }
});
