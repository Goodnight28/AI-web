import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-web-sidecar-'));
const profile = path.join(root, 'profile');
await fs.mkdir(profile);
const identity = path.join(root, 'fixture key.pem');
await fs.writeFile(identity, '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n', { mode: 0o600 });
const runtime = path.resolve(import.meta.dirname, '../dist/runtime/node'),
  fixture = path.join(root, 'mcp.mjs'),
  pids = path.join(root, 'mcp-pids');
await fs.writeFile(
  fixture,
  `import fs from 'node:fs';import {createInterface} from 'node:readline';fs.appendFileSync(${JSON.stringify(pids)},String(process.pid)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);if(q.id===undefined)return;const result=q.method==='initialize'?{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:q.method==='tools/list'?{tools:[{name:'fixture_read',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]}:{};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n');});process.stdin.on('end',()=>process.exit());`,
);
await fs.writeFile(
  path.join(profile, 'settings.json'),
  JSON.stringify({
    id: 'fixture-mac',
    name: 'Fixture Mac',
    webUrl: '',
    autoCheckUpdates: false,
    appearance: { theme: 'dark', compact: true, minimizeToMenu: false },
    mcps: [
      {
        id: 'fixture-mcp',
        name: 'Fixture',
        source: 'Fixture',
        enabled: true,
        command: runtime,
        args: [fixture],
      },
    ],
    roots: [],
  }),
);
const child = spawn(
  path.resolve(import.meta.dirname, '../dist/runtime/node'),
  [path.resolve(import.meta.dirname, '../dist/service/main.mjs')],
  {
    env: {
      ...process.env,
      HOME: root,
      SHELL: '/bin/sh',
      AI_WEB_CONNECT_DATA_DIR: profile,
      AI_WEB_ISOLATED: '1',
      AI_WEB_APP_VERSION: '2.0.0',
      AI_WEB_HOST_PID: String(process.pid),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  },
);
let seq = 0;
const pending = new Map();
let snapshot;
const native = [];
let stderr = '';
child.stderr.on('data', (s) => (stderr += s));
createInterface({ input: child.stdout }).on('line', (line) => {
  const data = JSON.parse(line);
  if (data.hostId) {
    native.push(data.method);
    child.stdin.write(
      JSON.stringify({
        hostId: data.hostId,
        result: data.method === 'pick-roots' ? [root] : data.method === 'pick-ssh-key' ? identity : null,
      }) + '\n',
    );
  } else if (data.id) {
    const p = pending.get(data.id);
    pending.delete(data.id);
    if (p) {
      clearTimeout(p.timer);
      data.error ? p.reject(new Error(data.error)) : p.resolve(data.result);
    }
  } else if (data.event === 'state') snapshot = data.value;
  else if (data.event === 'fatal') throw new Error(data.value);
});
const call = (method, params = null) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(
      () => reject(new Error('timeout ' + method + ' ' + stderr)),
      20000,
    );
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
try {
  const initial = await call('computer:state');
  assert.equal(initial.settings.id, 'fixture-mac');
  assert.equal(initial.resolvedTheme, 'dark');
  assert.equal(initial.version, '2.0.0');
  assert.equal('compact' in initial.settings.appearance, false);
  assert.equal(initial.desktop.error, undefined);
  assert.equal(await call('computer:vps-pick-key'), identity);
  await assert.rejects(call('computer:vps-install', { host: '45.67.89.10', identityFile: identity + '.other' }), /Выберите SSH-ключ/);
  assert.equal(JSON.stringify((await call('computer:state')).vps).includes(identity), false);
  for (
    let i = 0;
    i < 100 && !snapshot?.manifest.mcps.find((m) => m.id === 'fixture-mcp');
    i++
  )
    await new Promise((r) => setTimeout(r, 20));
  const catalog = (await call('computer:state')).manifest.mcps.find(
    (m) => m.id === 'fixture-mcp',
  );
  assert.equal(catalog.error, undefined);
  assert.equal(catalog.tools[0].name, 'fixture_read');
  await call('computer:ready');
  await call('computer:preferences', { theme: 'light' });
  assert.equal((await call('computer:state')).resolvedTheme, 'light');
  for (const tab of ['preferences', 'mac', 'chat', 'mac', 'chat'])
    assert.equal((await call('computer:workspace', tab)).workspace, tab);
  const folders = await call('computer:add-root');
  assert.equal(folders.settings.roots[0].path, await fs.realpath(root));
  await call('computer:desktop-control', { enabled: true, input: false });
  assert.equal(
    (await call('computer:state')).manifest.mcps.find(
      (m) => m.id === 'connect-desktop',
    ).enabled,
    true,
  );
  await call('computer:desktop-control', { enabled: false, input: false });
  assert.equal(
    (await call('computer:state')).settings.desktopControl.input,
    false,
  );
  await assert.rejects(call('computer:site', 'file:///etc/passwd'));
  await assert.rejects(call('computer:site', 'https://example.com/path'));
  await assert.rejects(call('native:unknown'));
  await assert.rejects(call('computer:connect'));
  const saved = JSON.parse(
    await fs.readFile(path.join(profile, 'settings.json')),
  );
  assert.equal(saved.id, 'fixture-mac');
  assert.equal(saved.appearance.theme, 'light');
  assert.equal(saved.appearance.compact, undefined);
  assert.ok(native.includes('show'));
  assert.ok(native.includes('appearance'));
  if (!process.argv.includes('--host-lost')) await call('native:quit');
  child.stdin.end();
  await new Promise((resolve, reject) => {
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('exit ' + code)),
    );
  });
  const children = (await fs.readFile(pids, 'utf8'))
    .trim()
    .split('\n')
    .map(Number);
  for (const pid of children) {
    assert.throws(
      () => process.kill(pid, 0),
      'MCP child survived host/worker shutdown',
    );
  }
  console.log(
    (process.argv.includes('--host-lost') ? 'Lost host: ' : 'Normal quit: ') +
      'Connect sidecar: legacy settings, native module, IPC, permissions, folders and clean shutdown passed',
  );
} finally {
  if (child.exitCode === null) child.kill('SIGKILL');
  await fs.rm(root, { recursive: true, force: true });
}
