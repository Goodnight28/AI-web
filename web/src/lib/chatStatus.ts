import type { Activity } from './types';

export type ChatIndicator = 'waiting' | 'running' | 'replied' | null;

export const CHAT_INDICATOR_LABELS: Record<Exclude<ChatIndicator, null>, string> = {
  waiting: 'Требуется ваше действие',
  running: 'Идёт работа агента',
  replied: 'Получен ответ',
};

/** Status dot for a local session (personal chat or own team chat). Priority: waiting > running > replied. */
export function localChatIndicator(
  act: Activity[string] | undefined,
  computerPendingCount: number,
  seenAt: number,
  active: boolean,
): ChatIndicator {
  if (computerPendingCount > 0 || (act && (act.status === 'requires_action' || act.pending > 0))) {
    return 'waiting';
  }
  if (act && (act.status === 'running' || act.status === 'starting')) {
    return 'running';
  }
  if (!active && act?.repliedAt && act.repliedAt > seenAt) {
    return 'replied';
  }
  return null;
}

/** Status dot for a team chat: uses live local runner state for own chats, or unread update marker for teammates' chats. */
export function teamChatIndicator(
  chat: { id: string; localId?: string; updated: number },
  opts: {
    activity: Activity;
    computerPending: Record<string, { length: number } | undefined>;
    seen: Record<string, number>;
    teamBaseline: number;
    active: boolean;
  },
): ChatIndicator {
  if (chat.localId) {
    return localChatIndicator(
      opts.activity[chat.localId],
      opts.computerPending[chat.localId]?.length ?? 0,
      opts.seen[chat.localId] ?? 0,
      opts.active,
    );
  }
  if (opts.active) return null;
  const seenAt = opts.seen[`team:${chat.id}`] ?? opts.teamBaseline;
  return chat.updated > seenAt ? 'replied' : null;
}
