import type { FastifyInstance } from 'fastify';
import type { AppServer } from './appserver.ts';
import type { ConfigReadResponse } from './gen/v2/ConfigReadResponse.ts';
import { withinMs } from './chats.ts';

export function registerCodexContextRoutes(app: FastifyInstance, ensure: () => Promise<Pick<AppServer, 'request'>>) {
  app.get('/api/codex/context', async (_req, reply) => {
    try {
      const srv = await withinMs(ensure(), 5000, 'Codex временно недоступен');
      const r = await srv.request<ConfigReadResponse>('config/read', {}, 5000);
      return { enabled: Number(r.config.model_context_window) >= 1_000_000 };
    } catch {
      return reply.code(503).send({ error: 'Не удалось прочитать настройку контекста Codex' });
    }
  });

  app.post('/api/codex/context', async (req, reply) => {
    const enabled = (req.body as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Недопустимое значение переключателя контекста' });
    try {
      const srv = await withinMs(ensure(), 5000, 'Codex временно недоступен');
      // null удаляет ключ: Codex снова использует штатное окно и порог сжатия модели.
      await srv.request('config/batchWrite', {
        edits: [
          { keyPath: 'model_context_window', value: enabled ? 1_000_000 : null, mergeStrategy: 'replace' },
          { keyPath: 'model_auto_compact_token_limit', value: enabled ? 900_000 : null, mergeStrategy: 'replace' },
        ],
        reloadUserConfig: true,
      }, 5000);
      const r = await srv.request<ConfigReadResponse>('config/read', {}, 5000);
      const saved = Number(r.config.model_context_window) >= 1_000_000;
      if (saved !== enabled) return reply.code(409).send({ error: 'Настройка контекста переопределена другим конфигом Codex' });
      return { enabled: saved };
    } catch {
      return reply.code(503).send({ error: 'Не удалось сохранить настройку контекста Codex' });
    }
  });
}
