import type { SessionSummary } from './transcripts.ts';
import type { Engine } from './engine.ts';
import { mergeSessions } from './codex/catalog.ts';

export interface LiveInfo {
  pid: number;
  entrypoint?: string;
}

export interface TeamChatRepo {
  id: string;
  name: string;
}

export type ListItem = SessionSummary & {
  engine: Engine;
  archived: boolean;
  live: LiveInfo | null;
  teamChat?: boolean;
  teamName?: string;
  teamRepo?: TeamChatRepo;
};

/** Чат известен Codex-каталогу -> 'codex'; явная запись в состоянии главнее. */
export function engineFor(engines: Record<string, Engine>, id: string, inCodexCatalog: boolean): Engine {
  return engines[id] ?? (inCodexCatalog ? 'codex' : 'claude');
}

/** Общий список сайдбара: оба движка, новые сверху. `liveOf` — только для Claude (внешние процессы CLI). */
export function buildListItems(
  claude: SessionSummary[],
  codex: SessionSummary[],
  archived: Record<string, number>,
  liveOf: (id: string) => LiveInfo | null,
): ListItem[] {
  return mergeSessions(
    claude.map((s): ListItem => ({ ...s, engine: 'claude', archived: Boolean(archived[s.id]), live: liveOf(s.id) })),
    codex.map((s): ListItem => ({ ...s, engine: 'codex', archived: Boolean(archived[s.id]), live: null })),
  );
}

/** Разница с прошлой отправкой: изменившиеся и пропавшие записи. */
export function diffItems(lastSent: Map<string, string>, items: ListItem[]) {
  const next = new Map<string, string>();
  const upserts: ListItem[] = [];
  for (const it of items) {
    const json = JSON.stringify(it);
    next.set(it.id, json);
    if (lastSent.get(it.id) !== json) upserts.push(it);
  }
  const removed = [...lastSent.keys()].filter((id) => !next.has(id));
  return { next, upserts, removed };
}
