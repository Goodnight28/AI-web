import fs from 'node:fs/promises';
import path from 'node:path';
import { forEachLine, SessionIndex, type HistoryIndex } from './transcripts.ts';
import { claudeAgentEvent, type SubagentInfo } from './subagent-state.ts';

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const textOf = (c: any): string => typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
interface ParentState { file: string; offset: number; tools: Map<string, any>; agents: Map<string, SubagentInfo>; reading?: Promise<void> }

export class ClaudeSubagents {
  private locate: (id: string) => Promise<string | undefined>;
  private live: (id: string) => SubagentInfo[] | undefined;
  private parents = new Map<string, ParentState>();
  private histories = new Map<string, SessionIndex>();

  constructor(locate: (id: string) => Promise<string | undefined>, live: (id: string) => SubagentInfo[] | undefined = () => undefined) {
    this.locate = locate;
    this.live = live;
  }

  private async parent(id: string): Promise<ParentState | null> {
    const located = await this.locate(id);
    if (!located) return null;
    const file = await fs.realpath(located).catch(() => null);
    if (!file) return null;
    let state = this.parents.get(id);
    const size = (await fs.stat(file)).size;
    if (!state || state.file !== file || size < state.offset) {
      state = { file, offset: 0, tools: new Map(), agents: new Map() };
      this.parents.set(id, state);
    }
    this.parents.delete(id); this.parents.set(id, state);
    if (this.parents.size > 64) this.parents.delete(this.parents.keys().next().value!);
    const s = state;
    s.reading ??= (async () => {
      const r = await forEachLine(file, s.offset, (line) => {
        let e: any; try { e = JSON.parse(line); } catch { return; }
        if (e.type === 'assistant') for (const b of e.message?.content ?? []) {
          if (b.type === 'tool_use' && ['Agent', 'Task'].includes(b.name)) s.tools.set(b.id, b.input ?? {});
        }
        const t = e.toolUseResult;
        if (typeof t?.agentId === 'string' && ID.test(t.agentId)) {
          const result = (Array.isArray(e.message?.content) ? e.message.content : []).find((b: any) => b.type === 'tool_result');
          const input = s.tools.get(result?.tool_use_id) ?? {};
          const old = s.agents.get(t.agentId);
          s.agents.set(t.agentId, {
            ...old, id: t.agentId, name: input.subagent_type || old?.name || 'Сабагент',
            task: t.description || input.description || old?.task || '',
            status: t.isAsync || t.status === 'async_launched' ? 'unknown' : t.status === 'failed' ? 'failed' : 'completed',
            updatedAt: Date.parse(e.timestamp) || old?.updatedAt || 0,
            ...(t.resolvedModel || input.model ? { model: t.resolvedModel || input.model } : {}),
          });
        }
        if (e.type === 'system') {
          const next = claudeAgentEvent([...s.agents.values()], e);
          if (next) for (const a of next) s.agents.set(a.id, a);
        }
        const text = textOf(e.message?.content);
        if (text.includes('<task-notification>')) {
          const agentId = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
          const status = /<status>(completed|failed|stopped)<\/status>/.exec(text)?.[1];
          if (agentId && status && s.agents.has(agentId)) s.agents.set(agentId, { ...s.agents.get(agentId)!, status: status as SubagentInfo['status'] });
        }
      });
      s.offset = r.end;
    })().finally(() => { s.reading = undefined; });
    await s.reading;
    return s;
  }

  private root(file: string) { return path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents'); }

  async list(parentId: string): Promise<SubagentInfo[]> {
    const state = await this.parent(parentId);
    if (!state) return [];
    const root = this.root(state.file);
    const safeRoot = await fs.realpath(root).catch(() => null);
    const entries = safeRoot === root ? await fs.readdir(root, { withFileTypes: true }) : [];
    const files = new Map(entries.filter((e) => e.isFile() && /^agent-([a-zA-Z0-9_-]{1,128})\.jsonl$/.test(e.name)).map((e) => [e.name.slice(6, -6), path.join(root, e.name)]));
    const live = new Map((this.live(parentId) ?? []).filter((a) => ID.test(a.id)).map((a) => [a.id, a]));
    const ids = new Set([...files.keys(), ...state.agents.keys(), ...live.keys()]);
    return Promise.all([...ids].map(async (id) => {
      const stored = state.agents.get(id);
      const active = live.get(id);
      const stat = files.has(id) ? await fs.stat(files.get(id)!).catch(() => null) : null;
      return {
        ...stored, ...active, id, name: active?.name && active.name !== 'Сабагент' ? active.name : stored?.name || `Агент ${id.slice(0, 7)}`,
        task: active?.task || stored?.task || '',
        status: active?.status ?? (stored?.status === 'running' ? 'unknown' : stored?.status) ?? 'unknown',
        updatedAt: Math.max(active?.updatedAt ?? 0, stored?.updatedAt ?? 0, stat?.mtimeMs ?? 0),
      };
    }));
  }

  async history(parentId: string, agentId: string): Promise<HistoryIndex | null> {
    if (!ID.test(agentId)) return null;
    const parent = await this.parent(parentId);
    if (!parent) return null;
    const root = this.root(parent.file);
    const file = path.join(root, `agent-${agentId}.jsonl`);
    if (await fs.realpath(root).catch(() => null) !== root) return null;
    if (await fs.realpath(file).catch(() => null) !== file) return null;
    let history = this.histories.get(file);
    if (!history) history = new SessionIndex(file, true);
    this.histories.delete(file); this.histories.set(file, history);
    if (this.histories.size > 64) this.histories.delete(this.histories.keys().next().value!);
    await history.update();
    return history;
  }
}
