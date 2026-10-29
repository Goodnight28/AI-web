import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeSubagents } from './claude-subagents.ts';

test('Claude: discover children, restore metadata, follow growing history, isolate parents and symlinks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-claude-agents-'));
  const parent = path.join(dir, 'parent.jsonl');
  const root = path.join(dir, 'parent/subagents'); fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(parent, [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call', name: 'Agent', input: { subagent_type: 'researcher', description: 'Find bug' } }] } },
    { type: 'user', toolUseResult: { agentId: 'a1', isAsync: true }, message: { content: [{ type: 'tool_result', tool_use_id: 'call' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const child = path.join(root, 'agent-a1.jsonl');
  fs.writeFileSync(child, JSON.stringify({ type: 'user', uuid: 'u', parentUuid: null, isSidechain: true, message: { content: 'Find bug' } }) + '\n');
  const provider = new ClaudeSubagents(async (id) => id === 'parent' ? parent : undefined);
  try {
    const agents = await provider.list('parent');
    assert.equal(agents[0].name, 'researcher'); assert.equal(agents[0].status, 'unknown');
    const history = await provider.history('parent', 'a1'); assert(history);
    assert.equal((await history.window({ tail: 10 })).items.length, 1);
    fs.appendFileSync(child, JSON.stringify({ type: 'assistant', uuid: 'a', parentUuid: 'u', isSidechain: true, message: { content: [{ type: 'text', text: 'Found it' }] } }) + '\n');
    assert.equal((await (await provider.history('parent', 'a1'))!.window({ tail: 10 })).items.length, 2);
    assert.equal(await provider.history('other', 'a1'), null);
    assert.equal(await provider.history('parent', '../a1'), null);
    fs.symlinkSync(parent, path.join(root, 'agent-escape.jsonl'));
    assert.equal(await provider.history('parent', 'escape'), null);
    assert.equal((await provider.list('parent')).some((a) => a.id === 'escape'), false);
    const notification = JSON.stringify({ type: 'user', message: { content: '<task-notification><task-id>a1</task-id><status>completed</status></task-notification>' } });
    fs.appendFileSync(parent, notification.slice(0, 30));
    assert.equal((await provider.list('parent'))[0].status, 'unknown');
    fs.appendFileSync(parent, notification.slice(30) + '\n');
    assert.equal((await provider.list('parent'))[0].status, 'completed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
