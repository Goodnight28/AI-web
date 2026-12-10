import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

test('Gemini uses the native session after reopening and preserves prompts, replies and permission outcomes', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-web-gemini-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  process.env.CLAUDE_WEB_CONFIG_DIR = cwd;
  process.env.CLAUDE_WEB_DATA_DIR = cwd;
  const { DEFAULT_CONFIG } = await import('./config.ts');
  const { GeminiRunner } = await import('./gemini/runner.ts');
  const { geminiHistory } = await import('./gemini/history.ts');
  const { IndexCache } = await import('./transcripts.ts');

  const fake = path.join(cwd, 'agy');
  fs.writeFileSync(fake, `#!${process.execPath}
const readline = require('node:readline');
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const result = (id, body) => send({ id, result: body });
let prompt;
let resumed = false;
const sessionId = 'native-acp-session';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  const { id, method, params } = request;
  if (method === 'initialize') result(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  if (method === 'session/new') result(id, { sessionId });
  if (method === 'session/resume') {
    if (params.sessionId !== sessionId) throw new Error('wrong session');
    resumed = true;
    result(id, {});
  }
  if (method === 'session/set_mode') result(id, {});
  if (method === 'session/prompt') {
    prompt = id;
    if (!resumed) send({ id: 'permission', method: 'session/request_permission', params: {
      sessionId, toolCall: { toolCallId: 'tool', title: 'Read the test file' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }],
    } });
    else complete('Resumed');
  }
  if (id === 'permission') complete(request.result.outcome.optionId === 'no' ? 'Denied' : 'Allowed');
});
function complete(text) {
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: resumed ? 9506 : 4800, size: 1048576 } } });
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  result(prompt, { stopReason: 'end_turn' });
}
`, { mode: 0o700 });
  const id = randomUUID();
  geminiHistory.create(id, cwd);
  async function turn(text: string) {
    return new Promise<unknown>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Gemini turn timed out')), 4000);
      const runner = new GeminiRunner({
        sessionId: id, cwd, settings: {}, config: { ...DEFAULT_CONFIG, geminiPath: fake }, onExit() {},
        emit(_id, event) {
          if (event.type === 'runner' && runner.state.pending.length) {
            void runner.respond(runner.state.pending[0].id, { decision: 'deny' });
          }
          if (event.type === 'turn_end') {
            clearTimeout(deadline);
            queueMicrotask(() => runner.close());
            resolve({ text: event.text, context: runner.state.context });
          }
        },
      });
      t.after(() => runner.close());
      runner.send(text);
    });
  }
  assert.deepEqual(await turn('first'), { text: 'Denied', context: { used: 4800, size: 1048576 } });
  assert.deepEqual(await turn('second'), { text: 'Resumed', context: { used: 9506, size: 1048576 } });
  const index = await new IndexCache().get(geminiHistory.file(id)!);
  const history = await index.window({ tail: 10 });
  assert.deepEqual(history.items.map((entry) => entry.kind), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(geminiHistory.find(id)?.nativeId, 'native-acp-session');
  assert.equal(geminiHistory.list()[0].contextTokens, 9506);
  assert.equal(geminiHistory.list()[0].contextWindow, 1048576);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'state.json'), 'utf8')).geminiChats[id].context, { used: 9506, size: 1048576 });
});

test('Gemini streams thoughts, terminal output, and tools live in chronological order and persists separate activity entries', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-web-gemini-stream-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  process.env.CLAUDE_WEB_CONFIG_DIR = cwd;
  process.env.CLAUDE_WEB_DATA_DIR = cwd;
  const { DEFAULT_CONFIG } = await import('./config.ts');
  const { GeminiRunner } = await import('./gemini/runner.ts');
  const { geminiHistory } = await import('./gemini/history.ts');
  const { IndexCache } = await import('./transcripts.ts');
  const { extractGeminiToolOutput, mergeToolCall, normalizeGeminiTool } = await import('./gemini/tools.ts');

  // Verify ACP null-safe merge and tool normalization across kinds.
  const merged = mergeToolCall(
    { toolCallId: 'c1', kind: 'execute', title: 'Run tests', rawInput: { CommandLine: 'npm test' }, status: 'in_progress' },
    { toolCallId: 'c1', kind: null, title: null, rawInput: null, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '\x1b[32mPASS\x1b[0m\n' } }] },
  );
  assert.deepEqual(normalizeGeminiTool(merged), { name: 'Bash', input: { command: 'npm test', description: 'Run tests' } });
  assert.equal(extractGeminiToolOutput(merged), 'PASS\n');
  assert.deepEqual(
    normalizeGeminiTool({ toolCallId: 'r1', kind: 'read', locations: [{ path: '/tmp/a.ts', line: 10 }] }),
    { name: 'Read', input: { file_path: '/tmp/a.ts', offset: 10 } },
  );
  assert.deepEqual(
    normalizeGeminiTool({ toolCallId: 'e1', kind: 'edit', content: [{ type: 'diff', path: '/tmp/a.ts', oldText: 'old', newText: 'new' }] }),
    { name: 'Edit', input: { file_path: '/tmp/a.ts', old_string: 'old', new_string: 'new' } },
  );
  assert.deepEqual(
    normalizeGeminiTool({ toolCallId: 'w1', kind: 'edit', content: [{ type: 'diff', path: '/tmp/new.ts', oldText: null, newText: 'hello' }] }),
    { name: 'Write', input: { file_path: '/tmp/new.ts', content: 'hello' } },
  );
  assert.deepEqual(
    normalizeGeminiTool({ toolCallId: 's1', kind: 'search', rawInput: { Query: 'GeminiRunner', SearchPath: '/tmp' } }),
    { name: 'Grep', input: { pattern: 'GeminiRunner', path: '/tmp' } },
  );
  assert.deepEqual(
    normalizeGeminiTool({ toolCallId: 'f1', kind: 'fetch', rawInput: { query: 'acp protocol' } }),
    { name: 'WebSearch', input: { query: 'acp protocol' } },
  );

  const fake = path.join(cwd, 'agy');
  fs.writeFileSync(fake, `#!${process.execPath}
const readline = require('node:readline');
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const result = (id, body) => send({ id, result: body });
const update = (u) => send({ method: 'session/update', params: { sessionId: 'acp-live', update: u } });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') result(id, { protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') result(id, {
    sessionId: 'acp-live',
    configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-2.5-pro', options: [{ value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }] }],
  });
  if (method === 'session/set_mode') result(id, {});
  if (method === 'session/prompt') {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking repo ' } });
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'status' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'cmd-1', kind: 'execute', title: 'Check git status', rawInput: { command: 'git status' }, status: 'in_progress' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd-1', content: [{ type: 'content', content: { type: 'text', text: 'line 1\\n' } }] });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'line 1\\nline 2\\n' } }] });
    update({ sessionUpdate: 'plan', entries: [{ content: 'Check status', status: 'completed', priority: 'medium' }, { content: 'Reply', status: 'in_progress', priority: 'medium' }] });
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Ready to answer' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All clean!' } });
    result(id, { stopReason: 'end_turn' });
  }
});
`, { mode: 0o700 });

  const id = randomUUID();
  geminiHistory.create(id, cwd);
  const streamEvents: any[] = [];
  const end = await new Promise<any>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Gemini live stream test timed out')), 4000);
    const runner = new GeminiRunner({
      sessionId: id, cwd, settings: {}, config: { ...DEFAULT_CONFIG, geminiPath: fake }, onExit() {},
      emit(_id, event: any) {
        if (event.type === 'stream') streamEvents.push(...event.events);
        if (event.type === 'turn_end') {
          clearTimeout(deadline);
          queueMicrotask(() => runner.close());
          resolve(event);
        }
      },
    });
    t.after(() => runner.close());
    runner.send('check status');
  });

  assert.equal(end.text, 'All clean!');
  // Stream events preserve chronological blocks and incremental terminal deltas.
  const blockEvents = streamEvents.filter((e) => e.k === 'block');
  assert.deepEqual(
    blockEvents.map((e) => [e.i, e.type, e.name]),
    [
      [0, 'thinking', undefined],
      [1, 'tool_use', 'Bash'],
      [2, 'tool_use', 'TodoWrite'],
      [3, 'thinking', undefined],
      [4, 'text', undefined],
    ],
  );
  assert.deepEqual(blockEvents[1].input, { command: 'git status', description: 'Check git status' });
  assert.equal(streamEvents.filter((e) => e.k === 'd' && e.i === 0).map((e) => e.t).join(''), 'Checking repo status');
  assert.equal(streamEvents.filter((e) => e.k === 'd' && e.i === 1).map((e) => e.t).join(''), 'line 1\nline 2\n');
  assert.ok(streamEvents.some((e) => e.k === 'patch' && e.i === 1 && e.status === 'completed'));

  // Persisted history has separate chronological assistant entries so ActivityGroup collapses them before final text.
  const index = await new IndexCache().get(geminiHistory.file(id)!);
  const history = await index.window({ tail: 20 });
  const assistant = history.items.filter((entry) => entry.kind === 'assistant');
  assert.deepEqual(
    assistant.map((entry) => [entry.blockIndex, entry.blocks?.[0]?.type, entry.blocks?.[0]?.name, entry.model]),
    [
      [0, 'thinking', undefined, 'gemini-2.5-pro'],
      [1, 'tool_use', 'Bash', 'gemini-2.5-pro'],
      [3, 'thinking', undefined, 'gemini-2.5-pro'],
      [2, 'tool_use', 'TodoWrite', 'gemini-2.5-pro'],
      [4, 'text', undefined, 'gemini-2.5-pro'],
    ],
  );
  assert.equal(history.toolResults['cmd-1']?.text, 'line 1\nline 2\n');
  assert.equal(history.toolResults['cmd-1']?.isError, false);
});
