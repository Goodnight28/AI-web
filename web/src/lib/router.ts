import { useSyncExternalStore } from 'react';
import type { Engine } from './types';
import { openDesktopSettings } from './desktop';

export type Route =
  | { name: 'home' }
  | { name: 'new'; from?: string }
  | { name: 'session'; id: string; tab?: 'changes' | 'browser'; message?: string; engine?: Engine }
  | { name: 'terminal'; id: string }
  | { name: 'files'; path: string | null; line?: number }
  | { name: 'schedules' }
  | { name: 'schedule'; id: string | null }
  | { name: 'usage'; engine: 'claude' | 'codex' }
  | { name: 'team'; creating?: boolean; from?: string; chat?: string; line?: string; repo?: string; add?: boolean }
  | { name: 'system' }
  | { name: 'browser' }
  | { name: 'settings' };

function parse(path: string, search = ''): Route {
  const m = /^\/s\/([0-9a-f-]{36})\/?$/.exec(path);
  if (m) {
    const params = new URLSearchParams(search);
    const message = params.get('message');
    const engine = params.get('engine');
    return {
      name: 'session', id: m[1],
      ...(message && message.length <= 512 ? { message } : {}),
      ...(engine === 'claude' || engine === 'codex' || engine === 'gemini' ? { engine } : {}),
    };
  }
  const chatTab = /^\/s\/([0-9a-f-]{36})\/(changes|browser)\/?$/.exec(path);
  if (chatTab) return { name: 'session', id: chatTab[1], tab: chatTab[2] === 'browser' ? 'browser' : 'changes' };
  const t = /^\/t\/([A-Za-z0-9_-]{1,64})\/?$/.exec(path);
  if (t) return { name: 'terminal', id: t[1] };
  if (path === '/files' || path.startsWith('/files/')) {
    // /files → the last folder; /files/home/dev → /home/dev; /files/ → /
    let p: string | null = null;
    try {
      p = path === '/files' ? null : '/' + path.slice('/files/'.length).split('/').map(decodeURIComponent).join('/');
    } catch {
      /* malformed escape */
    }
    if (p && p.length > 1) p = p.replace(/\/+$/, '');
    const line = Number(new URLSearchParams(search).get('line')) || undefined;
    return { name: 'files', path: p, line };
  }
  if (path === '/new') {
    const from = new URLSearchParams(search).get('from');
    return from && /^[a-f0-9-]{36}$/.test(from) ? { name: 'new', from } : { name: 'new' };
  }
  if (path === '/schedules' || path === '/schedules/') return { name: 'schedules' };
  if (path === '/schedules/new') return { name: 'schedule', id: null };
  const sch = /^\/schedules\/([0-9a-f-]{36})\/?$/.exec(path);
  if (sch) return { name: 'schedule', id: sch[1] };
  if (path === '/usage' || path === '/usage/') return { name: 'usage', engine: 'claude' };
  if (path === '/usage/codex' || path === '/usage/codex/') return { name: 'usage', engine: 'codex' };
  if (path === '/team/new' || path === '/team') {
    const params = new URLSearchParams(search);
    const id = (key: string) => /^[\da-f-]{36}$/.test(params.get(key) || '') ? params.get(key)! : undefined;
    return { name: 'team', creating: path === '/team/new', from: id('from'), chat: id('chat'), line: /^\d{1,4}$/.test(params.get('line') || '') ? params.get('line')! : undefined, repo: id('repo'), add: params.get('add') === '1' };
  }
  if (path === '/system') return { name: 'system' };
  if (path === '/settings') return { name: 'settings' };
  if (path === '/browser' || path === '/browser/') return { name: 'browser' };
  return { name: 'home' };
}

const here = () => location.pathname + location.search;
let current = parse(location.pathname, location.search);
let currentUrl = here();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/** Asked before leaving the page in the app (unsaved edits); false keeps the user here. */
let leaveGuard: (() => boolean) | null = null;
export function setLeaveGuard(fn: (() => boolean) | null) {
  leaveGuard = fn;
}

window.addEventListener('popstate', () => {
  if (leaveGuard && !leaveGuard()) {
    // the browser already moved: put the page we stayed on back
    history.pushState(null, '', currentUrl);
    return;
  }
  current = parse(location.pathname, location.search);
  currentUrl = here();
  notify();
});

const samePageListeners = new Set<() => void>();
/** Runs when the app is asked to go to the page it is already on (the mobile menu closes on it). */
export function onSamePage(fn: () => void) {
  samePageListeners.add(fn);
  return () => {
    samePageListeners.delete(fn);
  };
}

/** `state` rides in history.state: survives reloads and back/forward, stays out of the URL. */
export function navigate(path: string, replace = false, state: unknown = null) {
  if (openDesktopSettings(path)) return;
  if (path === here() && state === null) {
    samePageListeners.forEach((fn) => fn());
    return;
  }
  if (leaveGuard && !leaveGuard()) return;
  if (replace) history.replaceState(state, '', path);
  else history.pushState(state, '', path);
  const u = new URL(path, location.origin);
  current = parse(u.pathname, u.search);
  currentUrl = here();
  notify();
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
