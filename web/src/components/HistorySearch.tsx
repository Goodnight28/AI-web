import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { navigate, useRoute } from '../lib/router';
import type { Engine } from '../lib/types';
import { projectPath, useTeamSpace } from './TeamSpace';
import { IconChevron } from './icons';

export interface HistoryMatch {
  sessionId: string;
  snippet: string;
  highlight?: number;
  offset?: number;
  messageId?: string;
  title?: string;
  engine?: Engine;
}

interface Page {
  matches: HistoryMatch[];
  truncated: boolean;
  nextCursor?: string;
}
interface Results { key: string; result?: Page; error?: string; pendingMore?: boolean }

export const matchKey = (m: HistoryMatch) => m.sessionId + ':' + (m.offset ?? m.messageId ?? '');

function useSearch() {
  const { active, project } = useTeamSpace();
  // A local result can open a locally owned team chat. Never forward its query
  // just because navigation changed the active tab.
  const [scope, setScope] = useState<string>();
  const [query, setQuery] = useState('');
  const [whole, setWhole] = useState(false);
  const [page, setPage] = useState<Results>();
  const controller = useRef<AbortController | null>(null);
  const searchText = query.trim().replace(/\s+/gu, ' ');
  const team = scope !== undefined && scope !== 'local';
  const searching = scope !== undefined && (!team || scope === project?.projectKey);
  const key = JSON.stringify([scope, searchText, whole]);
  const current = page?.key === key ? page : undefined;
  const route = useRoute();

  function closeSearch() {
    setScope(undefined);
    setQuery('');
    setPage(undefined);
  }
  useEffect(() => {
    if (scope && !searching) closeSearch();
  }, [scope, searching]);

  const load = useCallback(async (cursor?: string) => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setPage(old => cursor ? { ...old, key, pendingMore: true, error: undefined } : undefined);
    try {
      const params = new URLSearchParams({ q: searchText, ...(cursor ? { cursor } : {}), ...(whole ? { whole: '1' } : {}) });
      const result = team
        ? await api.post<Page>(projectPath, { action: 'search', projectKey: scope, q: searchText, whole, cursor }, request.signal)
        : await api.get<Page>(`/api/sessions/search?${params}`, request.signal);
      if (request.signal.aborted) return;
      setPage(old => {
        if (!cursor || !old?.result || old.key !== key) return { key, result };
        const seen = new Set(old.result.matches.map(matchKey));
        const matches = old.result.matches.concat(result.matches.filter(m => !seen.has(matchKey(m))));
        return { key, result: { ...result, matches } };
      });
    } catch (e) {
      if (!request.signal.aborted) setPage(old => ({ ...old, key, pendingMore: false, error: (e as Error).message }));
    }
  }, [key, scope, searchText, whole, team]);

  useEffect(() => {
    if (!searching || searchText.length < 2) return;
    const timer = window.setTimeout(() => void load(), 150);
    return () => { window.clearTimeout(timer); controller.current?.abort(); };
  }, [searching, searchText, load]);

  function openMatch(match: HistoryMatch) {
    if (team) {
      if (!project?.chats.some(c => c.id === match.sessionId)) return;
      navigate('/team?' + new URLSearchParams({ chat: match.sessionId, ...(match.messageId ? { line: match.messageId } : {}) }));
    } else {
      const params = match.messageId ? '?' + new URLSearchParams({ message: match.messageId, ...(match.engine ? { engine: match.engine } : {}) }) : '';
      navigate('/s/' + match.sessionId + params);
    }
  }

  const matches = current?.result?.matches ?? [];
  const selected = matches.findIndex(m => !!m.messageId && (team
    ? route.name === 'team' && route.chat === m.sessionId && route.line === m.messageId
    : route.name === 'session' && route.id === m.sessionId && route.message === m.messageId));
  const searchMore = () => { if (!current?.pendingMore) void load(current?.result?.nextCursor); };
  return { query, setQuery, searchText, whole, setWhole, searching, team, current, selected, matches, searchMore, openMatch,
    start: () => setScope(active ? project?.projectKey : 'local'), closeSearch };
}

const Search = createContext<ReturnType<typeof useSearch> | null>(null);
export const useHistorySearch = () => useContext(Search)!;

export function HistorySearchProvider({ children }: { children: ReactNode }) {
  const search = useSearch();
  return <Search.Provider value={search}>{children}</Search.Provider>;
}

export function SearchSteps() {
  const { matches, selected, openMatch, current, searchMore } = useHistorySearch();
  if (selected < 0) return <span>Результат поиска</span>;
  const more = !!current?.result?.nextCursor;
  const next = matches[selected + 1];
  return <div className="search-steps">
    <button className="icon-btn" aria-label="Предыдущее совпадение" disabled={!selected} onClick={() => openMatch(matches[selected - 1])}><IconChevron size={16}/></button>
    <span>{selected + 1} / {matches.length}{more && '+'}</span>
    <button className="icon-btn" aria-label={next ? 'Следующее совпадение' : 'Загрузить ещё'} disabled={!next && (!more || current?.pendingMore)}
      onClick={() => next ? openMatch(next) : searchMore()}><IconChevron size={16}/></button>
  </div>;
}

// Highlight rendered text without modifying React or Markdown nodes.
export function useSearchTarget(ready: boolean) {
  const target = useRef<HTMLDivElement>(null);
  const { searchText, selected, whole } = useHistorySearch();
  useLayoutEffect(() => {
    const root = target.current;
    if (!root || !ready) return;
    root.scrollIntoView({ block: 'start' });
    if (selected < 0 || !searchText || !CSS.highlights || typeof Highlight === 'undefined') return;
    const literal = searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    const pattern = new RegExp(whole ? `(?<![\\p{L}\\p{N}\\p{M}_])${literal}(?![\\p{L}\\p{N}\\p{M}_])` : literal, 'giu');
    const ranges = new Highlight();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && ranges.size < 500; node = walker.nextNode()) {
      for (const match of (node.textContent ?? '').matchAll(pattern)) {
        const range = new Range();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        ranges.add(range);
        if (ranges.size === 500) break;
      }
    }
    CSS.highlights.set('chat-search', ranges);
    const first = ranges.values().next().value;
    const body = root.closest('.page-body');
    if (first instanceof Range && body) {
      const delta = first.getBoundingClientRect().top - body.getBoundingClientRect().top;
      if (delta > body.clientHeight * 0.7) body.scrollTop += delta - body.clientHeight / 3;
    }
    return () => { CSS.highlights.delete('chat-search'); };
  }, [ready, selected, searchText, whole]);
  return target;
}
