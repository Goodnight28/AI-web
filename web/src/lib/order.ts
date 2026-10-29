import type { SessionItem } from './types';

/** The user's sidebar order: groups by working directory ('' = no folder), chat ids per group. */
export interface SidebarOrder {
  groups: string[];
  chats: Record<string, string[]>;
}

/** Where a dragged row lands: next to the row with this key. */
export interface DropTarget {
  key: string;
  after: boolean;
}

export const groupKey = (s: SessionItem) => s.cwd || '';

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

/** Every chat by group, both tabs, groups and chats in the user's order. */
export function arrangeSessions(sessions: Iterable<SessionItem>, order: SidebarOrder): { cwd: string; list: SessionItem[] }[] {
  const groups = new Map<string, SessionItem[]>();
  for (const s of sessions) {
    const list = groups.get(groupKey(s));
    if (list) list.push(s);
    else groups.set(groupKey(s), [s]);
  }
  // A new folder is placed by its first chat: a later chat in it must not lift it again.
  const first = new Map([...groups].map(([cwd, list]) => [cwd, Math.min(...list.map((s) => s.createdAt))]));
  return arrange([...groups.keys()], order.groups, (k) => k, (k) => first.get(k)!).map((cwd) => ({
    cwd,
    list: arrange(groups.get(cwd)!, order.chats[cwd], (s) => s.id, (s) => s.createdAt),
  }));
}

/** `keys` with `key` moved next to `target`. */
export function moveKey(keys: string[], key: string, target: DropTarget): string[] {
  const out = keys.filter((k) => k !== key);
  const i = out.indexOf(target.key);
  if (i < 0) return keys;
  out.splice(target.after ? i + 1 : i, 0, key);
  return out;
}
