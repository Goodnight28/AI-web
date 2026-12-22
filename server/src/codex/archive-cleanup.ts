import type { ChatRunner } from '../engine.ts';

type Server = { request(method: string, params?: unknown, timeoutMs?: number): Promise<any> };
type Deps = {
  archived(id: string): boolean;
  runner(id: string): ChatRunner | undefined;
  isCodex(id: string): boolean;
  server(id: string): Server | null;
};

// Closing the web runner only removes its local handlers. An app-server that
// is still subscribed to the thread can reuse its previous MCP configuration.
export async function detachIdleCodexThread(server: Server, id: string, closeIfIdle: () => boolean) {
  const { thread } = await server.request('thread/read', { threadId: id, includeTurns: false }, 5000);
  if (thread?.status?.type === 'notLoaded') return closeIfIdle();
  if (thread?.ephemeral || thread?.status?.type !== 'idle') return false;
  const goal = await server.request('thread/goal/get', { threadId: id }, 5000);
  if (!goal || !('goal' in goal) || goal.goal?.status === 'active' || !closeIfIdle()) return false;
  await server.request('thread/unsubscribe', { threadId: id }, 5000);
  return true;
}

/** Detach idle archived sessions without affecting saved history or in-flight work. */
export class ArchiveCleanup {
  private pending = new Map<string, Promise<void>>();
  private detached = new Map<string, Server>();
  private deps: Deps;
  constructor(deps: Deps) { this.deps = deps; }

  forget(id: string) { this.detached.delete(id); }
  async wait(id: string) { await this.pending.get(id); }

  clean(id: string): Promise<void> {
    const existing = this.pending.get(id);
    if (existing) return existing;
    const task = this.run(id).finally(() => { if (this.pending.get(id) === task) this.pending.delete(id); });
    this.pending.set(id, task);
    return task;
  }

  private async run(id: string): Promise<void> {
    const d = this.deps;
    if (!d.archived(id) || !d.isCodex(id)) return;
    const server = d.server(id);
    if (!server || this.detached.get(id) === server) return;
    const safe = (r: ChatRunner | undefined) => !r || (r.engine === 'codex' && !r.busy && !r.hasBackgroundWork && !r.hasQueue && !r.state.pending.length && !r.state.compacting && !r.state.capacityRetry);
    const before = d.runner(id);
    if (!safe(before)) return;
    const detached = await detachIdleCodexThread(server, id, () => {
      if (!d.archived(id) || d.server(id) !== server || d.runner(id) !== before || !safe(before)) return false;
      before?.close();
      return true;
    });
    if (detached) this.detached.set(id, server);
  }
}
