import path from 'node:path';

export function computerMcpConfig(bindingId: string) {
  return { command: process.execPath, args: [path.resolve(import.meta.dirname, '../cli.ts'), 'computer', 'mcp', bindingId] };
}
export function claudeComputerOptions(bindingId: string | undefined) {
  return bindingId ? { mcpServers: { computer: computerMcpConfig(bindingId) } } : {};
}
export function withComputerConfig(bindingId: string | undefined, config: Record<string, any> | undefined) {
  if (!bindingId) return config;
  const instructions = 'This chat is connected to a user computer through the computer MCP server. Use that server for project file operations, searching, shell commands, and its forwarded MCP tools. The native working directory belongs to the AI-web service on the VPS and is not the project. Use list_directory to inspect the selected project. Native server tools are for attachments and internal service tasks only.';
  return { ...config, 'mcp_servers.computer': computerMcpConfig(bindingId), developer_instructions: [config?.developer_instructions, instructions].filter(Boolean).join('\n\n') };
}
