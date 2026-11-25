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

/** Map an ACP tool call to the standard ToolCard / ActivityGroup tool name and structured input. */
export function normalizeGeminiTool(tool: GeminiTool): { name: string; input: Record<string, unknown> } {
  const raw = asRecord(tool.rawInput);
  const loc = tool.locations?.[0];
  switch (tool.kind) {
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
      const diff = tool.content?.find((item): item is Extract<ToolCallContent, { type: 'diff' }> => item.type === 'diff');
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
