import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import Fastify from 'fastify';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-files-test-'));
process.env.XDG_DATA_HOME = path.join(root, 'xdg');
const { registerFileRoutes, TRASH } = await import('./files.ts');
after(() => fs.rm(root, { recursive: true, force: true }));

async function setup(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(root, 'case-'));
  const dest = path.join(dir, 'destination');
  await fs.mkdir(dest);
  const app = Fastify();
  registerFileRoutes(app);
  t.after(() => app.close());
  const batch = (action: unknown, paths: unknown, destination: unknown = dest) =>
    app.inject({ method: 'POST', url: '/api/files/batch', payload: { action, paths, destination } });
  return { dir, dest, batch };
}

test('batch move preserves file contents and folder trees', async (t) => {
  const { dir, dest, batch } = await setup(t);
  const file = path.join(dir, 'текст.txt');
  const folder = path.join(dir, 'folder');
  await fs.writeFile(file, 'hello');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'child'), 'nested');
  const r = await batch('move', [file, folder]);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().results, [{ path: file, ok: true }, { path: folder, ok: true }]);
  assert.equal(await fs.readFile(path.join(dest, 'текст.txt'), 'utf8'), 'hello');
  assert.equal(await fs.readFile(path.join(dest, 'folder/child'), 'utf8'), 'nested');
  await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
});

test('batch move reports partial failures without overwriting files or dangling links', async (t) => {
  const { dir, dest, batch } = await setup(t);
  for (const n of ['conflict', 'link', 'ok']) await fs.writeFile(path.join(dir, n), 'source');
  await fs.writeFile(path.join(dest, 'conflict'), 'keep');
  await fs.symlink('/does-not-exist-cw-test', path.join(dest, 'link'));
  const r = await batch('move', ['conflict', 'link', 'ok'].map((n) => path.join(dir, n)));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().results.map((r: { ok: boolean }) => r.ok), [false, false, true]);
  assert.equal(await fs.readFile(path.join(dest, 'conflict'), 'utf8'), 'keep');
  assert.equal(await fs.readlink(path.join(dest, 'link')), '/does-not-exist-cw-test');
  assert.equal(await fs.readFile(path.join(dir, 'conflict'), 'utf8'), 'source');
  assert.equal(await fs.readFile(path.join(dir, 'link'), 'utf8'), 'source');
});

test('concurrent moves to the same name never clobber either source', async (t) => {
  const { dir, dest, batch } = await setup(t);
  await fs.mkdir(path.join(dir, 'a'));
  await fs.mkdir(path.join(dir, 'b'));
  const a = path.join(dir, 'a/same');
  const b = path.join(dir, 'b/same');
  await fs.writeFile(a, 'a');
  await fs.writeFile(b, 'b');
  const replies = await Promise.all([batch('move', [a]), batch('move', [b])]);
  const results = replies.flatMap((r) => r.json().results);
  assert.equal(results.filter((r) => r.ok).length, 1);
  const loser = results.find((r) => !r.ok)!;
  assert.equal(await fs.readFile(loser.path, 'utf8'), loser.path === a ? 'a' : 'b');
  assert.equal(await fs.readFile(path.join(dest, 'same'), 'utf8'), loser.path === a ? 'b' : 'a');
});

test('batch move rejects same folder, descendants and symlink aliases to descendants', async (t) => {
  const { dir, batch } = await setup(t);
  const folder = path.join(dir, 'folder');
  const child = path.join(folder, 'child');
  const alias = path.join(dir, 'alias');
  await fs.mkdir(child, { recursive: true });
  await fs.symlink(child, alias);
  for (const dest of [dir, folder, child, alias]) {
    const r = await batch('move', [folder], dest);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().results[0].ok, false);
    assert.ok(r.json().results[0].error);
    assert.ok((await fs.stat(folder)).isDirectory());
  }
});

test('batch moves a symlink itself and does not move its target', async (t) => {
  const { dir, dest, batch } = await setup(t);
  const target = path.join(dir, 'target');
  await fs.mkdir(target);
  const link = path.join(dir, 'link');
  await fs.symlink(target, link);
  const r = await batch('move', [link]);
  assert.equal(r.json().results[0].ok, true);
  assert.equal(await fs.readlink(path.join(dest, 'link')), target);
  assert.ok((await fs.stat(target)).isDirectory());
});

test('invalid batch input is rejected before modifying any file', async (t) => {
  const { dir, batch } = await setup(t);
  const file = path.join(dir, 'keep');
  await fs.writeFile(file, 'keep');
  for (const [action, paths, dest] of [
    ['move', [file, 'relative'], dir], ['move', [], dir], ['unknown', [file], dir],
    ['move', [file], 'relative'], ['trash', Array(5001).fill(file), dir],
  ] as const) {
    assert.equal((await batch(action, paths, dest)).statusCode, 400);
    assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  }
});

test('batch action must be a string, without coercing arrays into destructive actions', async (t) => {
  const { dir, batch } = await setup(t);
  const file = path.join(dir, 'keep');
  await fs.writeFile(file, 'keep');
  for (const action of [['move'], ['trash'], ['delete'], {}, null]) {
    const r = await batch(action, [file]);
    assert.equal(r.statusCode, 400);
    assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  }
});

test('batch operations protect the trash directory through a symlink to its parent', async (t) => {
  const { dir, batch } = await setup(t);
  await fs.mkdir(TRASH, { recursive: true });
  const alias = path.join(dir, 'alias');
  await fs.symlink(path.dirname(TRASH), alias);
  for (const action of ['trash', 'delete', 'move']) {
    const r = await batch(action, [path.join(alias, 'Trash')]);
    assert.equal(r.json().results[0].ok, false, `${action} must protect the trash`);
    assert.ok((await fs.stat(TRASH)).isDirectory());
  }
});

test('batch trash retains metadata, reports missing files and protects home', async (t) => {
  const { dir, batch } = await setup(t);
  const file = path.join(dir, 'trash-me');
  await fs.writeFile(file, 'recoverable');
  const r = await batch('trash', [file, path.join(dir, 'missing'), os.homedir()]);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().results.map((r: { ok: boolean }) => r.ok), [true, false, false]);
  assert.equal(await fs.readFile(path.join(TRASH, 'files/trash-me'), 'utf8'), 'recoverable');
  assert.match(await fs.readFile(path.join(TRASH, 'info/trash-me.trashinfo'), 'utf8'), /DeletionDate=/);
  const again = await batch('trash', [path.join(TRASH, 'files/trash-me')]);
  assert.equal(again.json().results[0].code, 'in_trash');
});

test('explicit batch delete removes files and trash metadata while protecting root and home', async (t) => {
  const { dir, batch } = await setup(t);
  const file = path.join(dir, 'delete-me');
  await fs.writeFile(file, 'discard');
  await batch('trash', [file]);
  const trashed = path.join(TRASH, 'files/delete-me');
  const r = await batch('delete', [trashed, '/', os.homedir()]);
  assert.deepEqual(r.json().results.map((r: { ok: boolean }) => r.ok), [true, false, false]);
  await assert.rejects(fs.lstat(trashed), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(path.join(TRASH, 'info/delete-me.trashinfo')), { code: 'ENOENT' });
});
