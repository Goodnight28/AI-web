import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodexSubagentRollouts } from './subagent-rollouts.ts';

const parent = '00000000-0000-4000-8000-000000000001';
const child = '00000000-0000-4000-8000-000000000002';
const filename = `rollout-2026-10-25T12-00-00-${child}.jsonl`;
const metadata = (source = 'subagent') => JSON.stringify({ type: 'session_meta', payload: { id: child, source: { [source]: { thread_spawn: { parent_thread_id: parent } } } } }) + '\n';

test('Codex rollout discovery: empty home, partial header, append, deletion and both source spellings', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-discovery-'));
  try {
    const reader = new CodexSubagentRollouts(home, 0);
    assert.deepEqual(await reader.list(), []);
    const dir = path.join(home, 'sessions', '2026', '10', '25');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, filename);
    const line = metadata();
    await fs.writeFile(file, line.slice(0, 60));
    assert.deepEqual(await reader.list(), []);
    await fs.appendFile(file, line.slice(60));
    assert.deepEqual(await reader.list(), [{ id: child, parentId: parent, path: file }]);
    // A large response appended later must not need to be parsed for discovery.
    await fs.appendFile(file, 'x'.repeat(2 * 1024 * 1024));
    assert.deepEqual(await reader.list(), [{ id: child, parentId: parent, path: file }]);
    await fs.rm(file);
    assert.deepEqual(await reader.list(), []);
    await fs.writeFile(file, metadata('subAgent'));
    assert.deepEqual(await reader.list(), [{ id: child, parentId: parent, path: file }]);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test('Codex rollout discovery: ignore symlinks, invalid headers and mismatched IDs', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-discovery-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-outside-'));
  try {
    const dir = path.join(home, 'sessions', '2026', '10', '25');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(outside, filename), metadata());
    await fs.symlink(outside, path.join(home, 'sessions', '2027'));
    await fs.symlink(path.join(outside, filename), path.join(dir, filename));
    await fs.writeFile(path.join(dir, 'rollout-null.jsonl'), 'null\n');
    await fs.writeFile(path.join(dir, 'rollout-wrong-id.jsonl'), metadata());
    await fs.writeFile(path.join(dir, 'rollout-broken.jsonl'), '{broken}\n');
    assert.deepEqual(await new CodexSubagentRollouts(home, 0).list(), []);
  } finally { await Promise.all([fs.rm(home, { recursive: true, force: true }), fs.rm(outside, { recursive: true, force: true })]); }
});
