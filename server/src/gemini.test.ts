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
