import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ComputerBindingView, ComputerInfo, ComputerTarget } from './computer/protocol.ts';
import {
  canTransfer, computerSelection, needsMacGrant, usesComputerFiles, withMacAccess, withoutComputer,
} from '../../web/src/lib/computers.ts';

const mac: ComputerInfo = {
  id: 'mini', name: 'Mac mini', platform: 'macos', commands: true, hybridWorkspace: true,
  online: true, disabled: false, lastSeenAt: 0, roots: [{ id: 'root', name: 'Projects', path: '/Projects' }], mcps: [],
};
const empty: ComputerTarget = { computerId: mac.id, rootId: '', cwd: '', mcpIds: [] };
const read = withMacAccess(empty, mac, 'read');

test('VPS chat retains each Mac grant without moving the default file browser to the Mac', () => {
  const second = { ...empty, computerId: 'laptop', mcpIds: ['calendar'] };
  const binding: ComputerBindingView = {
    id: 'chat', workspace: 'vps', ...read, name: mac.name, revision: 3,
    targets: [
      { ...read, name: mac.name, online: true, commands: false },
      { ...second, name: 'Laptop', online: true, commands: false },
    ],
  };
  const selection = computerSelection(binding);
  assert.equal(usesComputerFiles(selection), false);
  assert.deepEqual(selection.targets, [read, second]);
  assert.equal(needsMacGrant(selection), false);
  assert.equal(withoutComputer(selection, second.computerId)?.targets[0].access, 'read');
  assert.equal(withoutComputer(selection, mac.id)?.primaryComputerId, second.computerId);
  assert.equal(usesComputerFiles(computerSelection({ ...read, id: 'mac-chat' })), true);
});

test('only an explicit grant enables a shared folder and every grant can be revoked while offline', () => {
  assert.deepEqual(read, { ...empty, rootId: 'root', cwd: '/Projects', access: 'read' });
  const write = withMacAccess({ ...read, cwd: '/Projects/web', mcpIds: ['mcp'] }, mac, 'write');
  assert.equal(write.cwd, '/Projects/web');
  const offline = { ...mac, online: false };
  assert.deepEqual(withMacAccess(write, offline, undefined), { ...empty, mcpIds: ['mcp'] });
  const existing = computerSelection({ id: 'chat', workspace: 'vps', ...write });
  const revoked = { ...existing, targets: [withMacAccess(read, offline, undefined)] };
  assert.deepEqual(revoked.targets, [empty]);
  assert.equal(needsMacGrant(revoked, existing), false);
  assert.equal(needsMacGrant(revoked), true);
});

test('old, unavailable or different Macs cannot grant file access or receive transfers', () => {
  for (const unavailable of [
    { ...mac, hybridWorkspace: undefined }, { ...mac, roots: [] }, { ...mac, online: false },
    { ...mac, disabled: true }, { ...mac, id: 'other' },
  ]) {
    assert.deepEqual(withMacAccess(empty, unavailable, 'read'), empty);
    assert.equal(canTransfer(read, unavailable), false);
  }
  assert.deepEqual(withMacAccess(read, { ...mac, commands: false }, 'commands'), read);
  assert.equal(canTransfer(read, { ...mac, roots: [{ id: 'other', name: 'Other', path: '/Other' }] }), false);
});

test('transfers to a Mac require write access, while copying to the VPS only needs read access', () => {
  assert.equal(canTransfer(empty, mac), false);
  assert.equal(canTransfer(read, mac, 'to_vps'), true);
  assert.equal(canTransfer(read, mac, 'to_mac'), false);
  for (const mode of ['write', 'commands'] as const) {
    const target = withMacAccess(read, mac, mode);
    assert.equal(canTransfer(target, mac, 'to_vps'), true);
    assert.equal(canTransfer(target, mac, 'to_mac'), true);
  }
});
