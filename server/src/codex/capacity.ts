export const CAPACITY_MESSAGE = 'Selected model is at capacity. Please try a different model.';
export const CAPACITY_CONTINUE = '[Автоматическое продолжение после перегрузки модели] Продолжи выполнение текущей задачи с места остановки, учитывая уже выполненные действия и их результаты.';

export function isCapacityError(error: any): boolean {
  // An explicit different error code wins over a matching human-readable message.
  return error?.codexErrorInfo === 'serverOverloaded'
    || (error?.codexErrorInfo == null && error?.message?.trim() === CAPACITY_MESSAGE);
}

/** Also recognize service messages saved before they were hidden from the web history. */
export function isCapacityContinuation(content: any): boolean {
  return Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' && content[0].text === CAPACITY_CONTINUE;
}
import type { AppServer } from './appserver.ts';


/** Check the actual latest turn, including successful turns that produced no visible items. */
export async function savedCapacityTurnId(server: Pick<AppServer, 'request'>, threadId: string): Promise<string | undefined> {
  const result = await server.request<any>('thread/read', { threadId, includeTurns: true });
  const turn = result?.thread?.turns?.at(-1);
  return turn?.status === 'failed' && isCapacityError(turn.error) ? turn.id : undefined;
}
