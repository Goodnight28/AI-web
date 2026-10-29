import type { FastifyInstance } from 'fastify';
import type { ThreadGoal } from './gen/v2/ThreadGoal.ts';

export interface GoalUpdate {
  objective?: string;
  status?: 'active' | 'paused';
  tokenBudget?: number | null;
}

export class GoalError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function parseGoalUpdate(value: unknown): GoalUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GoalError(400, 'Некорректная цель');
  const b = value as Record<string, unknown>;
  const out: GoalUpdate = {};
  if (Object.keys(b).some(k => !['objective', 'status', 'tokenBudget'].includes(k))) throw new GoalError(400, 'Некорректная настройка цели');
  if ('objective' in b) {
    if (typeof b.objective !== 'string' || !b.objective.trim() || b.objective.length > 16_000) throw new GoalError(400, 'Введите цель (до 16 000 символов)');
    out.objective = b.objective.trim();
  }
  if ('status' in b) {
    if (b.status !== 'active' && b.status !== 'paused') throw new GoalError(400, 'Недопустимое состояние цели');
    out.status = b.status;
  }
  if ('tokenBudget' in b) {
    if (b.tokenBudget !== null && (typeof b.tokenBudget !== 'number' || !Number.isSafeInteger(b.tokenBudget) || b.tokenBudget <= 0)) throw new GoalError(400, 'Бюджет должен быть положительным целым числом');
    out.tokenBudget = b.tokenBudget as number | null;
  }
  if (!Object.keys(out).length) throw new GoalError(400, 'Нет изменений цели');
  return out;
}

export function registerGoalRoutes(app: FastifyInstance, io: {
  read(id: string): Promise<ThreadGoal | null>;
  update(id: string, patch: GoalUpdate): Promise<ThreadGoal | null>;
  clear(id: string): Promise<void>;
}) {
  for (const method of ['GET', 'POST', 'DELETE'] as const) {
    app.route({ method, url: '/api/sessions/:id/goal', handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return reply.code(400).send({ error: 'Некорректный чат' });
      try {
        if (method === 'GET') return { goal: await io.read(id) };
        if (method === 'POST') return { goal: await io.update(id, parseGoalUpdate(req.body)) };
        await io.clear(id);
        return { goal: null };
      } catch (err) {
        return reply.code(err instanceof GoalError ? err.status : 503).send({ error: err instanceof GoalError ? err.message : 'Не удалось обновить цель Codex. Попробуйте ещё раз.' });
      }
    } });
  }
}
