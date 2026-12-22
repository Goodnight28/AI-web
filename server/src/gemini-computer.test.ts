import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { hashPassword, generateTotpSecret, totpAt, currentStep } from './crypto.ts';
import { LocalComputer } from './computer/local.ts';
import { ComputerPeer, PROTOCOL_VERSION, textResult, type ComputerManifest } from './computer/protocol.ts';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> {
  for (let i = 0; i < 160; i++) { const value = await read(); if (accept(value)) return value; await pause(50); }
  throw new Error('Timed out: ' + label);
}

test('Gemini API → ACP → computer MCP → selected Mac enforces routing, permissions and resume', { timeout: 90_000 }, async t => {
  const directory = await fs.mkdtemp('/tmp/ggm-');
  const source = path.join(directory, 'server'), data = path.join(directory, 'data');
  for (const name of ['server', 'data', 'config', 'home', 'claude']) await fs.mkdir(path.join(directory, name));
  await fs.cp(import.meta.dirname, path.join(source, 'src'), { recursive: true });
  if (process.platform !== 'linux') await fs.writeFile(path.join(source, 'src/system.ts'), 'export const disks=()=>[];export const historySince=()=>[];export const onSample=()=>()=>{};export const saveHistory=()=>{};export const systemNow=()=>({});export const topProcesses=async()=>[];');
  await fs.copyFile(path.join(import.meta.dirname, '../package.json'), path.join(source, 'package.json'));
  await fs.symlink(path.join(import.meta.dirname, '../node_modules'), path.join(source, 'node_modules'));
  const reservation = net.createServer(); await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as net.AddressInfo).port; await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = 'http://127.0.0.1:' + port, caps = path.join(directory, 'caps.json'), log = path.join(directory, 'acp.jsonl');
  await fs.writeFile(caps, JSON.stringify({ resume: true, systemPrompt: true })); await fs.writeFile(log, '');
  const fake = path.join(directory, 'agy.mjs');
  await fs.writeFile(fake, `#!${process.execPath}\nawait import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'gemini/fixtures/computer-agent.mjs')).href)});\n`, { mode: 0o700 });
  await fs.writeFile(path.join(directory, 'config/config.json'), JSON.stringify({ port, host: '127.0.0.1', publicOrigins: [origin], disableIpAllowlist: true, claudePath: '/nonexistent/claude', codexPath: '/nonexistent/codex', geminiPath: fake }));
  const secret = generateTotpSecret();
  await fs.writeFile(path.join(directory, 'config/auth.json'), JSON.stringify({ username: 'fixture', passwordHash: await hashPassword('fixture-password'), totpSecret: secret }), { mode: 0o600 });
  let server: ChildProcess | undefined, logs = '', cookie = '';
  const machines: { root: string; manifest: ComputerManifest; local: LocalComputer; ws?: WebSocket; peer?: ComputerPeer }[] = [];
  async function stop() {
    const child = server; server = undefined; if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM');
    await Promise.race([exited, pause(3000)]); if (child.exitCode === null) { child.kill('SIGKILL'); await exited; }
  }
  async function start() {
    logs = '';
    const child = server = spawn(process.execPath, ['src/index.ts'], { cwd: source, env: { ...process.env, HOME: path.join(directory, 'home'), CLAUDE_WEB_CONFIG_DIR: path.join(directory, 'config'), CLAUDE_WEB_DATA_DIR: data, CLAUDE_CONFIG_DIR: path.join(directory, 'claude'), XDG_DATA_HOME: path.join(directory, 'xdg'), CODEX_HOME: path.join(directory, 'codex'), FIXTURE_LOG: log, FIXTURE_CAPS: caps }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.on('data', value => { logs += value; }); child.stderr!.on('data', value => { logs += value; });
    await until(async () => { if (child.exitCode !== null) throw new Error(logs.slice(-3000)); return logs; }, value => value.includes('claude-web listening'), 'isolated server start');
  }
  async function api(url: string, body?: unknown, status = 200): Promise<any> {
    const response = await fetch(origin + url, { method: body === undefined ? 'GET' : 'POST', headers: { origin, 'x-cw': '1', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json(); assert.equal(response.status, status, JSON.stringify(value)); return value;
  }
  async function register(machine: typeof machines[number]) {
    machine.peer?.close(); machine.ws?.terminate();
    const ws = machine.ws = new WebSocket('ws://localhost/computer/connect', { createConnection: () => net.createConnection(path.join(data, 'control.sock')) });
    const peer = machine.peer = new ComputerPeer(message => ws.send(JSON.stringify(message)), async (method, params) => {
      if (method === 'validate') { await machine.local.validate(params.binding); return {}; }
      if (method === 'execute') return machine.local.execute(params);
      if (method === 'transfer') return machine.local.transfer(params);
      if (method === 'disconnect') { ws.close(); return {}; }
      throw new Error('Unknown fixture method');
    });
    ws.on('message', value => { void peer.receive(JSON.parse(value.toString())); }); ws.on('error', () => {});
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve); ws.once('error', reject);
      ws.once('unexpected-response', (_request, response) => { let body = ''; response.on('data', value => { body += value; }); response.on('end', () => reject(new Error('Fixture WebSocket: ' + response.statusCode + ' ' + body + '\n' + logs.slice(-1500)))); });
    });
    await peer.request('register', { protocolVersion: PROTOCOL_VERSION, manifest: machine.manifest });
  }
  const target = (machine: typeof machines[number]) => ({ computerId: machine.manifest.id, rootId: 'project', cwd: machine.root, mcpIds: ['shared'] });
  const records = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const savedState = async () => JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
  const finished = (id: string, previous?: string) => until(() => api('/api/sessions/' + id), value => Boolean(value.runner?.lastResult && value.runner.lastResult.turnId !== previous && value.runner.status === 'idle'), 'Gemini turn finish');
  const answer = async (id: string) => {
    const rows = (await fs.readFile(path.join(data, 'gemini-chats', id + '.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const text = rows.filter(row => row.type === 'assistant' && row.message?.content?.[0]?.type === 'text').at(-1).message.content[0].text;
    return JSON.parse(text);
  };
  const value = (result: any) => JSON.parse(result.content[0].text);
  let id: string, lastTurn: string | undefined;
  async function turn(actions: unknown[]) {
    await api('/api/sessions/' + id + '/send', { text: JSON.stringify({ actions }) });
    const done = await finished(id, lastTurn); lastTurn = done.runner.lastResult.turnId;
    assert.equal(done.runner.lastResult.isError, false); return answer(id);
  }
  async function approval(decision: string) {
    const state = await until(() => api('/api/sessions/' + id + '/computer'), value => value.pending.length > 0, 'computer approval');
    assert.match(state.pending[0].description, /Fixture Mac/);
    await api('/api/sessions/' + id + '/permission', { requestId: state.pending[0].id, decision });
  }
  try {
    for (const name of ['A', 'B', 'C']) {
      const root = path.join(directory, 'mac-' + name); await fs.mkdir(root); await fs.writeFile(path.join(root, 'seed.txt'), name);
      const manifest: ComputerManifest = { id: randomUUID(), name: 'Fixture Mac ' + name, platform: 'macos', roots: [{ id: 'project', path: root, name: 'Project' }], commands: true, mcps: [{ id: 'shared', name: 'Shared MCP', source: 'fixture', enabled: true, tools: [{ name: 'echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }] };
      const local = new LocalComputer(() => manifest, path.join(directory, 'journal-' + name), async (_server, _tool, args) => textResult({ mac: name, args })); await local.load(); machines.push({ root, manifest, local });
    }
    await start();
    const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { origin, 'x-cw': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'fixture', password: 'fixture-password', code: totpAt(secret, currentStep()) }) });
    assert.equal(login.status, 200); cookie = login.headers.get('set-cookie')!.split(';')[0];
    for (const machine of machines) await register(machine);
    const [a, b, c] = machines;
    let selection = { targets: [target(a), target(b)], primaryComputerId: a.manifest.id, fileComputerId: b.manifest.id };
    const firstActions = [{ name: 'list_computers' }, { name: 'read_file', arguments: { path: 'seed.txt' } }, { name: 'call_mcp', arguments: { computerId: a.manifest.id, mcpId: 'shared', toolName: 'echo', arguments: { hello: 'Mac' } } }];
    id = (await api('/api/sessions', { engine: 'gemini', computer: selection, permissionMode: 'default', text: JSON.stringify({ actions: firstActions }) })).id;
    const initial = await finished(id); lastTurn = initial.runner.lastResult.turnId;
    assert.equal(initial.runner.lastResult.isError, false);
    const binding = initial.settings.computerBinding; assert.ok(binding);
    assert.equal(initial.session.computer.id, binding);
    assert.equal(initial.runner.cwd, path.join(data, 'computer-chats', binding));
    const replies = await answer(id);
    assert.deepEqual(value(replies[0]).defaults, { commands: a.manifest.id, files: b.manifest.id });
    assert.equal(value(replies[1]).content, 'B'); assert.equal(value(replies[2]).mac, 'A');
    const setup = (await records()).find(row => row.method === 'session/new' && row.params.mcpServers.length);
    assert.equal(setup.params.mcpServers[0].args.at(-1), binding);
    assert.equal(setup.params.systemPrompt.mode, 'append'); assert.match(setup.params.systemPrompt.content[0].text, /list_computers/);
    const defaults = await savedState(); assert.equal(defaults.geminiDefaults.computerBinding, undefined); assert.notEqual(defaults.defaults.cwd, initial.runner.cwd);

    const denied = turn([{ name: 'write_file', arguments: { path: 'denied.txt', content: 'must not write', expectedHash: null } }]);
    await approval('deny'); assert.equal((await denied)[0].isError, true);
    await assert.rejects(fs.stat(path.join(b.root, 'denied.txt')), { code: 'ENOENT' });
    const write = turn([{ name: 'write_file', arguments: { path: 'edited.txt', content: 'before', expectedHash: null } }, { name: 'edit_file', arguments: { path: 'edited.txt', oldText: 'before', newText: 'after', expectedHash: createHash('sha256').update('before').digest('hex') } }]);
    await approval('allow'); await approval('allow'); assert.equal((await write).some((item: any) => item.isError), false);
    assert.equal(await fs.readFile(path.join(b.root, 'edited.txt'), 'utf8'), 'after');
    const command = turn([{ name: 'run_command', arguments: { command: 'printf fixture > command.txt' } }]); await approval('allow');
    assert.notEqual((await command)[0].isError, true);
    await until(() => fs.readFile(path.join(a.root, 'command.txt'), 'utf8').catch(() => ''), text => text === 'fixture', 'command on command default');
    await assert.rejects(fs.stat(path.join(b.root, 'command.txt')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(initial.runner.cwd, 'command.txt')), { code: 'ENOENT' });

    await api('/api/sessions/' + id + '/settings', { permissionMode: 'plan' });
    const planned = await turn([{ name: 'write_file', arguments: { path: 'plan.txt', content: 'no', expectedHash: null } }, { name: 'read_file', arguments: { path: 'seed.txt' } }]);
    assert.equal(planned[0].isError, true); assert.equal(value(planned[1]).content, 'B');
    await api('/api/sessions/' + id + '/settings', { permissionMode: 'acceptEdits' });
    selection = { targets: machines.map(target), primaryComputerId: b.manifest.id, fileComputerId: c.manifest.id };
    await api('/api/sessions/' + id + '/computer', selection);
    const changed = await turn([{ name: 'list_computers' }, { name: 'write_file', arguments: { path: 'new-default.txt', content: 'third Mac', expectedHash: null } }, { name: 'call_mcp', arguments: { computerId: c.manifest.id, mcpId: 'shared', toolName: 'echo', arguments: {} } }]);
    assert.equal(value(changed[0]).defaults.files, c.manifest.id); assert.equal(value(changed[2]).mac, 'C');
    assert.equal(await fs.readFile(path.join(c.root, 'new-default.txt'), 'utf8'), 'third Mac');
    assert.equal((await records()).filter(row => row.method === 'session/new' && row.params.mcpServers.length).length, 1, 'adding a Mac must not recreate the agent');
    c.ws!.terminate(); await until(() => api('/api/computers'), list => list.computers.find((item: any) => item.id === c.manifest.id)?.online === false, 'offline Mac');
    assert.equal((await turn([{ name: 'write_file', arguments: { path: 'offline.txt', content: 'no fallback', expectedHash: null } }]))[0].isError, true);
    for (const machine of machines) await assert.rejects(fs.stat(path.join(machine.root, 'offline.txt')), { code: 'ENOENT' });

    await stop(); await fs.writeFile(caps, JSON.stringify({ resume: true, systemPrompt: false })); await start(); for (const machine of machines) await register(machine);
    lastTurn = undefined;
    assert.equal(value((await turn([{ name: 'read_file', arguments: { path: 'new-default.txt' } }]))[0]).content, 'third Mac');
    const resumed = (await records()).filter(row => row.method === 'session/resume').at(-1);
    assert.equal(resumed.params.mcpServers[0].args.at(-1), binding);
    const prompt = (await records()).filter(row => row.method === 'session/prompt').at(-1);
    assert.match(prompt.params.prompt[0].text, /Never fall back/);
    assert.equal((await api('/api/sessions/' + id)).settings.computerBinding, binding);

    await stop(); await fs.writeFile(caps, JSON.stringify({ resume: false, systemPrompt: false })); await start(); for (const machine of machines) await register(machine); lastTurn = undefined;
    assert.equal(value((await turn([{ name: 'read_file', arguments: { path: 'seed.txt' } }]))[0]).content, 'C');
    assert.equal((await records()).filter(row => row.method === 'session/load').at(-1).params.mcpServers[0].args.at(-1), binding);

    // A folderless Mac can provide MCP while the agent works in an ordinary VPS project.
    const macChatId = id;
    const project = path.join(directory, 'vps-project'), movedProject = path.join(directory, 'vps-moved');
    await fs.mkdir(project); await fs.mkdir(movedProject);
    c.manifest.roots = []; c.manifest.commands = false; c.manifest.rootlessMcp = true;
    await register(c);
    const vpsComputer = { workspace: 'vps', targets: [{ computerId: c.manifest.id, rootId: '', cwd: '', mcpIds: ['shared'] }], primaryComputerId: c.manifest.id, fileComputerId: c.manifest.id };
    const remoteEcho = { name: 'call_mcp', arguments: { computerId: c.manifest.id, mcpId: 'shared', toolName: 'echo', arguments: { source: 'vps' } } };
    const hybrid = { engine: 'gemini', computer: vpsComputer, text: JSON.stringify({ nativeMarker: 'in VPS project', actions: [remoteEcho] }) };
    await api('/api/sessions', hybrid, 400);
    await api('/api/sessions', { ...hybrid, cwd: path.join(project, 'missing') }, 400);
    await fs.writeFile(caps, JSON.stringify({ resume: true, systemPrompt: true }));
    id = (await api('/api/sessions', { ...hybrid, cwd: project })).id;
    const vpsChat = await finished(id);
    assert.equal(vpsChat.runner.lastResult.isError, false);
    assert.equal(vpsChat.session.cwd, project); assert.equal(vpsChat.runner.cwd, project);
    assert.equal(vpsChat.settings.computerWorkspace, 'vps');
    assert.equal(vpsChat.session.computer.workspace, 'vps');
    assert.equal(value((await answer(id))[0]).mac, 'C');
    assert.equal(await fs.readFile(path.join(project, 'native-marker.txt'), 'utf8'), 'in VPS project');
    assert.equal((await api('/api/sessions')).sessions.find((chat: any) => chat.id === id)?.cwd, project);
    const vpsSetup = (await records()).filter(row => row.method === 'session/new').at(-1);
    assert.equal(vpsSetup.params.cwd, project);
    assert.deepEqual(vpsSetup.params.mcpServers.map((server: { name: string }) => server.name).sort(), ['aiweb', 'computer']);
    assert.match(vpsSetup.params.systemPrompt.content[0].text, /native working directory on the VPS/);
    const vpsTools = (await records()).filter(row => row.method === 'fixture/tools').at(-1).names;
    assert.ok(vpsTools.includes('call_mcp')); assert.ok(!vpsTools.includes('run_command') && !vpsTools.includes('read_file'));
    assert.equal((await savedState()).geminiDefaults.computerWorkspace, undefined);
    // A Mac project in the selection must not prevent a VPS chat from moving.
    const batch = await api('/api/sessions/move', { ids: [macChatId, id, id], cwd: movedProject });
    assert.equal(batch.results.length, 2);
    assert.equal(batch.results[0].status, 409);
    assert.deepEqual(batch.results[1], { id, status: 200, changed: true });
    assert.deepEqual(await api('/api/sessions/' + id + '/move', { cwd: movedProject }), { cwd: movedProject });
    await stop(); await fs.writeFile(caps, JSON.stringify({ resume: true, systemPrompt: false }));
    await start(); for (const machine of machines) await register(machine);
    assert.equal((await api('/api/sessions/' + id)).session.cwd, movedProject);
    await api('/api/sessions/' + id + '/send', { text: JSON.stringify({ nativeMarker: 'after move', actions: [remoteEcho] }) });
    assert.equal((await finished(id)).runner.lastResult.isError, false);
    assert.equal(value((await answer(id))[0]).mac, 'C');
    assert.equal(await fs.readFile(path.join(movedProject, 'native-marker.txt'), 'utf8'), 'after move');
    assert.equal(await fs.readFile(path.join(project, 'native-marker.txt'), 'utf8'), 'in VPS project');
    const vpsResume = (await records()).filter(row => row.method === 'session/resume').at(-1);
    assert.equal(vpsResume.params.cwd, movedProject);
    assert.deepEqual(vpsResume.params.mcpServers, vpsSetup.params.mcpServers);
    const vpsPrompt = (await records()).filter(row => row.method === 'session/prompt').at(-1);
    assert.match(vpsPrompt.params.prompt[0].text, /native working directory on the VPS/);

    a.manifest.hybridWorkspace = true;
    await register(a);
    const computerId = a.manifest.id;
    await t.test('one VPS chat uses Mac tools and copies binary files both ways through MCP and the chat API', async () => {
      const mac = { ...target(a), access: 'commands', mcpIds: [] };
      const computer = { workspace: 'vps', targets: [mac], primaryComputerId: computerId, fileComputerId: computerId };
      const cwd = path.join(directory, 'mixed-project');
      await fs.mkdir(cwd);
      const payload = randomBytes(1024 * 1024 + 17);
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const toMac = { direction: 'to_mac', computerId, vpsPath: 'build.bin', macPath: 'Сборка 1.bin' };
      const toVps = { ...toMac, direction: 'to_vps', vpsPath: 'returned.bin' };
      await fs.writeFile(path.join(cwd, toMac.vpsPath), payload);
      const actions = [
        { name: 'list_computers' },
        { name: 'read_file', arguments: { computerId, path: 'seed.txt' } },
        { name: 'run_command', arguments: { computerId, command: 'printf mac > mixed-marker.txt' } },
        { name: 'transfer_file', arguments: toMac },
        { name: 'transfer_file', arguments: toVps },
        { name: 'transfer_file', arguments: { ...toMac, computerId: b.manifest.id } },
        { name: 'read_file', arguments: { path: 'seed.txt' } },
      ];
      const text = JSON.stringify({ nativeMarker: 'vps', actions });
      const chat = await api('/api/sessions', { engine: 'gemini', cwd, computer, permissionMode: 'bypassPermissions', text });
      const done = await finished(chat.id);
      assert.equal(done.runner.lastResult.isError, false);
      assert.equal(done.runner.cwd, cwd);
      const tools = (await records()).filter(row => row.method === 'fixture/tools').at(-1).names;
      for (const name of ['read_file', 'run_command', 'transfer_file']) assert.ok(tools.includes(name), name);
      const results = await answer(chat.id);
      assert.deepEqual(value(results[0]).defaults, { files: 'vps', commands: 'vps' });
      assert.equal(value(results[1]).content, 'A');
      assert.notEqual(results[2].isError, true);
      assert.equal(await fs.readFile(path.join(cwd, 'native-marker.txt'), 'utf8'), 'vps');
      await until(() => fs.readFile(path.join(a.root, 'mixed-marker.txt'), 'utf8').catch(() => ''), v => v === 'mac', 'command on Mac');
      await assert.rejects(fs.stat(path.join(cwd, 'mixed-marker.txt')), { code: 'ENOENT' });
      for (const result of results.slice(3, 5)) {
        assert.notEqual(result.isError, true, result.content[0].text);
        assert.equal(value(result).sha256, sha256);
        assert.equal(value(result).bytes, payload.length);
      }
      assert.ok(payload.equals(await fs.readFile(path.join(a.root, toMac.macPath))));
      assert.ok(payload.equals(await fs.readFile(path.join(cwd, toVps.vpsPath))));
      assert.equal(results[5].isError, true);
      await assert.rejects(fs.stat(path.join(b.root, toMac.macPath)), { code: 'ENOENT' });
      assert.equal(results[6].isError, true, 'Mac file actions must specify a computer in a VPS chat');

      const url = '/api/sessions/' + chat.id + '/computer';
      const revision = done.session.computer.revision;
      const sent = await api(url + '/transfer', { ...toMac, revision, expectedVpsCwd: cwd, macPath: 'manual.bin' });
      assert.equal(sent.sha256, sha256);
      assert.ok(payload.equals(await fs.readFile(path.join(a.root, 'manual.bin'))));
      const changed = await api(url, { ...computer, revision, targets: [{ ...mac, access: 'read' }] });
      const current = changed.computer.revision;
      await api(url + '/transfer', { ...toMac, revision: current, expectedVpsCwd: cwd, macPath: 'blocked.bin' }, 403);
      await assert.rejects(fs.stat(path.join(a.root, 'blocked.bin')), { code: 'ENOENT' });

      // Moving closes the runner. A manual copy must still use the chat's current VPS directory.
      await api('/api/sessions/' + chat.id + '/move', { cwd: movedProject });
      const moved = await api(url);
      const manual = { ...toVps, revision: moved.binding.revision, vpsPath: 'manual-return.bin' };
      await api(url + '/transfer', { ...manual, expectedVpsCwd: cwd }, 409);
      const received = await api(url + '/transfer', { ...manual, expectedVpsCwd: movedProject });
      assert.equal(received.sha256, sha256);
      assert.ok(payload.equals(await fs.readFile(path.join(movedProject, 'manual-return.bin'))));
      await assert.rejects(fs.stat(path.join(cwd, 'manual-return.bin')), { code: 'ENOENT' });
    });

    await t.test('an existing VPS chat can attach its first Mac and use it on the next turn', async () => {
      const cwd = path.join(directory, 'existing-project');
      await fs.mkdir(cwd);
      const chat = await api('/api/sessions', { engine: 'gemini', cwd, permissionMode: 'default', text: JSON.stringify({ nativeMarker: 'before attach' }) });
      const before = await finished(chat.id);
      assert.equal(before.runner.lastResult.isError, false);
      assert.equal(before.settings.computerBinding, undefined);
      const url = '/api/sessions/' + chat.id;
      const { computer } = await api(url + '/computer', {
        workspace: 'vps', revision: 0, targets: [{ ...target(a), access: 'read', mcpIds: [] }],
        primaryComputerId: computerId, fileComputerId: computerId,
      });
      assert.equal(computer.workspace, 'vps');
      assert.equal(computer.revision, 1);
      await api(url + '/computer', { workspace: 'vps', revision: 0, targets: [{ ...target(a), access: 'write' }] }, 409);
      const actions = [{ name: 'read_file', arguments: { computerId, path: 'seed.txt' } }];
      await api(url + '/send', { text: JSON.stringify({ nativeMarker: 'after attach', actions }) });
      const next = await finished(chat.id, before.runner.lastResult.turnId);
      assert.equal(next.runner.lastResult.isError, false);
      assert.equal(next.runner.cwd, cwd);
      assert.equal(next.settings.computerBinding, computer.id);
      assert.equal(value((await answer(chat.id))[0]).content, 'A');
      assert.equal(await fs.readFile(path.join(cwd, 'native-marker.txt'), 'utf8'), 'after attach');
    });

    const beforeFailure = await savedState(); await fs.writeFile(caps, JSON.stringify({ failOpen: true }));
    await api('/api/sessions', { engine: 'gemini', computer: target(a), text: '{"actions":[]}' }, 409);
    await api('/api/sessions', { ...hybrid, cwd: project }, 409);
    const afterFailure = await savedState();
    assert.deepEqual(Object.keys(afterFailure.computerBindings).sort(), Object.keys(beforeFailure.computerBindings).sort());
    assert.deepEqual(Object.keys(afterFailure.geminiChats).sort(), Object.keys(beforeFailure.geminiChats).sort());
    assert.deepEqual(Object.keys(afterFailure.sessionSettings).sort(), Object.keys(beforeFailure.sessionSettings).sort());
  } finally {
    await stop(); for (const machine of machines) { machine.ws?.terminate(); machine.peer?.close(); await machine.local.close(); }
    if (process.env.KEEP_GEMINI_FIXTURE) t.diagnostic('Fixture: ' + directory); else await fs.rm(directory, { recursive: true, force: true });
  }
});
