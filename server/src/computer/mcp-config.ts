import type { LocalMcpConfig } from './mcp.ts';

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)]));
  return value;
}
/** Local comparison only: this string can contain credentials and must never be published. */
export function mcpConnectionKey(config: LocalMcpConfig): string {
  const { id, name: _name, source, enabled: _enabled, ...connection } = config;
  return JSON.stringify(ordered({
    ...connection, args: config.args ?? [], env: config.env ?? {}, headers: config.headers ?? {},
    envVars: [...new Set(config.envVars ?? [])].sort(),
    type: config.type ?? (config.command ? 'stdio' : 'http'),
    // Project definitions can rely on their project context; keep those separate.
    project: source.startsWith('/') ? source : undefined,
    builtinId: config.type === 'builtin' ? id : undefined,
  }));
}
export interface McpGroup { config: LocalMcpConfig; members: LocalMcpConfig[]; sources: string[] }
export function groupMcps(configs: LocalMcpConfig[]): McpGroup[] {
  const groups = new Map<string, McpGroup>();
  for (const config of configs) {
    const key = mcpConnectionKey(config);
    const group = groups.get(key);
    if (!group) groups.set(key, { config, members: [config], sources: [config.source] });
    else {
      if (!group.members.some((member) => member.id === config.id)) group.members.push(config);
      if (!group.sources.includes(config.source)) group.sources.push(config.source);
      // Never turn a disabled legacy ID into an enabled alias implicitly.
      if (!group.config.enabled && config.enabled) group.config = config;
    }
  }
  return [...groups.values()];
}
export function groupAliases(group: McpGroup): string[] {
  return group.members.filter((member) => member.enabled && member.id !== group.config.id).map((member) => member.id);
}
