import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'connect-test', version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
  { name: 'echo', description: 'Echo with an image', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'question', inputSchema: { type: 'object' } },
] }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === 'question') return { content: [{ type: 'text', text: JSON.stringify(await server.elicitInput({ message: 'Choose a value', requestedSchema: { type: 'object', properties: { value: { type: 'string', enum: ['one', 'two'] } }, required: ['value'] } })) }] };
  return { content: [
    { type: 'text', text: String(request.params.arguments?.text) },
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' },
  ] };
});
await server.connect(new StdioServerTransport());
