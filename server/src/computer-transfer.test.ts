import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ComputerPeer, type ComputerBinding, type WireMessage } from './computer/protocol.ts';
import { transferFile, TransferReceiver, type TransferSpec } from './computer/transfer.ts';

const receipt = (data: Buffer) => ({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
const upload: TransferSpec = { direction: 'to_mac', macPath: 'mac.bin', vpsPath: 'vps.bin' };
const download: TransferSpec = { ...upload, direction: 'to_vps' };

async function setup(t: TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-web-transfer-')));
  const vps = path.join(dir, 'vps'), mac = path.join(dir, 'mac');
  await fs.mkdir(vps);
  await fs.mkdir(mac);
  const binding: ComputerBinding = {
    workspace: 'vps', access: 'write', id: randomUUID(), sessionId: randomUUID(),
    computerId: 'mac', rootId: 'project', cwd: mac, mcpIds: [],
  };
  const hooks = {
    granted: true,
    check() {},
    async before(_params: any) {},
    async after(_params: any, _result: any) {},
  };
  const receiver = new TransferReceiver(async b => {
    if (!hooks.granted || b.computerId !== 'mac' || b.rootId !== 'project' || b.cwd !== mac) throw new Error('Папка отключена');
    return mac;
  });
  const frames: number[] = [];
  function send(to: ComputerPeer, message: WireMessage) {
    const json = JSON.stringify(message);
    frames.push(Buffer.byteLength(json));
    void to.receive(JSON.parse(json));
  }
  const peer: ComputerPeer = new ComputerPeer(msg => send(client, msg), async () => assert.fail());
  const client: ComputerPeer = new ComputerPeer(msg => send(peer, msg), async (method, params) => {
    assert.equal(method, 'transfer');
    await hooks.before(params);
    const reply = await receiver.handle(params);
    await hooks.after(params, reply);
    return reply;
  });
  t.after(async () => {
    peer.close();
    client.close();
    await receiver.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const copy = (spec: TransferSpec) => transferFile(spec, vps, binding, peer, () => hooks.check());
  return { dir, vps, mac, binding, copy, receiver, hooks, frames, peer };
}

test('binary files round-trip in bounded frames with only a checksum receipt, including empty files', async t => {
  const { vps, mac, binding, copy, frames, receiver } = await setup(t);
  const data = randomBytes(2 * 1024 * 1024 + 17);
  await fs.writeFile(path.join(vps, 'vps.bin'), data);
  await fs.mkdir(path.join(mac, 'папка'));
  const macPath = path.join(mac, 'папка', 'binary.bin');
  assert.deepEqual(await copy({ ...upload, macPath }), receipt(data));
  assert.deepEqual(await fs.readFile(macPath), data);
  assert.equal((await fs.stat(macPath)).mode & 0o777, 0o600);
  binding.access = 'read';
  const vpsPath = path.join(vps, 'copy.bin');
  assert.deepEqual(await copy({ ...download, macPath: 'папка/binary.bin', vpsPath }), receipt(data));
  assert.deepEqual(await fs.readFile(vpsPath), data);
  assert.ok(frames.every(n => n <= 1024 * 1024));
  assert.equal(receiver.busy(), false);
  binding.access = 'commands';
  await fs.writeFile(path.join(vps, 'empty'), '');
  assert.deepEqual(await copy({ ...upload, vpsPath: 'empty' }), receipt(Buffer.alloc(0)));
  assert.deepEqual(await copy({ ...download, vpsPath: 'empty-copy' }), receipt(Buffer.alloc(0)));
  assert.equal((await fs.stat(path.join(vps, 'empty-copy'))).size, 0);
});

test('neither side follows symlinks, escapes its root, accepts injected roots or replaces existing files', async t => {
  const { dir, vps, mac, copy, receiver } = await setup(t);
  const outside = path.join(dir, 'outside');
  await fs.writeFile(outside, 'secret');
  for (const root of [vps, mac]) {
    await fs.writeFile(path.join(root, 'in'), 'original');
    await fs.symlink(outside, path.join(root, 'link'));
    await fs.symlink(dir, path.join(root, 'escape'));
  }
  for (const spec of [upload, download]) {
    const source = spec.direction === 'to_mac' ? 'vpsPath' : 'macPath';
    const destination = spec.direction === 'to_mac' ? 'macPath' : 'vpsPath';
    for (const bad of ['../outside', outside, 'link', 'escape/outside', '.', '', 'bad\0path']) {
      await assert.rejects(copy({ ...spec, [source]: bad }));
    }
    for (const bad of ['../new', 'escape/new', 'link', 'in', path.join(dir, 'new')]) {
      await assert.rejects(copy({ ...spec, [source]: 'in', [destination]: bad }));
    }
  }
  await assert.rejects(copy({ ...upload, vpsPath: 'in', vpsRoot: dir } as TransferSpec));
  assert.equal(await fs.readFile(outside, 'utf8'), 'secret');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['mac', 'outside', 'vps']);
  for (const root of [vps, mac]) {
    assert.deepEqual((await fs.readdir(root)).sort(), ['escape', 'in', 'link']);
    assert.equal(await fs.readFile(path.join(root, 'in'), 'utf8'), 'original');
  }
  assert.equal(receiver.busy(), false);
});

test('receiver enforces grants, identity, byte limits, chunk order, encoding, length and digest', async t => {
  const { mac, binding, receiver } = await setup(t);
  const start = { action: 'start', id: randomUUID(), binding, direction: 'to_mac', path: 'file', bytes: 1 };
  await assert.rejects(receiver.handle({ ...start, root: '/' }));
  for (const grant of [{ workspace: undefined }, { access: undefined }, { access: 'read' }, { access: 'other' }]) {
    await assert.rejects(receiver.handle({ ...start, binding: { ...binding, ...grant } }));
  }
  for (const bytes of [512 * 1024 * 1024 + 1, -1, 0.5, '1', null]) {
    await assert.rejects(receiver.handle({ ...start, bytes }));
  }
  const chunk = { action: 'chunk', id: start.id, binding, offset: 0, data: 'YQ==' };
  const finish = { action: 'finish', id: start.id, binding, sha256: '0'.repeat(64) };
  await receiver.handle(start);
  assert.equal(receiver.busy(), true);
  await assert.rejects(receiver.handle({ ...chunk, binding: { ...binding, sessionId: randomUUID() } }));
  await assert.rejects(receiver.handle({ ...chunk, binding: { ...binding, access: 'read' } }));
  await assert.rejects(receiver.handle({ ...chunk, offset: 1 }));
  for (const data of ['!@#$', 'YQ', 'YWI=', 1]) {
    await receiver.handle(start);
    await assert.rejects(receiver.handle({ ...chunk, data }));
  }
  await receiver.handle(start);
  await assert.rejects(receiver.handle(finish), /не полностью/);
  await receiver.handle(start);
  await receiver.handle(chunk);
  await assert.rejects(receiver.handle(finish), /сумма/);
  assert.deepEqual(await fs.readdir(mac), []);
  assert.equal(receiver.busy(), false);
});

test('a changed payload is rejected in both directions and never published', async t => {
  for (const spec of [upload, download]) {
    const { vps, mac, hooks, receiver, copy } = await setup(t);
    const sending = spec.direction === 'to_mac';
    await fs.writeFile(sending ? path.join(vps, 'vps.bin') : path.join(mac, 'mac.bin'), 'a');
    hooks.before = async p => { if (p.action === 'chunk' && sending) p.data = 'Yg=='; };
    hooks.after = async (p, reply) => { if (p.action === 'chunk' && !sending) reply.data = 'Yg=='; };
    await assert.rejects(copy(spec), /сумма/);
    assert.deepEqual(await fs.readdir(sending ? mac : vps), []);
    assert.equal(receiver.busy(), false);
  }
});

test('an edit to the staged file or the source cannot be published with a stale checksum', async t => {
  for (const editSource of [true, false]) {
    const { vps, mac, hooks, copy, receiver } = await setup(t);
    const source = path.join(vps, 'vps.bin');
    await fs.writeFile(source, 'original');
    hooks.after = async p => {
      if (p.action !== 'chunk') return;
      if (editSource) await fs.appendFile(source, 'changed');
      else await fs.writeFile(path.join(mac, (await fs.readdir(mac))[0]), 'modified');
    };
    await assert.rejects(copy(upload), /изменился|сумма/);
    assert.deepEqual(await fs.readdir(mac), []);
    assert.equal(receiver.busy(), false);
  }
});

test('disconnect with an outstanding download removes the VPS staging file', async t => {
  const { vps, mac, hooks, receiver, peer, copy } = await setup(t);
  await fs.writeFile(path.join(mac, 'mac.bin'), 'source');
  hooks.after = async p => {
    if (p.action === 'chunk') {
      peer.close();
      await receiver.close();
    }
  };
  await assert.rejects(copy(download), /прервано/);
  assert.equal(receiver.busy(), false);
  assert.deepEqual(await fs.readdir(vps), []);
});

test('final publish is exclusive even when another process takes the name during transfer', async t => {
  for (const spec of [upload, download]) {
    const { vps, mac, hooks, copy } = await setup(t);
    const sending = spec.direction === 'to_mac';
    const destination = sending ? path.join(mac, 'mac.bin') : path.join(vps, 'vps.bin');
    await fs.writeFile(sending ? path.join(vps, 'vps.bin') : path.join(mac, 'mac.bin'), 'input');
    hooks.before = async p => { if (p.action === 'finish') await fs.writeFile(destination, 'other'); };
    await assert.rejects(copy(spec), /EEXIST/);
    assert.equal(await fs.readFile(destination, 'utf8'), 'other');
    assert.deepEqual(await fs.readdir(path.dirname(destination)), [path.basename(destination)]);
  }
});

test('revocation, cancellation between requests and cancellation after the final response clean up both ends', async t => {
  for (const action of ['revoke', 'cancel', 'finish']) {
    const { vps, mac, hooks, receiver, copy } = await setup(t);
    const sending = action !== 'finish';
    await fs.writeFile(sending ? path.join(vps, 'vps.bin') : path.join(mac, 'mac.bin'), 'input');
    hooks.after = async p => {
      if (p.action === 'chunk' && action === 'revoke') hooks.granted = false;
      if (p.action === (sending ? 'chunk' : 'finish') && action !== 'revoke') hooks.check = () => { throw new Error('Отмена'); };
    };
    await assert.rejects(copy(sending ? upload : download), /отключена|Отмена/);
    assert.deepEqual(await fs.readdir(sending ? mac : vps), []);
    assert.equal(receiver.busy(), false);
  }
});

test('disconnect and idle timeout dispose unfinished transfers', async t => {
  const { mac, binding, receiver } = await setup(t);
  const start = { action: 'start', id: randomUUID(), binding, direction: 'to_mac', path: 'file', bytes: 2 };
  await receiver.handle(start);
  await receiver.handle({ id: start.id, binding, action: 'chunk', offset: 0, data: 'YWI=' });
  await receiver.close();
  assert.equal(receiver.busy(), false);
  assert.deepEqual(await fs.readdir(mac), []);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await receiver.handle(start);
  t.mock.timers.tick(61_000);
  for (let i = 0; i < 1000 && receiver.busy(); i++) await setImmediate();
  assert.equal(receiver.busy(), false);
  assert.deepEqual(await fs.readdir(mac), []);
});
