export interface GoalPatch { objective?: string; status?: 'active' | 'paused'; tokenBudget?: number | null }

export function goalStatusLabel(status: string): string {
  return ({ active: 'В работе', paused: 'На паузе', blocked: 'Нужно вмешательство', usageLimited: 'Лимит использования', budgetLimited: 'Бюджет исчерпан', complete: 'Завершена' } as Record<string, string>)[status] || status;
}

/** Editing text must not silently resume the goal or clear its existing budget. */
export function goalPatch(objective: string, budget: string, current: { objective: string; tokenBudget: number | null } | null): GoalPatch {
  objective = objective.trim();
  if (!objective || objective.length > 16_000) throw new Error('Введите цель (до 16 000 символов)');
  const value = budget.trim() ? Number(budget) : null;
  if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) throw new Error('Бюджет должен быть положительным целым числом');
  const patch: GoalPatch = {};
  if (objective !== current?.objective) patch.objective = objective;
  if (value !== (current?.tokenBudget ?? null)) patch.tokenBudget = value;
  if (!current) patch.status = 'active';
  return patch;
}
