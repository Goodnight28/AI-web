import type { LocalMcpConfig } from '../../server/src/computer/mcp.ts';

export const DESKTOP_MCP_ID = 'connect-desktop';
export interface DesktopControl { input: boolean }
export function withDesktop(configs: LocalMcpConfig[], enabled?: boolean): LocalMcpConfig[] {
  return [...configs.filter((item) => item.id !== DESKTOP_MCP_ID), {
    id: DESKTOP_MCP_ID, name: 'Управление Mac', source: 'Встроенный MCP Connect', type: 'builtin',
    enabled: enabled ?? configs.some((item) => item.id === DESKTOP_MCP_ID && item.enabled === true),
  }];
}
