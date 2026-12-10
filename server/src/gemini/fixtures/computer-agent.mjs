// ACP fixture: follows test actions through the actual configured MCP process.
import fs from 'node:fs';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const log = value => fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(value) + '\n');
let bridge, nativeId;
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => { void receive(JSON.parse(line)); });
async function receive(request) {
  const { id, method, params } = request;
  log({ method, params });
  const result = body => send({ id, result: body });
  try {
    const caps = JSON.parse(fs.readFileSync(process.env.FIXTURE_CAPS, 'utf8'));
    if (method === 'initialize') return result({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { ...(caps.resume ? { resume: {} } : {}), ...(caps.systemPrompt ? { systemPrompt: {} } : {}) } } });
    if (['session/new', 'session/resume', 'session/load'].includes(method)) {
      if (caps.failOpen) throw new Error('Fixture failed to open');
      nativeId = params.sessionId || 'fixture-' + randomUUID();
      const config = params.mcpServers.find(server => server.name === 'computer');
      if (config) {
        bridge = new Client({ name: 'gemini-computer-fixture', version: '1' });
        await bridge.connect(new StdioClientTransport({ command: config.command, args: config.args, env: { ...process.env, ...Object.fromEntries(config.env.map(({ name, value }) => [name, value])) } }));
        const catalog = await bridge.listTools();
        log({ method: 'fixture/tools', names: catalog.tools.map(tool => tool.name) });
      }
      return result({ ...(method === 'session/new' ? { sessionId: nativeId } : {}), configOptions: [] });
    }
    if (method === 'session/set_mode') return result({});
    if (method === 'session/prompt') {
      const text = params.prompt.filter(part => part.type === 'text').at(-1).text;
      const { actions = [], nativeMarker } = JSON.parse(text);
      if (typeof nativeMarker === 'string') fs.writeFileSync('native-marker.txt', nativeMarker);
      const results = [];
      for (const action of actions) {
        const toolCallId = randomUUID();
        send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'tool_call', toolCallId, title: action.name, name: 'mcp__computer__' + action.name, kind: 'other', status: 'in_progress', rawInput: action.arguments || {} } } });
        const output = await bridge.callTool({ name: action.name, arguments: action.arguments || {} });
        results.push(output);
        send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: output.isError ? 'failed' : 'completed', rawOutput: output } } });
      }
      send({ method: 'session/update', params: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(results) } } } });
      return result({ stopReason: 'end_turn' });
    }
    if (method === 'session/cancel') return;
    if (id !== undefined) result({});
  } catch (error) { if (id !== undefined) send({ id, error: { code: -32603, message: error.message } }); }
}
process.on('SIGTERM', () => { void bridge?.close().finally(() => process.exit(0)); if (!bridge) process.exit(0); });
