import type { ToolCall, ToolCallContent, ToolCallLocation, ToolCallStatus, ToolCallUpdate, ToolKind } from '@agentclientprotocol/sdk';
import { stripAnsi } from '../transcripts.ts';

export interface GeminiTool {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: ToolKind;
  status?: ToolCallStatus;
  locations?: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ToolCallContent[];
}

export function mergeToolCall(prev: GeminiTool | undefined, update: ToolCall | ToolCallUpdate): GeminiTool {
  const next: GeminiTool = prev ? { ...prev } : { toolCallId: update.toolCallId };
  if (update.title != null) next.title = update.title;
  if ('name' in update && update.name != null) next.name = update.name;
  if (update.kind != null) next.kind = update.kind;
  if (update.status != null) next.status = update.status;
  if (update.locations != null) next.locations = update.locations;
  if (update.rawInput !== undefined && update.rawInput !== null) next.rawInput = update.rawInput;
  if (update.rawOutput !== undefined && update.rawOutput !== null) next.rawOutput = update.rawOutput;
  if (update.content != null) next.content = update.content;
  return next;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function firstString(obj: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function firstNumber(obj: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function fallbackInput(tool: GeminiTool): Record<string, unknown> {
  const rec = asRecord(tool.rawInput);
  if (rec) return rec;
  if (tool.rawInput !== undefined) return { value: tool.rawInput };
  if (tool.title) return { description: tool.title };
  if (tool.locations?.[0]?.path) return { path: tool.locations[0].path };
  return {};
}

function normalizeSpecialTool(tool: GeminiTool, raw: Record<string, unknown> | undefined): { name: string; input: Record<string, unknown> } | undefined {
  const toolName = (tool.name || '').trim();
  if (toolName.startsWith('mcp__')) {
    return { name: toolName, input: fallbackInput(tool) };
  }

  // call_mcp_tool({ ServerName, ToolName, Arguments }) → mcp__<server>__<tool>
  if (toolName === 'call_mcp_tool' || (raw && typeof raw.ServerName === 'string' && typeof raw.ToolName === 'string')) {
    const server = firstString(raw, ['ServerName', 'serverName', 'server']);
    const target = firstString(raw, ['ToolName', 'toolName', 'tool']);
    if (server && target) {
      const args = asRecord(raw?.Arguments ?? raw?.arguments) ?? {};
      return { name: `mcp__${server}__${target}`, input: args };
    }
  }

  // update_steps({ steps: [{ title, status }] }) → TodoWrite
  if (toolName === 'update_steps' || Array.isArray(raw?.steps)) {
    const steps = Array.isArray(raw?.steps) ? raw.steps : [];
    const todos = steps
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map((item) => {
        const st = String(item.status ?? 'pending');
        const status = st === 'done' || st === 'completed' || st === 'skipped' ? 'completed' : st === 'in_progress' ? 'in_progress' : 'pending';
        return { content: String(item.title ?? item.content ?? ''), status };
      });
    if (todos.length || toolName === 'update_steps') {
      return { name: 'TodoWrite', input: { todos } };
    }
  }

  // ask_question({ questions: [{ question, options, is_multi_select }] }) → AskUserQuestion
  if (toolName === 'ask_question' || toolName === 'AskUserQuestion' || Array.isArray(raw?.questions)) {
    const list = Array.isArray(raw?.questions) ? raw.questions : [];
    const questions = list
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map((item) => ({
        ...(typeof item.header === 'string' ? { header: item.header } : {}),
        question: String(item.question ?? ''),
        multiSelect: Boolean(item.multiSelect ?? item.is_multi_select),
        options: Array.isArray(item.options)
          ? item.options.map((opt) => {
              const rec = asRecord(opt);
              return typeof opt === 'string'
                ? { label: opt, description: '' }
                : { label: String(rec?.label ?? ''), description: String(rec?.description ?? '') };
            })
          : [],
      }));
    return { name: 'AskUserQuestion', input: { questions } };
  }

  // invoke_subagent({ Role, TypeName, Prompt }) → Agent
  if (toolName === 'invoke_subagent' || (raw && typeof raw.Prompt === 'string' && (typeof raw.Role === 'string' || typeof raw.TypeName === 'string'))) {
    const role = firstString(raw, ['Role', 'role']);
    const typeName = firstString(raw, ['TypeName', 'typeName', 'subagent_type']);
    const prompt = firstString(raw, ['Prompt', 'prompt']) ?? '';
    return {
      name: 'Agent',
      input: {
        ...(typeName || role ? { subagent_type: role || typeName } : {}),
        description: role || typeName || tool.title || 'Сабагент',
        prompt,
      },
    };
  }

  // edit_file with Edits: [{ Target, Replacement }] → MultiEdit
  const filePath = firstString(raw, ['file_path', 'path', 'Path', 'AbsolutePath', 'TargetFile']) ?? tool.locations?.[0]?.path;
  if (filePath && Array.isArray(raw?.Edits) && raw.Edits.length > 0) {
    const edits = raw.Edits
      .map((e) => asRecord(e))
      .filter((e): e is Record<string, unknown> => Boolean(e))
      .map((e) => ({
        old_string: typeof e.old_string === 'string' ? e.old_string : typeof e.Target === 'string' ? e.Target : '',
        new_string: typeof e.new_string === 'string' ? e.new_string : typeof e.Replacement === 'string' ? e.Replacement : '',
      }));
    if (edits.length) return { name: 'MultiEdit', input: { file_path: filePath, edits } };
  }

  return undefined;
}

/** Map an ACP tool call to the standard ToolCard / ActivityGroup tool name and structured input. */
export function normalizeGeminiTool(tool: GeminiTool): { name: string; input: Record<string, unknown> } {
  const raw = asRecord(tool.rawInput);
  const special = normalizeSpecialTool(tool, raw);
  if (special) return special;

  const loc = tool.locations?.[0];
  const toolName = (tool.name || '').trim();
  const effectiveKind: ToolKind | undefined =
    tool.kind && tool.kind !== 'other'
      ? tool.kind
      : toolName === 'run_command'
        ? 'execute'
        : toolName === 'read_file'
          ? 'read'
          : toolName === 'edit_file' || toolName === 'write_file'
            ? 'edit'
            : toolName === 'search_web'
              ? 'fetch'
              : tool.kind;

  switch (effectiveKind) {
    case 'execute': {
      const command =
        firstString(raw, ['command', 'CommandLine', 'cmd', 'script'])
        ?? (typeof tool.rawInput === 'string' && tool.rawInput.trim() ? tool.rawInput : undefined)
        ?? tool.title
        ?? '';
      const description =
        firstString(raw, ['description', 'toolSummary'])
        ?? (tool.title && tool.title !== command ? tool.title : undefined);
      return {
        name: 'Bash',
        input: { command, ...(description ? { description } : {}) },
      };
    }
    case 'read': {
      const filePath = firstString(raw, ['file_path', 'path', 'Path', 'AbsolutePath', 'TargetFile']) ?? loc?.path;
      if (filePath) {
        const offset = firstNumber(raw, ['offset', 'StartLine', 'start_line']) ?? (typeof loc?.line === 'number' ? loc.line : undefined);
        const endLine = firstNumber(raw, ['EndLine', 'end_line']);
        const limit = firstNumber(raw, ['limit']) ?? (offset !== undefined && endLine !== undefined && endLine >= offset ? endLine - offset + 1 : undefined);
        return {
          name: 'Read',
          input: { file_path: filePath, ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) },
        };
      }
      return { name: tool.title || tool.name || 'Read', input: fallbackInput(tool) };
    }
    case 'edit': {
      const diffs = tool.content?.filter((item): item is Extract<ToolCallContent, { type: 'diff' }> => item.type === 'diff') ?? [];
      if (diffs.length > 1 && diffs.every((d) => d.path === diffs[0].path && d.oldText != null)) {
        return {
          name: 'MultiEdit',
          input: {
            file_path: diffs[0].path,
            edits: diffs.map((d) => ({ old_string: d.oldText ?? '', new_string: d.newText })),
          },
        };
      }
      const diff = diffs[0];
      if (diff) {
        if (diff.oldText == null) return { name: 'Write', input: { file_path: diff.path, content: diff.newText } };
        return { name: 'Edit', input: { file_path: diff.path, old_string: diff.oldText, new_string: diff.newText } };
      }
      const filePath = firstString(raw, ['file_path', 'path', 'Path', 'AbsolutePath', 'TargetFile']) ?? loc?.path;
      if (filePath && raw) {
        const oldStr = typeof raw.old_string === 'string' ? raw.old_string : typeof raw.Target === 'string' ? raw.Target : undefined;
        const newStr = typeof raw.new_string === 'string' ? raw.new_string : typeof raw.Replacement === 'string' ? raw.Replacement : undefined;
        if (oldStr !== undefined || newStr !== undefined) {
          return { name: 'Edit', input: { file_path: filePath, old_string: oldStr ?? '', new_string: newStr ?? '' } };
        }
        const content = typeof raw.content === 'string' ? raw.content : typeof raw.Content === 'string' ? raw.Content : typeof raw.CodeContent === 'string' ? raw.CodeContent : undefined;
        if (content !== undefined) return { name: 'Write', input: { file_path: filePath, content } };
      }
      return { name: tool.title || tool.name || 'Edit', input: fallbackInput(tool) };
    }
    case 'search': {
      const pattern = firstString(raw, ['pattern', 'Query', 'query', 'regex']);
      if (pattern) {
        const searchPath = firstString(raw, ['path', 'SearchPath', 'SearchDirectory', 'dir']) ?? loc?.path;
        return { name: 'Grep', input: { pattern, ...(searchPath ? { path: searchPath } : {}) } };
      }
      return { name: tool.title || tool.name || 'Grep', input: fallbackInput(tool) };
    }
    case 'fetch': {
      const url = firstString(raw, ['url', 'Url']);
      if (url) return { name: 'WebFetch', input: { url } };
      const query = firstString(raw, ['query', 'Query']);
      if (query) return { name: 'WebSearch', input: { query } };
      return { name: tool.title || tool.name || 'WebFetch', input: fallbackInput(tool) };
    }
    default:
      return { name: tool.title || tool.name || tool.kind || 'Инструмент Gemini', input: fallbackInput(tool) };
  }
}

/** Extract clean, human-readable output text from ACP tool content blocks and/or rawOutput. */
export function extractGeminiToolOutput(tool: GeminiTool): string {
  const parts: string[] = [];
  if (Array.isArray(tool.content)) {
    for (const item of tool.content) {
      if (item.type !== 'content') continue;
      const c = item.content;
      if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
      else if (c.type === 'resource' && 'text' in c.resource && typeof c.resource.text === 'string') parts.push(c.resource.text);
    }
  }
  const fromContent = parts.join('\n');
  if (fromContent) return stripAnsi(fromContent);

  const raw = tool.rawOutput;
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return stripAnsi(raw);
  const rec = asRecord(raw);
  if (rec) {
    if (typeof rec.output === 'string') return stripAnsi(rec.output);
    if (typeof rec.stdout === 'string' || typeof rec.stderr === 'string') {
      return stripAnsi([rec.stdout, rec.stderr].filter((v): v is string => typeof v === 'string' && v.length > 0).join('\n'));
    }
    if (typeof rec.content === 'string') return stripAnsi(rec.content);
    if (typeof rec.text === 'string') return stripAnsi(rec.text);
  }
  try {
    return stripAnsi(JSON.stringify(raw, null, 2));
  } catch {
    return '';
  }
}
