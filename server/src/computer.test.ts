import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LocalComputer } from './computer/local.ts';
import { LocalMcps, type LocalMcpConfig } from './computer/mcp.ts';
import { ComputerPeer, PROTOCOL_VERSION, textResult, mcpToolName, type ComputerBinding, type ComputerManifest, type Operation, type ToolResult } from './computer/protocol.ts';
import { withComputerConfig, claudeComputerOptions } from './computer/config.ts';
import type { PermissionMode } from './state.ts';

const base = await fs.mkdtemp('/tmp/aiwc-');
process.env.CLAUDE_WEB_DATA_DIR = base;
process.env.CLAUDE_WEB_CONFIG_DIR = path.join(base, 'config');
const { ComputerManager } = await import('./computer/manager.ts');
const { registerComputerControl, registerComputerRoutes } = await import('./computer/routes.ts');
after(() => fs.rm(base, { recursive: true, force: true }));
const value = (result: ToolResult) => JSON.parse(String(result.content[0].text));
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
async function until(condition: () => boolean) { for (let i = 0; i < 400; i++) { if (condition()) return; await tick(); } throw new Error('Timed out'); }
async function rig() {
  const root = await fs.mkdtemp(path.join(base, 'project-'));
  const manifest: ComputerManifest = { id: randomUUID(), name: 'Test Mac', platform: 'macos', roots: [{ id: 'project', path: root, name: 'Project' }], commands: true, mcps: [] };
  const binding: ComputerBinding = { id: randomUUID(), computerId: manifest.id, rootId: 'project', cwd: root, mcpIds: [] };
  const local = new LocalComputer(() => manifest, path.join(root, '.journal'), async () => textResult('mcp'), () => ({ ...process.env, SHELL: '/bin/sh' }));
  await local.load();
  const op = (tool: string, args: Record<string, unknown>, id = randomUUID(), bound = binding) => local.execute({ operationId: id, binding: bound, tool, arguments: args });
  return { local, root, binding, manifest, op };
}

test('file tools reject traversal, outside symlinks, stale edits and changed operation IDs; preserve mode', async () => {
  const r = await rig();
  try {
    assert.equal((await r.op('write_file', { path: 'a.ts', content: 'hello', expectedHash: null })).isError, undefined);
    await fs.chmod(path.join(r.root, 'a.ts'), 0o755);
    const read = value(await r.op('read_file', { path: 'a.ts' }));
    const id = randomUUID();
    const args = { path: 'a.ts', oldText: 'hello', newText: 'updated', expectedHash: read.hash };
    const [first, duplicate] = await Promise.all([r.op('edit_file', args, id), r.op('edit_file', args, id)]);
    assert.deepEqual(first, duplicate);
    assert.equal(await fs.readFile(path.join(r.root, 'a.ts'), 'utf8'), 'updated');
    assert.equal((await fs.stat(path.join(r.root, 'a.ts'))).mode & 0o777, 0o755);
    await assert.rejects(r.op('edit_file', { ...args, newText: 'other' }, id), /другими параметрами/);
    assert.equal((await r.op('edit_file', args)).isError, true);
    assert.equal((await r.op('read_file', { path: '../outside' })).isError, true);
    await fs.writeFile(path.join(base, 'outside'), 'private');
    await fs.symlink(path.join(base, 'outside'), path.join(r.root, 'link'));
    assert.equal((await r.op('read_file', { path: 'link' })).isError, true);
    assert.equal((await r.op('write_file', { path: 'link', content: 'oops', expectedHash: null })).isError, true);
    assert.equal(await fs.readFile(path.join(base, 'outside'), 'utf8'), 'private');
    assert.equal((await r.op('create_directory', { path: 'src' })).isError, undefined);
    assert.equal((await r.op('write_file', { path: 'src/new.ts', content: 'code', expectedHash: null })).isError, undefined);
    r.manifest.roots = [];
    await assert.rejects(r.op('edit_file', args, id), /отключён/);
  } finally { await r.local.close(); }
});

test('commands survive transport loss without replay, support input/output and remain isolated per binding', async () => {
  const r = await rig();
  try {
    const id = randomUUID();
    const args = { command: 'printf marker >> count; read answer; printf "answer=%s" "$answer"' };
    const first = value(await r.op('run_command', args, id));
    assert.equal(first.status, 'running');
    assert.equal(r.local.busy(), true, 'updating must wait for an active local command');
    const duplicate = value(await r.op('run_command', args, id));
    assert.equal(first.commandId, duplicate.commandId);
    assert.equal(await fs.readFile(path.join(r.root, 'count'), 'utf8'), 'marker');
    assert.equal((await r.op('read_command_output', { commandId: first.commandId }, randomUUID(), { ...r.binding, id: randomUUID() })).isError, true);
    await r.op('write_command_input', { commandId: first.commandId, text: 'ok\n' });
    let output = value(await r.op('read_command_output', { commandId: first.commandId }));
    for (let i = 0; i < 100 && output.status === 'running'; i++) { await tick(); output = value(await r.op('read_command_output', { commandId: first.commandId })); }
    assert.match(output.output, /answer=ok/);
    assert.equal(output.exitCode, 0);
    await until(() => !r.local.busy());
    assert.equal(value(await r.op('list_commands', {})).length, 1);
    const running = value(await r.op('run_command', { command: 'sleep 30' }));
    r.local.revokeCommands();
    await until(() => !(r.local as any).commands.get(running.commandId).proc);
    r.manifest.commands = false;
    await assert.rejects(r.op('run_command', args, id), /отключён/);
  } finally { await r.local.close(); }
});

test('persisted operations never execute again after restart, including uncertain running entries', async () => {
  const r = await rig();
  const id = randomUUID(), args = { path: 'file', content: 'once', expectedHash: null };
  await r.op('write_file', args, id);
  await r.local.close();
  const reopened = new LocalComputer(() => r.manifest, path.join(r.root, '.journal'), async () => textResult('unused'));
  await reopened.load();
  try {
    assert.equal((await reopened.execute({ operationId: id, binding: r.binding, tool: 'write_file', arguments: args })).isError, undefined);
    const journal = JSON.parse(await fs.readFile(path.join(r.root, '.journal/operations.json'), 'utf8'));
    journal[r.binding.id + ':' + id].status = 'running';
    await fs.writeFile(path.join(r.root, '.journal/operations.json'), JSON.stringify(journal));
    const uncertain = new LocalComputer(() => r.manifest, path.join(r.root, '.journal'), async () => textResult('unused'));
    await uncertain.load();
    await assert.rejects(uncertain.execute({ operationId: id, binding: r.binding, tool: 'write_file', arguments: args }), /неизвестен/);
    await uncertain.close();
  } finally { await reopened.close(); }
});

test('stop kills a child that ignores TERM after its shell has exited', async () => {
  const r = await rig();
  let pid: number | undefined;
  try {
    const started = value(await r.op('run_command', { command: `/bin/sh -c 'trap "" TERM; echo $$ > child.pid; while :; do sleep 1; done' & wait` }));
    pid = Number(await fs.readFile(path.join(r.root, 'child.pid'), 'utf8'));
    await r.op('stop_command', { commandId: started.commandId });
    await until(() => { try { process.kill(pid!, 0); return false; } catch { return true; } });
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await r.local.close();
  }
});

test('bridge modes, pending approvals, fork bindings, disconnect and local revocation', async () => {
  const r = await rig();
  let mode: PermissionMode = 'default';
  const data = { computers: {}, computerBindings: {} };
  const manager = new ComputerManager(data, () => {}, () => mode, () => {}, () => {});
  let remote: ComputerPeer;
  const server = new ComputerPeer((message) => void remote.receive(message), async () => ({}));
  remote = new ComputerPeer((message) => void server.receive(message), async (method, params) => method === 'validate' ? (await r.local.project(params.binding), {}) : r.local.execute(params));
  manager.register({ protocolVersion: PROTOCOL_VERSION, manifest: r.manifest }, server);
  const created = await manager.create({ computerId: r.manifest.id, rootId: 'project', cwd: r.root, mcpIds: [] });
  const sessionId = randomUUID(); manager.attach(created.binding.id, sessionId);
  const call = (name: string, args: Record<string, unknown>) => manager.call(created.binding.id, name, args, randomUUID());
  try {
    const requested = call('run_command', { command: 'printf yes' });
    assert.equal(manager.pending(sessionId).length, 1);
    manager.respond(sessionId, manager.pending(sessionId)[0].id, { decision: 'deny' });
    await assert.rejects(requested, /запретил/);
    const allowed = call('write_file', { path: 'safe', content: 'safe', expectedHash: null });
    manager.respond(sessionId, manager.pending(sessionId)[0].id, { decision: 'allow' });
    assert.equal((await allowed).isError, undefined);
    mode = 'plan';
    await assert.rejects(call('run_command', { command: 'true' }), /режиме плана/);
    assert.equal(value(await call('read_file', { path: 'safe' })).content, 'safe');
    mode = 'acceptEdits';
    assert.equal((await call('write_file', { path: 'other', content: 'auto', expectedHash: null })).isError, undefined);
    const interrupted = call('run_command', { command: 'touch forbidden' });
    manager.cancel(sessionId);
    await assert.rejects(interrupted, /отменено/);
    manager.begin(sessionId); mode = 'dontAsk';
    await assert.rejects(call('run_command', { command: 'true' }), /запрещено/);
    const clone = await manager.clone(created.binding.id); manager.attach(clone.binding.id, randomUUID());
    assert.equal(manager.forSession(sessionId)?.id, created.binding.id);
    assert.notEqual(clone.binding.id, created.binding.id);
    assert.throws(() => manager.attach(created.binding.id, randomUUID()), /другому/);
    manager.setEnabled(r.manifest.id, false);
    assert.ok(manager.tools(created.binding.id).some((tool) => tool.name === 'list_computers'));
    await assert.rejects(call('run_command', { command: 'true' }), /отключён/);
  } finally { manager.stop(); remote.close(); await r.local.close(); }
});

test('real stdio MCP preserves images, elicitation and per-chat selection', async () => {
  const r = await rig();
  const config: LocalMcpConfig = { id: 'fixture', name: 'Fixture', source: 'test', enabled: true, command: process.execPath, args: [path.join(import.meta.dirname, 'computer/fixtures/mcp.ts')] };
  let asked = '';
  const mcps = new LocalMcps(() => [config], () => process.env, async (id) => { asked = id; return { action: 'accept', content: { value: 'two' } }; });
  try {
    const checked = await mcps.check(config, r.binding);
    assert.equal(checked.error, undefined);
    assert.equal(checked.tools.length, 2);
    const result = await mcps.call(config.id, 'echo', { text: 'from Mac' }, r.binding);
    assert.equal(result.content[1].type, 'image');
    assert.equal(result.content[0].text, 'from Mac');
    const vps: ComputerBinding = { ...r.binding, id: randomUUID(), rootId: '', cwd: '', workspace: 'vps' };
    assert.equal((await mcps.call(config.id, 'echo', { text: 'MCP from VPS chat' }, vps)).content[0].text, 'MCP from VPS chat');
    assert.equal(value(await mcps.call(config.id, 'question', {}, r.binding)).content.value, 'two');
    assert.equal(asked, r.binding.id);
    r.manifest.mcps = [checked];
    const op: Operation = { operationId: randomUUID(), binding: r.binding, tool: mcpToolName(config.id, 'echo'), arguments: {} };
    await assert.rejects(r.local.execute(op), /отключён/);
  } finally { await mcps.close(); await r.local.close(); }
});

test('MCP adapter → private HTTP socket → stdio transport → local files (no model process)', async () => {
  const r = await rig();
  const manager = new ComputerManager({ computers: {}, computerBindings: {} }, () => {}, () => 'bypassPermissions', () => {}, () => {});
  const control = Fastify(); await control.register(websocket);
  registerComputerControl(control, manager); registerComputerRoutes(control, manager);
  await control.listen({ path: path.join(base, 'control.sock') });
  const cli = path.join(import.meta.dirname, 'cli.ts');
  const child = spawn(process.execPath, [cli, 'computer', 'connect', '--stdio'], { env: process.env, stdio: 'pipe' });
  let stderr = ''; child.stderr.on('data', (data) => { stderr += data; });
  const peer = new ComputerPeer((message) => child.stdin.write(JSON.stringify(message) + '\n'), async (method, params) => method === 'validate' ? (await r.local.project(params.binding), {}) : r.local.execute(params));
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => void peer.receive(JSON.parse(line)));
  let client: Client | undefined;
  try {
    await peer.request('register', { protocolVersion: PROTOCOL_VERSION, manifest: r.manifest }, 10000).catch((error) => { throw new Error(error.message + stderr); });
    const created = await manager.create({ computerId: r.manifest.id, rootId: 'project', cwd: r.root, mcpIds: [] });
    manager.attach(created.binding.id, randomUUID());
    client = new Client({ name: 'connect-integration', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'computer', 'mcp', created.binding.id], env: { ...process.env as Record<string, string> } }));
    const tools = await client.listTools(); assert.ok(tools.tools.some((tool) => tool.name === 'run_command'));
    const written = await client.callTool({ name: 'write_file', arguments: { path: 'via-bridge', content: 'real stdio bridge', expectedHash: null } });
    assert.equal(written.isError, undefined);
    assert.equal(await fs.readFile(path.join(r.root, 'via-bridge'), 'utf8'), 'real stdio bridge');
    const read = await control.inject({ url: `/api/sessions/${created.binding.sessionId}/computer/file?path=via-bridge` });
    assert.equal(read.json().content, 'real stdio bridge');
  } finally { await client?.close(); peer.close(); child.kill(); lines.close(); manager.stop(); await control.close(); await r.local.close(); }
});

test('both engines use one generic bridge and keep server/project locations distinct', () => {
  const id = randomUUID();
  const config = withComputerConfig(id, { developer_instructions: 'existing', other: true })!;
  assert.ok(config['mcp_servers.computer'].args.includes(id));
  assert.deepEqual(claudeComputerOptions(id).mcpServers?.computer, config['mcp_servers.computer']);
  assert.match(config.developer_instructions, /existing/);
  assert.match(config.developer_instructions, /VPS/);
  assert.equal(config.other, true);
  assert.ok(('mcp__computer__' + mcpToolName('server', 'long_tool_name_'.repeat(10))).length <= 64);
});
