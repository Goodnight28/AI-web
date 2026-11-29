import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CONTROL_SOCKET } from '../config.ts';
import { controlCall } from '../control-cli.ts';
import { MAX_FRAME_BYTES, textResult, type ComputerTool } from './protocol.ts';

export async function computerCli(args: string[]) {
  if (args[0] === 'connect' && args[1] === '--stdio') {
    const ws = new WebSocket('ws://localhost/computer/connect', { createConnection: () => createConnection(CONTROL_SOCKET), maxPayload: MAX_FRAME_BYTES, handshakeTimeout: 10000 });
    let input = '';
    ws.once('open', () => {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk: string) => {
        input += chunk;
        let index: number;
        while ((index = input.indexOf('\n')) >= 0) {
          const line = input.slice(0, index); input = input.slice(index + 1);
          if (Buffer.byteLength(line) > MAX_FRAME_BYTES) { ws.terminate(); process.exitCode = 1; process.stdin.destroy(); return; }
          if (line.trim()) ws.send(line);
        }
        if (Buffer.byteLength(input) > MAX_FRAME_BYTES) { ws.terminate(); process.exitCode = 1; process.stdin.destroy(); }
      });
      process.stdin.on('end', () => ws.close());
    });
    ws.on('message', (data) => { if (!process.stdout.write(data.toString() + '\n')) ws.pause(); });
    process.stdout.on('drain', () => ws.resume());
    process.stdout.on('error', () => ws.terminate());
    ws.on('error', (error) => { console.error('AI-web computer connection:', error.message); process.exitCode = 1; });
    ws.once('close', () => { process.stdin.destroy(); });
    return;
  }
  if (args[0] === 'mcp' && /^[0-9a-f-]{36}$/.test(args[1] ?? '')) {
    const bindingId = args[1];
    const server = new Server({ name: 'ai-web-computer', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => controlCall<{ tools: ComputerTool[] }>('POST', '/computer/tools', { bindingId }, 10000));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        return await controlCall<any>('POST', '/computer/call', { bindingId, name: request.params.name, arguments: request.params.arguments ?? {}, operationId: randomUUID() }, 300_000);
      } catch (error) { return { ...textResult(error instanceof Error ? error.message : 'Ошибка компьютера'), isError: true }; }
    });
    await server.connect(new StdioServerTransport());
    return;
  }
  throw new Error('Использование: claude-web computer connect --stdio');
}
