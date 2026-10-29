import type { FastifyInstance } from 'fastify';
import type { CodexAccount } from './codex/account.ts';
import type { CodexHost } from './codex/host.ts';
import { usageReport, type UsageSource } from './usage.ts';

interface Dependencies {
  catalog: UsageSource & { refresh(): Promise<unknown> };
  codexCatalog: UsageSource & { refresh(): Promise<void> };
  codexHost: Pick<CodexHost, 'installed' | 'ensure'>;
  codexAccount: Pick<CodexAccount, 'rateLimits' | 'consumeResetCredit'>;
}

export function registerUsageRoutes(app: FastifyInstance, { catalog, codexCatalog, codexHost, codexAccount }: Dependencies) {
  app.get('/api/usage', async (req) => {
    const q = req.query as Record<string, string>;
    const days = Math.min(Math.max(Number(q.days) || 30, 1), 366);
    if (q.engine === 'codex') {
      if (codexHost.installed()) await codexHost.ensure();
      await codexCatalog.refresh();
      return { ...usageReport(codexCatalog, days, q.tz, null), codexLimits: await codexAccount.rateLimits() };
    }
    await catalog.refresh();
    return usageReport(catalog, days, q.tz);
  });

  app.post('/api/codex/reset', async (req, reply) => {
    const body = req.body as { creditId?: unknown; idempotencyKey?: unknown } | null;
    const key = body?.idempotencyKey;
    const creditId = body?.creditId ?? null;
    if (typeof key !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
      return reply.code(400).send({ error: 'Некорректный ключ подтверждения' });
    }
    if (creditId !== null && (typeof creditId !== 'string' || !creditId.trim())) {
      return reply.code(400).send({ error: 'Некорректный сброс' });
    }
    if (!codexHost.installed()) return reply.code(503).send({ error: 'Codex не установлен' });
    try {
      await codexHost.ensure();
      return await codexAccount.consumeResetCredit(creditId as string | null, key);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : 'Не удалось использовать сброс' });
    }
  });
}
