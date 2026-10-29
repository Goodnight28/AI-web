import type { AppServer } from './appserver.ts';
import { CodexHistory } from './history.ts';
import type { HistoryIndex } from '../transcripts.ts';
import type { SubagentInfo, SubagentStatus } from '../subagent-state.ts';
import type { CodexSubagentRollouts } from './subagent-rollouts.ts';

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const sourceOf = (t: any): any => (t.source?.subAgent ?? t.source?.subagent)?.thread_spawn;
const parentOf = (t: any): string | undefined => t.parentThreadId || sourceOf(t)?.parent_thread_id;
const snapshotStatus = (t: any): SubagentStatus => {
  if (t.status?.type === 'active') return statusOf(t.status);
  const last = t.turns?.at(-1);
  return statusOf(last?.status ?? t.status);
};
function statusOf(value: any): SubagentStatus {
  if (value?.type === 'active' && value.activeFlags?.some((flag: string) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')) return 'waiting';
  const status = typeof value === 'string' ? value : value?.type;
  if (['running', 'pendingInit', 'active'].includes(status)) return 'running';
  if (['completed'].includes(status)) return 'completed';
  if (['interrupted', 'shutdown', 'stopped'].includes(status)) return 'stopped';
  if (['errored', 'systemError', 'failed'].includes(status)) return 'failed';
  return status === 'idle' || status === 'waiting' ? 'waiting' : 'unknown';
}

export class CodexSubagents {
  private ensure: () => Promise<AppServer>;
  private server: AppServer | null = null;
  private unsubscribe?: () => void;
  private threads = new Map<string, any>();
  private states = new Map<string, SubagentStatus>();
  private descriptions = new Map<string, string>();
  private listedAt = 0;
  private listing?: Promise<void>;
  private epoch = 0;
  private histories = new Map<string, { at: number; promise: Promise<HistoryIndex> }>();
  private rollouts?: CodexSubagentRollouts;
  private discovering = new Map<string, Promise<void>>();

  constructor(ensure: () => Promise<AppServer>, rollouts?: CodexSubagentRollouts) { this.ensure = ensure; this.rollouts = rollouts; }

  private async sync(): Promise<AppServer> {
    const server = await this.ensure();
    if (server !== this.server) {
      this.unsubscribe?.(); this.server = server; this.epoch++;
      this.threads.clear(); this.states.clear(); this.descriptions.clear(); this.histories.clear(); this.listedAt = 0; this.listing = undefined;
      this.discovering.clear();
      this.unsubscribe = server.onNotification((method, p) => {
        if (method === 'thread/started' && parentOf(p.thread)) this.threads.set(p.thread.id, p.thread);
        if (method === 'thread/status/changed' && this.threads.has(p.threadId)) this.states.set(p.threadId, statusOf(p.status));
        const item = p?.item;
        if (item?.type === 'collabAgentToolCall') {
          for (const [id, state] of Object.entries(item.agentsStates ?? {}) as [string, any][]) this.states.set(id, statusOf(state.status));
          if (item.prompt) for (const id of item.receiverThreadIds ?? []) this.descriptions.set(id, item.prompt);
        }
        if (item?.type === 'subAgentActivity') this.states.set(item.agentThreadId, item.kind === 'completed' ? 'completed' : item.kind === 'interrupted' ? 'stopped' : 'running');
        if (this.states.size > 1000) this.states.delete(this.states.keys().next().value!);
        if (this.descriptions.size > 1000) this.descriptions.delete(this.descriptions.keys().next().value!);
      });
    }
    return server;
  }

  private async refresh() {
    const server = await this.sync();
    if (Date.now() - this.listedAt < 1500) return;
    if (this.listing) return this.listing;
    const epoch = this.epoch;
    const promise = (async () => {
      let cursor: string | null = null;
      const seen = new Set<string>();
      const next = new Map<string, any>();
      for (let page = 0; page < 100; page++) {
        const r: any = await server.request('thread/list', { sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true, limit: 100, ...(cursor ? { cursor } : {}) }, 5000);
        if (epoch !== this.epoch) return;
        for (const t of r.data ?? []) if (parentOf(t)) next.set(t.id, t);
        cursor = r.nextCursor;
        if (!cursor) break;
        if (seen.has(cursor) || page === 99) throw new Error('Не удалось полностью прочитать список сабагентов');
        seen.add(cursor);
      }
      if (epoch !== this.epoch) return;
      // thread/started мог прийти во время чтения списка.
      for (const [id, t] of this.threads) if (!next.has(id)) next.set(id, t);
      this.threads = next; this.listedAt = Date.now();
    })();
    this.listing = promise;
    try { await promise; } finally { if (this.listing === promise) this.listing = undefined; }
  }

  private async discover(parentId: string): Promise<void> {
    if (!this.rollouts) return;
    const cached = this.discovering.get(parentId); if (cached) return cached;
    const epoch = this.epoch, server = this.server!;
    const pending = (async () => {
      const children = await this.rollouts!.list();
      const visited = new Set([parentId]);
      const parents = [parentId];
      for (const parent of parents) for (const child of children) {
        if (child.parentId !== parent || visited.has(child.id)) continue;
        visited.add(child.id);
        let t = this.threads.get(child.id);
        if (!t) {
          try {
            // Read-only identity check: local metadata is only a discovery hint.
            const snapshot: any = await server.request('thread/read', { threadId: child.id, includeTurns: true }, 5000);
            if (epoch !== this.epoch) return;
            t = snapshot.thread;
            if (t?.id !== child.id || parentOf(t) !== parent) continue;
            if (!this.states.has(child.id)) this.states.set(child.id, snapshotStatus(t));
            this.threads.set(child.id, { ...t, turns: [] });
          } catch { continue; } // Not yet flushed/deleted rollouts are retried on the next poll.
        }
        if (parentOf(t) === parent) parents.push(child.id);
      }
    })();
    this.discovering.set(parentId, pending);
    try { await pending; } finally { if (this.discovering.get(parentId) === pending) this.discovering.delete(parentId); }
  }

  async list(parentId: string): Promise<SubagentInfo[]> {
    await this.refresh();
    await this.discover(parentId);
    const result: SubagentInfo[] = [];
    const visited = new Set([parentId]);
    const parents = [{ id: parentId, depth: 0 }];
    for (const parent of parents) for (const t of this.threads.values()) {
      if (parentOf(t) !== parent.id || visited.has(t.id)) continue;
      visited.add(t.id); parents.push({ id: t.id, depth: parent.depth + 1 });
      const source = sourceOf(t);
      result.push({ id: t.id, name: t.agentNickname || source?.agent_nickname || t.agentRole || source?.agent_role || `Агент ${t.id.slice(0, 7)}`,
        task: (this.descriptions.get(t.id) || t.preview || '').slice(0, 300),
        status: this.states.get(t.id) ?? statusOf(t.status), model: t.model || undefined,
        updatedAt: (t.updatedAt || t.createdAt || 0) * 1000, depth: parent.depth + 1 });
    }
    return result;
  }

  async history(parentId: string, agentId: string): Promise<HistoryIndex | null> {
    if (!ID.test(agentId) || !(await this.list(parentId)).some((a) => a.id === agentId)) return null;
    const cached = this.histories.get(agentId);
    if (cached && Date.now() - cached.at < 1200) return cached.promise;
    const server = this.server!;
    const epoch = this.epoch;
    const promise = (async () => {
      // Чтение не загружает/возобновляет агента. Новый снимок также догоняет пропущенные уведомления.
      const snapshot: any = await server.request('thread/read', { threadId: agentId, includeTurns: true }, 5000);
      if (epoch !== this.epoch) throw new Error('Codex перезапустился');
      const t = snapshot.thread;
      this.states.set(agentId, snapshotStatus(t));
      const history = new CodexHistory({ request: async () => snapshot }, agentId);
      history.epoch = epoch;
      await history.update();
      return history;
    })();
    this.histories.delete(agentId); this.histories.set(agentId, { at: Date.now(), promise });
    if (this.histories.size > 64) this.histories.delete(this.histories.keys().next().value!);
    try { return await promise; } catch (e) { if (this.histories.get(agentId)?.promise === promise) this.histories.delete(agentId); throw e; }
  }
}
