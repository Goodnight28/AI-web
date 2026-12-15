import type { SessionItem } from './types';

/** The user's sidebar order: groups by working directory ('' = no folder) or TEAM_GROUP_KEY, chat ids per group. */
export interface SidebarOrder {
  groups: string[];
  chats: Record<string, string[]>;
}

/** Where a dragged row lands: next to the row with this key. */
export interface DropTarget {
  key: string;
  after: boolean;
}

export const TEAM_GROUP_KEY = 'team:';
export const TEAM_REPO_PREFIX = 'team-repo:';
export const NO_REPO_LABEL = 'Без репозитория';

export const teamRepoGroupKey = (repoId: string) => `${TEAM_REPO_PREFIX}${repoId}`;

/** Key of the direct container holding `s` (for drag-reordering chats within their folder or team repository). */
export const groupKey = (s: SessionItem) =>
  s.teamChat ? teamRepoGroupKey(s.teamRepo?.id || '') : (s.cwd || '');

export interface TeamRepoGroup {
  key: string;
  repoId: string;
  name: string;
  list: SessionItem[];
}

export type SidebarGroup =
  | { kind: 'folder'; cwd: string; list: SessionItem[] }
  | { kind: 'team'; key: string; name: string; list: SessionItem[]; repos: TeamRepoGroup[] };

/**
 * Items in the saved order. Ones not placed yet are new: they go on top, the latest created first.
 * `created` must not change over an item's life, or unplaced items would shuffle.
 */
export function arrange<T>(items: T[], saved: string[] | undefined, key: (t: T) => string, created: (t: T) => number): T[] {
  const pos = new Map(saved?.map((k, i) => [k, i]));
  return [...items].sort((a, b) => {
    const pa = pos.get(key(a));
    const pb = pos.get(key(b));
    if (pa === undefined && pb === undefined) return created(b) - created(a);
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    return pa - pb;
  });
}

/** Every chat by group, both tabs, groups and chats in the user's order. Team chats are grouped under one team node by repository. */
export function arrangeSessions(sessions: Iterable<SessionItem>, order: SidebarOrder): SidebarGroup[] {
  const folders = new Map<string, SessionItem[]>();
  const teamChats: SessionItem[] = [];
  for (const s of sessions) {
    if (s.teamChat) {
      teamChats.push(s);
      continue;
    }
    const cwd = s.cwd || '';
    const list = folders.get(cwd);
    if (list) list.push(s);
    else folders.set(cwd, [s]);
  }
  // A new folder is placed by its first chat: a later chat in it must not lift it again.
  const first = new Map<string, number>([...folders].map(([cwd, list]) => [cwd, Math.min(...list.map((s) => s.createdAt))]));
  const topKeys = [...folders.keys()];
  if (teamChats.length) {
    topKeys.push(TEAM_GROUP_KEY);
    first.set(TEAM_GROUP_KEY, Math.min(...teamChats.map((s) => s.createdAt)));
  }

  return arrange(topKeys, order.groups, (k) => k, (k) => first.get(k)!).map((key): SidebarGroup => {
    if (key !== TEAM_GROUP_KEY) {
      return {
        kind: 'folder',
        cwd: key,
        list: arrange(folders.get(key)!, order.chats[key], (s) => s.id, (s) => s.createdAt),
      };
    }
    const teamName = teamChats.find((s) => s.teamName?.trim())?.teamName?.trim() || 'Команда';
    const buckets = new Map<string, { name: string; list: SessionItem[] }>();
    for (const s of teamChats) {
      const repoId = s.teamRepo?.id || '';
      const repoName = s.teamRepo?.name?.trim() || '';
      const bucket = buckets.get(repoId);
      if (bucket) {
        if (!bucket.name && repoName) bucket.name = repoName;
        bucket.list.push(s);
      } else {
        buckets.set(repoId, { name: repoName, list: [s] });
      }
    }
    const repos: TeamRepoGroup[] = [...buckets.entries()]
      .map(([repoId, bucket]) => {
        const repoKey = teamRepoGroupKey(repoId);
        return {
          key: repoKey,
          repoId,
          name: repoId ? bucket.name || 'Репозиторий' : NO_REPO_LABEL,
          list: arrange(bucket.list, order.chats[repoKey], (s) => s.id, (s) => s.createdAt),
        };
      })
      .sort((a, b) => {
        if (!a.repoId && b.repoId) return 1;
        if (a.repoId && !b.repoId) return -1;
        return a.name.localeCompare(b.name, 'ru');
      });
    return {
      kind: 'team',
      key: TEAM_GROUP_KEY,
      name: teamName,
      list: repos.flatMap((r) => r.list),
      repos,
    };
  });
}

/** `keys` with `key` moved next to `target`. */
export function moveKey(keys: string[], key: string, target: DropTarget): string[] {
  const out = keys.filter((k) => k !== key);
  const i = out.indexOf(target.key);
  if (i < 0) return keys;
  out.splice(target.after ? i + 1 : i, 0, key);
  return out;
}
