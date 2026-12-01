import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile),
  project = path.resolve(import.meta.dirname, '..');
const options = {
  cwd: project,
  maxBuffer: 10 * 1024 * 1024,
  env: {
    ...process.env,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin:' + process.env.PATH,
  },
};
await run(process.execPath, ['build.mjs'], options);
await run(
  path.join(project, 'node_modules/.bin/tauri'),
  ['build', '--features', 'smoke-test', '--bundles', 'app'],
  options,
);
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-web-tauri-smoke-'));
await fs.writeFile(
  path.join(profile, 'settings.json'),
  JSON.stringify({
    id: 'tauri-fixture',
    name: 'Fixture Mac',
    webUrl: '',
    autoCheckUpdates: false,
    appearance: { theme: 'light', compact: true },
    mcps: [],
    roots: [],
  }),
);
const app = path.join(
  project,
  'src-tauri/target/release/bundle/macos/AI-web.app',
);
const child = spawn(path.join(app, 'Contents/MacOS/AI-web'), [], {
  env: {
    ...process.env,
    HOME: profile,
    SHELL: '/bin/sh',
    AI_WEB_CONNECT_DATA_DIR: profile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (s) => (output += s));
child.stderr.on('data', (s) => (output += s));
const timeout = setTimeout(() => child.kill('SIGKILL'), 120000);
const code = await new Promise((resolve) => child.once('exit', resolve));
clearTimeout(timeout);
const report = JSON.parse(
  await fs.readFile(path.join(profile, 'smoke.json'), 'utf8').catch(() => {
    throw new Error('No smoke report, exit ' + code + '\n' + output);
  }),
);
assert.equal(report.passed, true, JSON.stringify(report) + '\n' + output);
assert.equal(report.nativeModule, true);
assert.equal(
  JSON.parse(await fs.readFile(path.join(profile, 'settings.json'))).appearance
    .compact,
  undefined,
);
console.log(JSON.stringify({ ...report, profile, app }, null, 2));
