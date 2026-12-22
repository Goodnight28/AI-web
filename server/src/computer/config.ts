import path from 'node:path';
import { DATA_DIR } from '../config.ts';
import type { McpServerStdio } from '@agentclientprotocol/sdk';
import type { SessionSettings } from '../state.ts';

export const COMPUTER_INSTRUCTIONS = 'This chat is connected to one or more user computers through the computer MCP server. Call list_computers before choosing where to execute commands or read/save files. It returns current command and file defaults, names, IDs, project directories and availability. Respect the computer named by the user; otherwise use the corresponding current default. Always pass its explicit computerId to file/command tools. Never fall back to another computer if the requested one is offline. For MCP tools on computers added during the chat, use list_mcp_tools and call_mcp. Use that server for project file operations, searching, shell commands, and its forwarded MCP tools. The native working directory belongs to the AI-web service on the VPS and is not the project. Use list_directory to inspect the selected project. Native server tools are for attachments and internal service tasks only.';

export function computerInstructions(workspace?: SessionSettings['computerWorkspace']) {
  if (workspace === 'vps') {
    return 'The project is in your native working directory on the VPS. Use native files and commands there. Call computer.list_computers to see the currently connected Macs, shared directories and per-chat permissions. Use the computer MCP server for Mac files and commands only with the explicit computerId of the Mac requested. For a file between the VPS project and that Mac, use transfer_file with computerId, direction (to_mac or to_vps), vpsPath and macPath including filenames. This copies bytes directly, never overwrites, and does not sync later edits. If an enabled Mac tool is missing from your cached list, use call_mac_tool with its toolName and arguments. For selected external MCPs use list_mcp_tools then call_mcp. If the requested Mac is offline or access is missing, tell the user. Never fall back to another computer or silently run the requested command elsewhere.';
  }
  return COMPUTER_INSTRUCTIONS;
}

export function computerMcpConfig(bindingId: string) {
  return { command: process.execPath, args: [path.resolve(import.meta.dirname, '../cli.ts'), 'computer', 'mcp', bindingId] };
}
// Every VPS session gets one stable MCP entry. Even a client that caches tools/list
// can discover and call newly enabled tools without restarting a conversation.
function connectorConfig() {
  return { command: process.execPath, args: [path.resolve(import.meta.dirname, '../connector-stdio.ts'), DATA_DIR] };
}

export function claudeComputerOptions(bindingId: string | undefined) {
  return { mcpServers: { ...(bindingId ? { computer: computerMcpConfig(bindingId) } : {}), aiweb: connectorConfig() } };
}

// Legacy Codex on Mac must never receive a server socket path.
export function withConnectorConfig(config: Record<string, unknown> | undefined) {
  return { ...config, 'mcp_servers.aiweb': connectorConfig() };
}

export function withComputerConfig(bindingId: string | undefined, config: Record<string, any> | undefined, workspace?: SessionSettings['computerWorkspace']) {
  if (!bindingId) return config;

  return { ...config, 'mcp_servers.computer': computerMcpConfig(bindingId), developer_instructions: [config?.developer_instructions, computerInstructions(workspace)].filter(Boolean).join('\n\n') };
}

export function geminiComputerServers(bindingId: string | undefined): McpServerStdio[] {
  const servers: McpServerStdio[] = bindingId ? [{ name: 'computer', ...computerMcpConfig(bindingId), env: [] }] : [];
  servers.push({ name: 'aiweb', ...connectorConfig(), env: [] });
  return servers;
}
