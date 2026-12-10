import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type ListToolsResult, type Tool } from '@modelcontextprotocol/sdk/types.js';

// No credentials cross the stdio boundary. Authorization is checked on the VPS
// for every call, including calls made with a previously cached tool schema.
if (process.argv[2]) process.env.CLAUDE_WEB_DATA_DIR = process.argv[2];
const { controlCall } = await import('./control-cli.ts');
const server = new Server({ name: 'ai-web', version: '1.0.0' }, { capabilities: { tools: {} } });
const live: Tool[] = [
  {
    name: 'list_connectors',
    description: 'Discover currently enabled AI-web tools and their input schemas, including Google Drive, Docs, Sheets and other MCP services. Check here when a connector is missing or was added during this chat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'call_connector',
    description: 'Run a currently enabled tool returned by list_connectors. Inspect its description and arguments first. This can modify external data.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['name', 'arguments'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

async function catalog() {
  const results = await Promise.allSettled(['/google/tools', '/connectors/tools'].map(path =>
    controlCall<ListToolsResult>('POST', path, {}, 35_000)));
  const tools: Tool[] = [];
  const unavailable: string[] = [];
  for (const [i, result] of results.entries()) {
    if (result.status === 'rejected') { unavailable.push(i ? 'MCP' : 'Google'); continue; }
    for (const tool of result.value.tools) tools.push({ ...tool, name: (i ? 'mcp_' : 'google_') + tool.name });
  }
  return { tools, unavailable };
}
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...live, ...(await catalog()).tools] }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    if (params.name === 'list_connectors') return { content: [{ type: 'text', text: JSON.stringify(await catalog()) }] };
    const call = params.name === 'call_connector' ? params.arguments : params;
    const name = call?.name, args = call?.arguments ?? {};
    if (typeof name !== 'string' || typeof args !== 'object' || Array.isArray(args)) throw new Error('Проверьте имя и аргументы инструмента.');
    const google = name.startsWith('google_');
    if (!google && !name.startsWith('mcp_')) throw new Error('Обновите список инструментов через list_connectors.');
    return await controlCall<CallToolResult>('POST', google ? '/google/call' : '/connectors/call',
      { name: name.slice(google ? 7 : 4), arguments: args }, 90_000);
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Коннектор недоступен.' }] };
  }
});
await server.connect(new StdioServerTransport());
