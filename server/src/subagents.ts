import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Engine } from './engine.ts';
import type { HistoryIndex } from './transcripts.ts';
import { LIMITS } from './transcripts.ts';
import { withinMs } from './codex/chats.ts';
import type { SubagentInfo } from './subagent-state.ts';

interface Provider {
  list(parentId: string): Promise<SubagentInfo[]>;
  history(parentId: string, agentId: string): Promise<HistoryIndex | null>;
}
const PARENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHILD = /^[a-zA-Z0-9_-]{1,128}$/;

export function registerSubagentRoutes(app: FastifyInstance, deps: { engineOf(id: string): Engine; claude: Provider; codex: Provider; mac?(id: string): Provider | undefined }) {
  const run = (handler: (req: FastifyRequest, reply: FastifyReply, p: Record<string, string>, provider: Provider) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    const p = req.params as Record<string, string>;
    if (!PARENT.test(p.id) || (p.agentId !== undefined && !CHILD.test(p.agentId))) return reply.code(400).send({ error: 'Недопустимый идентификатор' });
    const engine = deps.engineOf(p.id);
    if (engine === 'gemini') return p.agentId === undefined ? { agents: [] } : reply.code(404).send({ error: 'Сабагент не найден' });
    try {
      return await withinMs(handler(req, reply, p, deps.mac?.(p.id) ?? deps[engine]), 10_000, 'Чтение сабагентов заняло слишком много времени');
    } catch {
      return reply.code(503).send({ error: 'Не удалось прочитать данные сабагента' });
    }
  };
  async function history(provider: Provider, p: Record<string, string>, reply: FastifyReply) {
    const h = await provider.history(p.id, p.agentId);
    if (!h) reply.code(404).send({ error: 'Чат сабагента ещё не появился или недоступен' });
    return h;
  }
  app.get('/api/sessions/:id/subagents', run(async (_req, _reply, p, provider) => ({ agents: await provider.list(p.id) })));
  app.get('/api/sessions/:id/subagents/:agentId/messages', run(async (req, reply, p, provider) => {
    const q = req.query as Record<string, string>;
    const opts: { tail?: number; before?: number; after?: number; limit?: number } = {};
    for (const key of ['tail', 'before', 'after', 'limit'] as const) if (q[key] !== undefined) {
      const n = Number(q[key]);
      if (!Number.isSafeInteger(n) || n < 0 || ((key === 'tail' || key === 'limit') && n > 300)) return reply.code(400).send({ error: 'Недопустимое окно сообщений' });
      opts[key] = n;
    }
    const h = await history(provider, p, reply); if (!h) return;
    const w = await h.window(opts);
    const pending = typeof q.pending === 'string' ? q.pending.split(',').filter((id) => id.length <= 512).slice(0, 100) : [];
    if (pending.length) Object.assign(w.toolResults, await h.readToolResults(pending));
    return w;
  }));
  app.get('/api/sessions/:id/subagents/:agentId/entry/:uuid', run(async (_req, reply, p, provider) => {
    const h = await history(provider, p, reply); if (!h) return;
    return await h.fullEntry(p.uuid) || reply.code(404).send({ error: 'Сообщение не найдено' });
  }));
  app.get('/api/sessions/:id/subagents/:agentId/tool-result/:toolUseId', run(async (_req, reply, p, provider) => {
    const h = await history(provider, p, reply); if (!h) return;
    return (await h.readToolResults([p.toolUseId], LIMITS.fullResult))[p.toolUseId] || reply.code(404).send({ error: 'Результат не найден' });
  }));
  app.get('/api/sessions/:id/subagents/:agentId/image/:uuid/:block', run(async (_req, reply, p, provider) => {
    const block = Number(p.block);
    if (!Number.isSafeInteger(block) || block < 0) return reply.code(400).send({ error: 'Недопустимый номер изображения' });
    const h = await history(provider, p, reply); if (!h) return;
    const image = await h.image(p.uuid, block);
    if (!image) return reply.code(404).send({ error: 'Изображение не найдено' });
    return reply.header('content-type', image.mediaType).header('cache-control', 'private, max-age=86400').send(image.data);
  }));
}
