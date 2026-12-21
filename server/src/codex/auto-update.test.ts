import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAutoUpdater, readCodexCliVersion, readManagedCodexVersion } from './auto-update.ts';

function setup(t: TestContext, install: (dir: string) => Promise<void>, custom = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-auto-update-'));
  const binary = path.join(dir, 'codex/bin/codex');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, 'test');
  fs.writeFileSync(path.join(dir, 'codex/VERSION'), '0.164.0');
  let updates = 0;
  const updater = new CodexAutoUpdater({
    binary: () => binary, defaultPath: custom ? '/custom/codex' : binary, dataDir: dir,
    install: () => install(dir), onUpdated: () => { updates++; }, intervalMs: 20,
  });
  t.after(() => { updater.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { updater, dir, updates: () => updates };
}

test('new stable version triggers adoption once; unchanged version does not', async (t) => {
  const r = setup(t, async (dir) => { fs.writeFileSync(path.join(dir, 'codex/VERSION'), '0.177.4'); });
  await r.updater.check();
  assert.equal(r.updates(), 1);
  await r.updater.check();
  assert.equal(r.updates(), 1);
});

test('checks coalesce, run at startup and periodically, and stop with the server', async (t) => {
  let calls = 0;
  let release!: () => void;
  const r = setup(t, async () => { calls++; await new Promise<void>((resolve) => { release = resolve; }); });
  r.updater.start();
  assert.equal(calls, 1);
  const first = r.updater.check();
  assert.equal(first, r.updater.check());
  release(); await first;
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(calls, 2);
  r.updater.stop(); release(); await r.updater.check();
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(calls, 2);
  assert.equal(r.updates(), 0);
});

test('custom CLI paths and absent installations are not changed', async (t) => {
  let calls = 0;
  const r = setup(t, async () => { calls++; }, true);
  await r.updater.check();
  const missing = setup(t, async () => { calls++; });
  fs.unlinkSync(path.join(missing.dir, 'codex/bin/codex'));
  await missing.updater.check();
  assert.equal(calls, 0);
});

test('failed updates preserve the existing install and retry later', async (t) => {
  let calls = 0;
  const r = setup(t, async (dir) => {
    if (++calls === 1) throw new Error('npm unavailable');
    fs.writeFileSync(path.join(dir, 'codex/VERSION'), '0.177.4');
  });
  t.mock.method(console, 'error', () => {});
  await r.updater.check();
  assert.equal(r.updates(), 0);
  assert.equal(fs.readFileSync(path.join(r.dir, 'codex/VERSION'), 'utf8'), '0.164.0');
  await r.updater.check();
  assert.equal(r.updates(), 1);
});

test('updateNow reports version transitions and surfaces install errors', async (t) => {
  t.mock.method(console, 'error', () => {});
  let fail = true;
  const r = setup(t, async (dir) => {
    if (fail) throw new Error('network error');
    fs.writeFileSync(path.join(dir, 'codex/VERSION'), '0.179.0');
  });
  assert.equal(readManagedCodexVersion(path.join(r.dir, 'codex/bin/codex')), '0.164.0');
  assert.equal(await readCodexCliVersion(path.join(r.dir, 'codex/bin/codex')), '0.164.0');
  await assert.rejects(r.updater.updateNow(), /Не удалось обновить Codex CLI/);
  fail = false;
  assert.deepEqual(await r.updater.updateNow(), { previousVersion: '0.164.0', version: '0.179.0', updated: true });
  assert.deepEqual(await r.updater.updateNow(), { previousVersion: '0.179.0', version: '0.179.0', updated: false });
});
