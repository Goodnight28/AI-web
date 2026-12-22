import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LocalComputer } from './computer/local.ts';
import { ComputerPeer, PROTOCOL_VERSION, bindingTargets, textResult, type ComputerManifest, type ComputerTarget, type ComputerBinding, type ToolResult } from './computer/protocol.ts';
import type { PermissionMode } from './state.ts';

const directory = await fs.mkdtemp('/tmp/aiwc-multi-');
process.env.CLAUDE_WEB_DATA_DIR = directory;
process.env.CLAUDE_WEB_CONFIG_DIR = path.join(directory, 'config');
const { ComputerManager } = await import('./computer/manager.ts');
const { registerComputerRoutes } = await import('./computer/routes.ts');
after(() => fs.rm(directory, { recursive: true, force: true }));
const value = (result: ToolResult) => JSON.parse(String(result.content[0]?.text));
async function rig() {
  let mode: PermissionMode = 'bypassPermissions';
  const data = { computers: {}, computerBindings: {} };
  const vpsRoot = await fs.mkdtemp(path.join(directory, 'vps-'));
  const manager = new ComputerManager(data, () => {}, () => mode, () => {}, () => {}, () => vpsRoot);
  const machines = await Promise.all(['MacBook', 'Mac mini', 'iMac'].map(async (name) => {
    const root = await fs.mkdtemp(path.join(directory, 'project-'));
    const manifest: ComputerManifest = { id: randomUUID(), name, platform: 'macos', roots: [{ id: 'project', name: 'Project', path: root }], commands: true, mcps: [{ id: 'same-mcp', name: 'Shared name', source: 'test', enabled: true, tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { computerId: { type: 'string' } } }, annotations: { readOnlyHint: true } }, { name: 'change', inputSchema: { type: 'object' } }] }] };
    const local = new LocalComputer(() => manifest, path.join(root, '.journal'), async (_id, tool, args) => textResult({ name, tool, args }), () => ({ ...process.env, SHELL: '/bin/sh' }));
    await local.load();
    return { manifest, local, root, target: { computerId: manifest.id, rootId: 'project', cwd: root, mcpIds: ['same-mcp'] } satisfies ComputerTarget, server: undefined as ComputerPeer | undefined, remote: undefined as ComputerPeer | undefined };
  }));
  function register(machine: typeof machines[number], owner = manager) {
    let remote: ComputerPeer;
    const server = new ComputerPeer((message) => void remote.receive(message), async () => ({}));
    remote = new ComputerPeer((message) => void server.receive(message), async (method, params) => {
      if (method === 'validate') {
        if (machine.manifest.rootlessMcp) await machine.local.validate(params.binding);
        else await machine.local.project(params.binding); // Existing Connect releases require a shared root.
        return {};
      }
      if (method === 'transfer') return machine.local.transfer(params);
      return machine.local.execute(params);
    });
    machine.server = server; machine.remote = remote;
    owner.register({ protocolVersion: PROTOCOL_VERSION, manifest: machine.manifest }, server);
  }
  machines.forEach((machine) => register(machine));
  const [a, b, c] = machines;
  const selection = { targets: [a.target, b.target], primaryComputerId: a.manifest.id, fileComputerId: b.manifest.id };
  const { binding } = await manager.create(selection);
  const sessionId = randomUUID(); manager.attach(binding.id, sessionId);
  const call = (name: string, args: Record<string, unknown> = {}, operationId = randomUUID()) => manager.call(binding.id, name, args, operationId);
  return { manager, data, machines, a, b, c, selection, binding, sessionId, call, register, vpsRoot, mode: (next: PermissionMode) => { mode = next; }, close: async () => { manager.stop(); for (const machine of machines) { machine.remote?.close(); await machine.local.close(); } } };
}

test('a VPS chat can opt into a Mac folder without granting commands or upgrading older bindings', async () => {
  const r = await rig();
  try {
    const computerId = r.a.manifest.id;
    const base = { workspace: 'vps', targets: [{ computerId, cwd: '', rootId: '', mcpIds: ['same-mcp'] }] };
    const grant = { workspace: 'vps', targets: [{ ...r.a.target, access: 'read' }] };
    await assert.rejects(r.manager.create(grant), /обновите AI-web Connect/);
    const { binding } = await r.manager.create(base);
    const id = randomUUID(); r.manager.attach(binding.id, id);
    const call = (name: string, args: Record<string, unknown> = {}) => r.manager.call(binding.id, name, args, randomUUID());
    assert.ok(r.manager.tools(binding.id).some((t) => t.name === 'call_mac_tool'));
    Object.assign(r.a.manifest, { hybridWorkspace: true, rootlessMcp: true, commands: false });
    r.register(r.a);
    await fs.mkdir(path.join(r.a.root, 'other'));
    await fs.symlink('other', path.join(r.a.root, 'alias'));
    await assert.rejects(r.manager.update(id, { targets: [{ ...grant.targets[0], cwd: path.join(r.a.root, 'alias') }] }), /символических ссылок/);
    const cached = { computerId, toolName: 'read_file', arguments: { path: 'input', computerId: r.b.manifest.id } };
    await assert.rejects(call('call_mac_tool', cached), /VPS/);
    await assert.rejects(r.manager.update(id, { ...grant, targets: [{ ...r.a.target, access: 'commands' }] }), /команд отключён/);
    const saved = await r.manager.update(id, grant);
    assert.equal(saved.targets[0].commands, false);
    const list = value(await call('list_computers', { includeSchemas: true }));
    assert.deepEqual(list.defaults, { files: 'vps', commands: 'vps' });
    assert.ok(list.schemas.some((tool: any) => tool.name === 'read_file' && tool.inputSchema));
    assert.ok(!list.schemas.some((tool: any) => ['write_file', 'run_command'].includes(tool.name)));
    await fs.writeFile(path.join(r.a.root, 'input'), 'only the requested Mac');
    assert.equal(value(await call('call_mac_tool', cached)).content, 'only the requested Mac');
    await assert.rejects(call('read_file', { path: 'input' }), /computerId/);
    for (const tool of ['write_file', 'run_command']) {
      await assert.rejects(call('call_mac_tool', { ...cached, toolName: tool }), /отключён/);
      await assert.rejects(r.a.local.execute({ binding: saved, operationId: randomUUID(), tool, arguments: {} }), /не разрешено/);
    }
    const copy = { computerId, direction: 'to_vps', vpsPath: 'copy', macPath: 'input', revision: 1, expectedVpsCwd: r.vpsRoot };
    await assert.rejects(r.manager.transfer(id, { ...copy, direction: 'to_mac' }), /Нет доступа/);
    await assert.rejects(r.manager.transfer(id, { ...copy, revision: 0 }), /Настройки чата/);
    await r.manager.transfer(id, copy);
    assert.equal(await fs.readFile(path.join(r.vpsRoot, 'copy'), 'utf8'), 'only the requested Mac');
    r.manager.disconnected(r.a.server!);
    await assert.rejects(call('call_mac_tool', cached), /отключён/);
    const revoked = await r.manager.update(id, base);
    assert.equal(revoked.access, undefined);
    assert.equal(revoked.cwd, '');
    r.register(r.a);
    await assert.rejects(call('call_mac_tool', cached), /VPS/);
    await assert.rejects(call('transfer_file', copy), /Нет доступа/);
    assert.ok(!r.manager.tools(binding.id).some((t) => t.name === 'transfer_file'));
  } finally { await r.close(); }
});

test('agent transfers ask once per file and pending transfers cannot survive a change of access', async () => {
  const r = await rig();
  try {
    r.a.manifest.hybridWorkspace = true; r.register(r.a);
    const computerId = r.a.manifest.id;
    const { binding } = await r.manager.create({ workspace: 'vps', targets: [{ ...r.a.target, access: 'write' }] });
    const id = randomUUID(); r.manager.attach(binding.id, id);
    await fs.writeFile(path.join(r.vpsRoot, 'source'), 'contents');
    const copy = (macPath: string) => r.manager.call(binding.id, 'transfer_file', { computerId, direction: 'to_mac', vpsPath: 'source', macPath }, randomUUID());
    for (const mode of ['plan', 'dontAsk'] as const) {
      r.mode(mode); await assert.rejects(copy('denied'), /Режим чата/);
    }
    r.mode('acceptEdits');
    const allowed = copy('result');
    const approval = r.manager.pending(id)[0];
    assert.equal(approval.canAlwaysAllow, false);
    assert.match(approval.description!, /VPS .*source → MacBook .*result/);
    r.manager.respond(id, approval.id, { decision: 'allow_always' });
    assert.equal(value(await allowed).bytes, 8);
    const pending = assert.rejects(copy('revoked'), /изменился/);
    assert.equal(r.manager.pending(id).length, 1);
    await r.manager.update(id, { targets: [{ ...r.a.target, access: 'read' }] });
    await pending;
    await assert.rejects(fs.stat(path.join(r.a.root, 'revoked')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(r.a.root, 'result'), 'utf8'), 'contents');
  } finally { await r.close(); }
});

test('one chat routes file and command defaults to different computers and explicit IDs override them', async () => {
  const r = await rig();
  try {
    const computers = value(await r.call('list_computers'));
    assert.deepEqual(computers.defaults, { commands: r.a.manifest.id, files: r.b.manifest.id });
    assert.equal(computers.computers.length, 2);
    await r.call('write_file', { path: 'same.txt', content: 'on mini', expectedHash: null });
    await r.call('write_file', { computerId: r.a.manifest.id, path: 'same.txt', content: 'on laptop', expectedHash: null });
    assert.equal(value(await r.call('read_file', { path: 'same.txt' })).content, 'on mini');
    assert.equal(value(await r.call('read_file', { computerId: r.a.manifest.id, path: 'same.txt' })).content, 'on laptop');
    const started = value(await r.call('run_command', { command: 'printf laptop > command.txt' }));
    for (let i = 0; i < 100; i++) {
      if (value(await r.call('read_command_output', { commandId: started.commandId })).status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(await fs.readFile(path.join(r.a.root, 'command.txt'), 'utf8'), 'laptop');
    await assert.rejects(fs.stat(path.join(r.b.root, 'command.txt')), { code: 'ENOENT' });
    assert.equal((await r.call('read_command_output', { computerId: r.b.manifest.id, commandId: started.commandId })).isError, true);
    const result = await r.call('read_file', { path: 'same.txt' });
    assert.equal(result._meta?.computerId, r.b.manifest.id);
    assert.match(String(result.content.at(-1)?.text), /Mac mini/);
    await assert.rejects(r.call('write_file', { computerId: r.c.manifest.id, path: 'escape', content: 'no', expectedHash: null }), /не подключён/);
  } finally { await r.close(); }
});

test('VPS workspace exposes only selected MCPs on multiple Macs, including one with no shared directory', async () => {
  const r = await rig(); const app = Fastify(); registerComputerRoutes(app, r.manager);
  try {
    r.a.manifest.roots = []; r.register(r.a);
    const selection = { ...r.selection, workspace: 'vps', targets: r.selection.targets.map((target) => ({ ...target, rootId: '', cwd: '' })) };
    await assert.rejects(r.manager.create(selection), /обновите AI-web Connect/);
    r.a.manifest.rootlessMcp = true; r.register(r.a);
    const { binding, cwd } = await r.manager.create(selection);
    const sessionId = randomUUID(); r.manager.attach(binding.id, sessionId);
    const call = (name: string, args: Record<string, unknown> = {}) => r.manager.call(binding.id, name, args, randomUUID());
    assert.equal(cwd, undefined);
    assert.equal(binding.workspace, 'vps');
    await assert.rejects(fs.stat(path.join(directory, 'computer-chats', binding.id)), { code: 'ENOENT' });
    const discovery = value(await call('list_computers'));
    assert.deepEqual(discovery.defaults, { files: 'vps', commands: 'vps' });
    assert.ok(discovery.computers.every((computer: ComputerTarget & { commands: boolean }) => !computer.commands && !computer.cwd && !computer.rootId));
    const catalog = r.manager.tools(binding.id);
    for (const name of ['read_file', 'write_file', 'run_command']) {
      assert.ok(!catalog.some((tool) => tool.name === name));
      await assert.rejects(call(name, { computerId: r.a.target.computerId }), /VPS/);
      await assert.rejects(r.a.local.execute({ binding, operationId: randomUUID(), tool: name, arguments: {} }), /только MCP/);
    }
    const select = (computerId: string, toolName: string) => ({ computerId, mcpId: 'same-mcp', toolName, arguments: {} });
    for (const machine of [r.a, r.b]) {
      assert.equal(value(await call('call_mcp', select(machine.manifest.id, 'echo'))).name, machine.manifest.name);
    }
    const direct = catalog.find((tool) => tool.description?.includes('MacBook · Shared name') && tool.description.endsWith('echo'));
    assert.equal(value(await call(direct!.name)).name, 'MacBook');
    assert.equal((await app.inject({ url: '/api/sessions/' + sessionId + '/computer/file?path=private.txt' })).statusCode, 403);
    r.mode('default');
    const pending = call('call_mcp', select(r.a.manifest.id, 'change'));
    assert.equal(r.manager.pending(sessionId).length, 1);
    r.manager.respond(sessionId, r.manager.pending(sessionId)[0].id, { decision: 'deny' });
    await assert.rejects(pending, /запретил/);
    const limited = await r.manager.update(sessionId, { ...selection, targets: selection.targets.map((target) => ({ ...target, mcpIds: [] })) });
    assert.equal(limited.workspace, 'vps');
    await assert.rejects(call(direct!.name), /недоступен/);
    await assert.rejects(call('call_mcp', select(r.b.manifest.id, 'echo')), /не подключён/);
    const fork = await r.manager.clone(binding.id);
    assert.equal(fork.binding.workspace, 'vps'); assert.equal(fork.cwd, undefined);
    r.manager.release(fork.binding.id);
  } finally { await app.close(); await r.close(); }
});

test('duplicate MCP names stay isolated and the stable MCP dispatcher works after adding a computer', async () => {
  const r = await rig();
  try {
    const echo = r.manager.tools(r.binding.id).filter((tool) => tool.description?.includes('Shared name') && tool.description.endsWith('echo'));
    assert.equal(echo.length, 2); assert.notEqual(echo[0].name, echo[1].name);
    assert.equal(value(await r.call(echo[0].name, { computerId: 'business field' })).name, 'MacBook');
    assert.equal(value(await r.call(echo[1].name, { computerId: 'business field' })).args.computerId, 'business field');
    const originalCatalog = r.manager.tools(r.binding.id).map((tool) => tool.name);
    await r.manager.update(r.sessionId, { ...r.selection, targets: [...r.selection.targets, r.c.target] });
    assert.ok(originalCatalog.includes('list_mcp_tools') && originalCatalog.includes('call_mcp'));
    assert.ok(r.manager.tools(r.binding.id).some((tool) => tool.name === echo[0].name));
    assert.equal(value(await r.call('list_mcp_tools', { computerId: r.c.manifest.id })).mcps[0].id, 'same-mcp');
    assert.equal(value(await r.call('call_mcp', { computerId: r.c.manifest.id, mcpId: 'same-mcp', toolName: 'echo', arguments: { computerId: 'untouched payload' } })).name, 'iMac');
    await assert.rejects(r.call('call_mcp', { computerId: r.c.manifest.id, mcpId: 'not-selected', toolName: 'echo', arguments: {} }), /не подключён/);
  } finally { await r.close(); }
});

test('an already connected engine adapter can discover and use a Mac added later without restarting', async () => {
  const r = await rig(); const control = Fastify(); await control.register(websocket);
  r.a.manifest.commands = false; r.b.manifest.commands = false;
  r.register(r.a); r.register(r.b);
  const { registerComputerControl } = await import('./computer/routes.ts');
  registerComputerControl(control, r.manager);
  await control.listen({ path: path.join(directory, 'control.sock') });
  const client = new Client({ name: 'multi-computer-integration', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(import.meta.dirname, 'cli.ts'), 'computer', 'mcp', r.binding.id], env: { ...process.env as Record<string, string> } }));
    const initial = await client.listTools();
    assert.ok(initial.tools.some((tool) => tool.name === 'call_mcp'));
    assert.ok(initial.tools.some((tool) => tool.name === 'run_command'));
    const denied = await client.callTool({ name: 'run_command', arguments: { computerId: r.a.manifest.id, command: 'true' } });
    assert.equal(denied.isError, true);
    await r.manager.update(r.sessionId, { ...r.selection, targets: [...r.selection.targets, r.c.target] });
    const discovered = await client.callTool({ name: 'list_mcp_tools', arguments: { computerId: r.c.manifest.id } });
    assert.equal(JSON.parse(String((discovered.content as any[])[0].text)).mcps[0].id, 'same-mcp');
    const called = await client.callTool({ name: 'call_mcp', arguments: { computerId: r.c.manifest.id, mcpId: 'same-mcp', toolName: 'echo', arguments: {} } });
    assert.equal(JSON.parse(String((called.content as any[])[0].text)).name, 'iMac');
    const written = await client.callTool({ name: 'write_file', arguments: { computerId: r.c.manifest.id, path: 'through-engine', content: 'third Mac', expectedHash: null } });
    assert.equal(written.isError, undefined);
    assert.equal(await fs.readFile(path.join(r.c.root, 'through-engine'), 'utf8'), 'third Mac');
    await assert.rejects(fs.stat(path.join(r.a.root, 'through-engine')), { code: 'ENOENT' });
    const command = await client.callTool({ name: 'run_command', arguments: { computerId: r.c.manifest.id, command: 'printf command > engine-command' } });
    assert.equal(command.isError, undefined);
    for (let i = 0; i < 100 && !(await fs.stat(path.join(r.c.root, 'engine-command')).catch(() => false)); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await fs.readFile(path.join(r.c.root, 'engine-command'), 'utf8'), 'command');
  } finally { await client.close(); await control.close(); await r.close(); }
});

test('allow-always grants are per computer and all MCP dispatch paths enforce underlying annotations', async () => {
  const r = await rig(); r.mode('default');
  try {
    const first = r.call('write_file', { computerId: r.a.manifest.id, path: 'first', content: 'yes', expectedHash: null });
    assert.match(r.manager.pending(r.sessionId)[0].description ?? '', /MacBook/);
    r.manager.respond(r.sessionId, r.manager.pending(r.sessionId)[0].id, { decision: 'allow_always' }); await first;
    await r.call('write_file', { computerId: r.a.manifest.id, path: 'second', content: 'yes', expectedHash: null });
    const another = r.call('write_file', { computerId: r.b.manifest.id, path: 'other', content: 'no', expectedHash: null });
    assert.equal(r.manager.pending(r.sessionId).length, 1);
    assert.match(r.manager.pending(r.sessionId)[0].description ?? '', /Mac mini/);
    r.manager.respond(r.sessionId, r.manager.pending(r.sessionId)[0].id, { decision: 'deny' }); await assert.rejects(another, /запретил/);
    r.mode('plan');
    assert.equal(value(await r.call('call_mcp', { computerId: r.b.manifest.id, mcpId: 'same-mcp', toolName: 'echo', arguments: {} })).name, 'Mac mini');
    await assert.rejects(r.call('call_mcp', { computerId: r.b.manifest.id, mcpId: 'same-mcp', toolName: 'change', arguments: {} }), /режиме плана/);
  } finally { await r.close(); }
});

test('changing destinations cancels pending operations instead of redirecting them and rejects stale UI writes', async () => {
  const r = await rig(); r.mode('default');
  try {
    const pending = r.call('write_file', { path: 'pending.txt', content: 'must not run', expectedHash: null });
    const rejected = assert.rejects(pending, /Выбор компьютеров изменился/);
    const changed = await r.manager.update(r.sessionId, { ...r.selection, fileComputerId: r.a.manifest.id, revision: 0 });
    await rejected; assert.equal(changed.revision, 1);
    for (const machine of [r.a, r.b]) await assert.rejects(fs.stat(path.join(machine.root, 'pending.txt')), { code: 'ENOENT' });
    await assert.rejects(r.manager.update(r.sessionId, { ...r.selection, revision: 0 }), /уже изменился/);
    r.mode('acceptEdits');
    await r.call('write_file', { path: 'new-default.txt', content: 'laptop', expectedHash: null });
    assert.equal(await fs.readFile(path.join(r.a.root, 'new-default.txt'), 'utf8'), 'laptop');
  } finally { await r.close(); }
});

test('an offline primary does not disable other computers or redirect commands', async () => {
  const r = await rig(); r.mode('default');
  try {
    const pending = r.call('write_file', { computerId: r.b.manifest.id, path: 'online', content: 'mini', expectedHash: null });
    r.manager.disconnected(r.a.server!);
    assert.equal(r.manager.pending(r.sessionId).length, 1);
    r.manager.respond(r.sessionId, r.manager.pending(r.sessionId)[0].id, { decision: 'allow' }); await pending;
    assert.equal(value(await r.call('list_computers')).computers[0].online, false);
    await assert.rejects(r.call('run_command', { command: 'touch no-fallback' }), /MacBook.*отключён/);
    const changed = await r.manager.update(r.sessionId, { ...r.selection, primaryComputerId: r.b.manifest.id });
    assert.equal(changed.computerId, r.b.manifest.id); assert.equal(changed.targets.length, 2);
    await assert.rejects(fs.stat(path.join(r.b.root, 'no-fallback')), { code: 'ENOENT' });
  } finally { await r.close(); }
});

test('legacy single-computer bindings, persisted multi-computer bindings and forks preserve destinations', async () => {
  const r = await rig();
  try {
    const legacy: ComputerBinding = { id: randomUUID(), sessionId: randomUUID(), ...r.a.target };
    (r.data.computerBindings as Record<string, ComputerBinding>)[legacy.id] = legacy;
    assert.equal(bindingTargets(legacy).length, 1);
    assert.deepEqual(value(await r.manager.call(legacy.id, 'list_computers', {}, randomUUID())).defaults, { commands: r.a.manifest.id, files: r.a.manifest.id });
    const clone = await r.manager.clone(r.binding.id);
    assert.notEqual(clone.binding.id, r.binding.id); assert.equal(clone.binding.sessionId, undefined);
    assert.deepEqual(bindingTargets(clone.binding), r.selection.targets); assert.equal(clone.binding.fileComputerId, r.b.manifest.id);
    const reloaded = new ComputerManager(JSON.parse(JSON.stringify(r.data)), () => {}, () => 'bypassPermissions', () => {}, () => {});
    try {
      r.machines.forEach((machine) => r.register(machine, reloaded));
      const result = value(await reloaded.call(r.binding.id, 'list_computers', {}, randomUUID()));
      assert.equal(result.defaults.files, r.b.manifest.id); assert.equal(result.computers.length, 2);
    } finally { reloaded.stop(); }
  } finally { await r.close(); }
});

test('HTTP settings and previews select a specific computer and reject computers outside the chat', async () => {
  const r = await rig(); const app = Fastify(); registerComputerRoutes(app, r.manager);
  try {
    await r.call('write_file', { computerId: r.a.manifest.id, path: 'readme.txt', content: 'from laptop', expectedHash: null });
    await r.call('write_file', { computerId: r.b.manifest.id, path: 'readme.txt', content: 'from mini', expectedHash: null });
    const route = '/api/sessions/' + r.sessionId + '/computer';
    assert.equal((await app.inject({ url: route })).json().binding.targets.length, 2);
    const read = await app.inject({ url: route + '/file?path=readme.txt&computerId=' + r.a.manifest.id });
    assert.equal(read.statusCode, 200); assert.equal(read.json().content, 'from laptop'); assert.equal(read.json().computerId, r.a.manifest.id);
    assert.equal((await app.inject({ url: route + '/file?path=readme.txt&computerId=' + r.c.manifest.id })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: route, payload: { ...r.selection, fileComputerId: r.a.manifest.id } })).statusCode, 200);
    assert.equal((await app.inject({ url: route + '/file?path=readme.txt' })).json().content, 'from laptop');
    assert.equal((await app.inject({ method: 'POST', url: route, payload: { ...r.selection, targets: [r.a.target, r.a.target] } })).statusCode, 400);
  } finally { await app.close(); await r.close(); }
});

test('merged MCP aliases preserve existing chats, cached tool names, selections and local permissions', async () => {
  const { mcpToolName } = await import('./computer/protocol.ts');
  const r = await rig();
  try {
    // This grant predates merging. No binding IDs are rewritten.
    const original = r.a.manifest.mcps[0];
    r.a.manifest.mcps = [{ ...original, id: 'canonical-mcp', aliases: ['same-mcp'] }];
    r.register(r.a);
    const listed = value(await r.call('list_mcp_tools', { computerId:r.a.manifest.id,mcpId:'same-mcp' }));
    assert.equal(listed.mcps.length,1);assert.equal(listed.mcps[0].id,'canonical-mcp');
    const tools = r.manager.tools(r.binding.id); const canonical=mcpToolName(r.a.manifest.id+':canonical-mcp','echo');
    assert.equal(tools.filter((t)=>t.name===canonical).length,1);
    const oldName=mcpToolName(r.a.manifest.id+':same-mcp','echo');
    assert.equal(value(await r.call(oldName,{text:'cached old name'})).name,'MacBook');
    assert.equal(value(await r.call('call_mcp',{computerId:r.a.manifest.id,mcpId:'same-mcp',toolName:'echo',arguments:{}})).name,'MacBook');
    assert.equal(value(await r.call('call_mcp',{computerId:r.a.manifest.id,mcpId:'canonical-mcp',toolName:'echo',arguments:{}})).name,'MacBook');
    r.mode('plan'); await assert.rejects(r.call('call_mcp',{computerId:r.a.manifest.id,mcpId:'same-mcp',toolName:'change',arguments:{}}),/режиме плана/);
    const updated=await r.manager.update(r.sessionId,{...r.selection,revision:0});assert.deepEqual(updated.targets[0].mcpIds,['same-mcp']);
    // A disabled old ID is omitted from aliases; another enabled import cannot revive its grant.
    r.a.manifest.mcps[0].aliases=[];r.register(r.a);
    await assert.rejects(r.call('call_mcp',{computerId:r.a.manifest.id,mcpId:'canonical-mcp',toolName:'echo',arguments:{}}),/не подключён/);
  } finally { await r.close(); }
});
test('MCP registration rejects overlapping or invalid legacy aliases', async () => {
  const r=await rig();
  try {
    r.a.manifest.mcps[0].aliases=['same-mcp']; assert.throws(()=>r.register(r.a),/Повторный идентификатор/);
    r.a.manifest.mcps[0].aliases=['bad:id']; assert.throws(()=>r.register(r.a),/идентификаторы/);
    r.a.manifest.mcps[0].aliases=['other'];r.a.manifest.mcps.push({...r.a.manifest.mcps[0],id:'other',aliases:[]});assert.throws(()=>r.register(r.a),/Повторный идентификатор/);
  } finally { await r.close(); }
});
