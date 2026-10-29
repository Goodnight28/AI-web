export function contextLevel(tokens: number | undefined, window: number | undefined, defaultWindow?: number): 'ok' | 'warn' | 'crit' {
  if (!window || window <= 0) return 'ok';
  const used = tokens ?? 0;
  if (used / window >= 0.8) return 'crit';
  // Расширенное окно определяется по реальному окну чата: переключатель меняет только новые чаты.
  const extended = defaultWindow !== undefined && defaultWindow > 0 && window > defaultWindow;
  const warn = extended ? used > defaultWindow : used / window >= 0.5;
  return warn ? 'warn' : 'ok';
}

export function compactDisabledReason({ hasHistory, running, compacting }: { hasHistory: boolean; running: boolean; compacting: boolean }): string | undefined {
  if (compacting) return 'Сжимаю контекст';
  if (running) return 'Дождитесь завершения ответа';
  if (!hasHistory) return 'Пока нечего сжимать';
  return undefined;
}
