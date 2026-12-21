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

test('Gemini steers active turns on send and sendQueued, and returns pending steer to queue on Stop', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-web-gemini-steer-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  process.env.CLAUDE_WEB_CONFIG_DIR = cwd;
  process.env.CLAUDE_WEB_DATA_DIR = cwd;
  const { DEFAULT_CONFIG } = await import('./config.ts');
  const { GeminiRunner } = await import('./gemini/runner.ts');
  const { geminiHistory } = await import('./gemini/history.ts');

  const logFile = path.join(cwd, 'events.jsonl');
  const fake = path.join(cwd, 'agy');
  fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const log = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const result = (id, body) => send({ id, result: body });
const update = (u) => send({ method: 'session/update', params: { sessionId: 'acp-steer', update: u } });
let active = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') result(id, { protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') result(id, { sessionId: 'acp-steer' });
  if (method === 'session/set_mode') result(id, {});
  if (method === 'session/prompt') {
    const text = params.prompt.map((b) => b.text || '').join('');
    log({ event: 'prompt', text });
    if (text.startsWith('slow:')) {
      active = { id, text };
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on ' + text } });
      return;
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply to ' + text } });
    result(id, { stopReason: 'end_turn' });
  }
  if (method === 'session/cancel') {
    log({ event: 'cancel', active: active?.text || null });
    if (active) {
      const done = active;
      active = null;
      result(done.id, { stopReason: 'cancelled' });
    }
  }
});
`, { mode: 0o700 });

  const id = randomUUID();
  geminiHistory.create(id, cwd);
  const turnEnds: Array<{ text: string; interrupted?: boolean; isError?: boolean }> = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const fn of waiters.splice(0)) fn();
  };
  const waitFor = (cond: () => boolean, label: string) => new Promise<void>((resolve, reject) => {
    if (cond()) return resolve();
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for: ${label}`)), 4000);
    const check = () => {
      if (cond()) { clearTimeout(timer); resolve(); }
      else waiters.push(check);
    };
    waiters.push(check);
  });

  const runner = new GeminiRunner({
    sessionId: id, cwd, settings: {}, config: { ...DEFAULT_CONFIG, geminiPath: fake }, onExit() {},
    emit(_id, event: any) {
      if (event.type === 'turn_end') {
        turnEnds.push({ text: event.text, interrupted: event.result?.interrupted, isError: event.result?.isError });
      }
      notify();
    },
  });
  t.after(() => runner.close());

  // 1. Mid-turn send() cancels active turn and immediately runs the steer message.
  runner.send('slow:first', '00000000-0000-4000-8000-000000000001');
  await waitFor(() => runner.state.stream?.blocks.some((b) => b.text.includes('Working on slow:first')) ?? false, 'first turn streaming');
  runner.send('steer:now', '00000000-0000-4000-8000-000000000002');
  assert.equal(runner.state.queued.length, 0, 'direct steer does not sit in the queue');
  await waitFor(() => turnEnds.length === 2, 'cancelled first turn and completed steer turn');
  assert.equal(turnEnds[0].interrupted, true);
  assert.equal(turnEnds[0].isError, false);
  assert.equal(turnEnds[1].text, 'Reply to steer:now');
  assert.equal(turnEnds[1].interrupted, false);

  // 2. Queued message waits, then sendQueued() ("Сейчас") immediately cancels active turn and runs it, followed by the rest of the queue.
  runner.send('slow:second', '00000000-0000-4000-8000-000000000003');
  await waitFor(() => runner.state.stream?.blocks.some((b) => b.text.includes('Working on slow:second')) ?? false, 'second turn streaming');
  runner.enqueue('queued:after', '00000000-0000-4000-8000-000000000004');
  runner.enqueue('queued:promote', '00000000-0000-4000-8000-000000000005');
  assert.deepEqual(runner.state.queued.map((m) => m.text), ['queued:after', 'queued:promote']);

  assert.equal(runner.sendQueued('00000000-0000-4000-8000-000000000005'), true);
  assert.deepEqual(runner.state.queued.map((m) => m.text), ['queued:after'], 'promoted message leaves queue immediately');
  await waitFor(() => turnEnds.length === 5, 'cancelled second turn, promoted steer turn, and remaining queued turn');
  assert.equal(turnEnds[2].interrupted, true);
  assert.equal(turnEnds[3].text, 'Reply to queued:promote');
  assert.equal(turnEnds[4].text, 'Reply to queued:after');

  // 3. Explicit Stop while a steer is cancelling returns the pending steer to the queue without losing it.
  runner.send('slow:third', '00000000-0000-4000-8000-000000000006');
  await waitFor(() => runner.state.stream?.blocks.some((b) => b.text.includes('Working on slow:third')) ?? false, 'third turn streaming');
  runner.send('steer:stopped', '00000000-0000-4000-8000-000000000007');
  await runner.interrupt();
  await waitFor(() => turnEnds.length === 6 && runner.state.status === 'idle', 'third turn stopped');
  assert.deepEqual(runner.state.queued.map((m) => m.text), ['steer:stopped'], 'stopped steer is preserved in paused queue');

  // Corrections arriving before ACP accepts a prompt must retain the original input.
  assert.equal(runner.cancelQueued('00000000-0000-4000-8000-000000000007'), true);
  runner.send('original');
  runner.send('correction');
  await waitFor(() => turnEnds.length === 7, 'combined prompt');
  assert.equal(turnEnds[6].text, 'Reply to original\n\ncorrection');

  const events = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(
    events.filter((e) => e.event === 'prompt').map((e) => e.text),
    ['slow:first', 'steer:now', 'slow:second', 'queued:promote', 'queued:after', 'slow:third', 'original\n\ncorrection'],
  );
  assert.equal(events.filter((e) => e.event === 'cancel').length, 3);
});

test('Gemini normalizeGeminiTool maps update_steps, MultiEdit, invoke_subagent, ask_question and call_mcp_tool', async () => {
  const { normalizeGeminiTool } = await import('./gemini/tools.ts');

  assert.deepEqual(
    normalizeGeminiTool({
      toolCallId: 't-steps',
      name: 'update_steps',
      kind: 'other',
      rawInput: {
        steps: [
          { title: 'Check git', status: 'done' },
          { title: 'Fix queue', status: 'in_progress' },
          { title: 'Run tests', status: 'pending' },
        ],
      },
    }),
    {
      name: 'TodoWrite',
      input: {
        todos: [
          { content: 'Check git', status: 'completed' },
          { content: 'Fix queue', status: 'in_progress' },
          { content: 'Run tests', status: 'pending' },
        ],
      },
    },
  );

  assert.deepEqual(
    normalizeGeminiTool({
      toolCallId: 't-multi',
      name: 'edit_file',
      kind: 'other',
      rawInput: {
        Path: '/tmp/app.ts',
        Edits: [
          { Target: 'a', Replacement: 'b' },
          { Target: 'c', Replacement: 'd' },
        ],
      },
    }),
    {
      name: 'MultiEdit',
      input: {
        file_path: '/tmp/app.ts',
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'c', new_string: 'd' },
        ],
      },
    },
  );

  assert.deepEqual(
    normalizeGeminiTool({
      toolCallId: 't-agent',
      name: 'invoke_subagent',
      kind: 'other',
      rawInput: { Role: 'Queue Auditor', TypeName: 'research', Prompt: 'Audit runner.ts' },
    }),
    {
      name: 'Agent',
      input: { subagent_type: 'Queue Auditor', description: 'Queue Auditor', prompt: 'Audit runner.ts' },
    },
  );

  assert.deepEqual(
    normalizeGeminiTool({
      toolCallId: 't-ask',
      name: 'ask_question',
      kind: 'other',
      rawInput: { questions: [{ question: 'Mode?', options: ['Turbo', 'Auto'], is_multi_select: true }] },
    }),
    {
      name: 'AskUserQuestion',
      input: {
        questions: [
          {
            question: 'Mode?',
            multiSelect: true,
            options: [
              { label: 'Turbo', description: '' },
              { label: 'Auto', description: '' },
            ],
          },
        ],
      },
    },
  );

  assert.deepEqual(
    normalizeGeminiTool({
      toolCallId: 't-mcp',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: { ServerName: 'computer', ToolName: 'read_file', Arguments: { path: 'README.md' } },
    }),
    { name: 'mcp__computer__read_file', input: { path: 'README.md' } },
  );
});

test('Gemini force-aborts hung turns on interrupt, holds paused queue in order, and supports bypassPermissions (Turbo)', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-web-gemini-hung-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  process.env.CLAUDE_WEB_CONFIG_DIR = cwd;
  process.env.CLAUDE_WEB_DATA_DIR = cwd;
  const { DEFAULT_CONFIG } = await import('./config.ts');
  const { GeminiRunner } = await import('./gemini/runner.ts');
  const { geminiHistory } = await import('./gemini/history.ts');

  const logFile = path.join(cwd, 'hung.jsonl');
  const fake = path.join(cwd, 'agy');
  // Fake ACP server that ignores session/cancel on 'hung:*' prompts, logs CLI args, and sends a permission request on 'perm:*'.
  fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const log = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
log({ event: 'spawn', args: process.argv.slice(2) });
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const result = (id, body) => send({ id, result: body });
let pendingPromptId = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') result(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } } });
  if (method === 'session/new') result(id, { sessionId: 'acp-hung', configOptions: [] });
  if (method === 'session/resume') result(id, { configOptions: [] });
  if (method === 'session/set_mode') result(id, {});
  if (method === 'session/prompt') {
    const text = params.prompt.map((b) => b.text || '').join('');
    log({ event: 'prompt', text });
    if (text.startsWith('hung:')) {
      send({ method: 'session/update', params: { sessionId: 'acp-hung', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Stuck...' } } } });
      return; // deliberately never resolves, even on session/cancel!
    }
    if (text.startsWith('perm:')) {
      pendingPromptId = id;
      send({ id: 'perm-1', method: 'session/request_permission', params: {
        sessionId: 'acp-hung', toolCall: { toolCallId: 't1', title: 'Run command' },
        options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
      } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: 'acp-hung', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK:' + text } } } });
    result(id, { stopReason: 'end_turn' });
  }
  if (id === 'perm-1') {
    const opt = msg.result?.outcome?.optionId;
    send({ method: 'session/update', params: { sessionId: 'acp-hung', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Perm:' + opt } } } });
    result(pendingPromptId, { stopReason: 'end_turn' });
  }
});
`, { mode: 0o700 });

  const id = randomUUID();
  geminiHistory.create(id, cwd);
  const turnEnds: Array<{ text: string; interrupted?: boolean; isError?: boolean }> = [];
  const waiters: Array<() => void> = [];
  const notify = () => { for (const fn of waiters.splice(0)) fn(); };
  const waitFor = (cond: () => boolean, label: string) => new Promise<void>((resolve, reject) => {
    if (cond()) return resolve();
    const timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 4000);
    const check = () => { if (cond()) { clearTimeout(timer); resolve(); } else waiters.push(check); };
    waiters.push(check);
  });

  const runner = new GeminiRunner({
    sessionId: id,
    cwd,
    settings: { permissionMode: 'bypassPermissions' },
    config: { ...DEFAULT_CONFIG, geminiPath: fake },
    onExit() {},
    emit(_id, event: any) {
      if (event.type === 'turn_end') turnEnds.push({ text: event.text, interrupted: event.result?.interrupted, isError: event.result?.isError });
      notify();
    },
  });
  runner.cancelGraceMs = 80;
  t.after(() => runner.close());

  // 1. Hung turn is forcefully aborted after grace timeout, leaving paused queue intact.
  runner.send('hung:1');
  await waitFor(() => runner.state.stream?.blocks.some((b) => b.text.includes('Stuck...')) ?? false, 'hung streaming');
  runner.enqueue('q1', '00000000-0000-4000-8000-000000000011');
  await runner.interrupt();
  await waitFor(() => runner.state.status === 'idle' && turnEnds.length === 1, 'force abort finished');
  assert.equal(turnEnds[0].interrupted, true);
  assert.equal(turnEnds[0].isError, false);
  assert.deepEqual(runner.state.queued.map((m) => m.text), ['q1']);

  // 2. Enqueueing while paused appends behind q1 instead of jumping ahead!
  runner.enqueue('q2', '00000000-0000-4000-8000-000000000012');
  assert.deepEqual(runner.state.queued.map((m) => m.text), ['q1', 'q2']);
  assert.equal(runner.state.status, 'idle');

  // 3. Promoting q1 resumes the session cleanly in a fresh worker and drains q1 -> q2 in order,
  // while bypassPermissions auto-approves permission requests without pausing!
  runner.cancelQueued('00000000-0000-4000-8000-000000000012');
  runner.enqueue('perm:auto', '00000000-0000-4000-8000-000000000013');
  assert.equal(runner.sendQueued('00000000-0000-4000-8000-000000000011'), true);
  await waitFor(() => turnEnds.length === 3 && runner.state.status === 'idle', 'q1 and perm:auto drained');
  assert.equal(turnEnds[1].text, 'OK:q1');
  assert.equal(turnEnds[2].text, 'Perm:always');

  const spawns = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'spawn');
  assert.ok(spawns.length >= 2, 'restarted ACP worker after hung turn');
  assert.ok(spawns.every((s) => s.args.includes('--dangerously-skip-permissions')), 'Turbo flag passed to agy acp');
});
