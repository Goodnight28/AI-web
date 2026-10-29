/**
 * Тип блока потока (как у Claude) и имя инструмента для элемента Codex; null — в чате не показывается.
 * Одна функция на раннер (стрим) и историю: индексы блоков у них должны совпадать.
 */
export function blockOf(item: any): { type: string; name?: string } | null {
  switch (item?.type) {
    case 'agentMessage':
      return { type: 'text' };
    case 'reasoning':
      return { type: 'thinking' };
    case 'imageGeneration':
    case 'imageView':
      return { type: 'image' };
    case 'commandExecution':
      return { type: 'tool_use', name: 'Bash' };
    case 'fileChange':
      return { type: 'tool_use', name: Array.isArray(item.changes) && item.changes.length === 1 && item.changes[0].kind?.type === 'add' ? 'Write' : 'Edit' };
    case 'mcpToolCall':
      return { type: 'tool_use', name: `mcp__${item.server}__${item.tool}` };
    case 'dynamicToolCall':
      return { type: 'tool_use', name: String(item.tool) };
    case 'webSearch':
      return { type: 'tool_use', name: 'WebSearch' };
    case 'plan':
      return { type: 'tool_use', name: 'TodoWrite' };
    case 'collabAgentToolCall':
    case 'subAgentActivity':
      return { type: 'tool_use', name: 'Task' };
    default:
      return null;
  }
}
