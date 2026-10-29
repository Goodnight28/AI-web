import { useState, useSyncExternalStore, type SetStateAction } from 'react';

const drafts = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();

export function readDraft(key?: string): string {
  if (!key) return '';
  if (drafts.has(key)) return drafts.get(key)!;
  try { return localStorage.getItem(key) || ''; }
  catch { return ''; }
}

export function writeDraft(key: string | undefined, text: string) {
  if (!key) return;
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
    drafts.delete(key);
  } catch { drafts.set(key, text); } // Storage may be unavailable or full.
  listeners.get(key)?.forEach(notify => notify());
}

if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key) listeners.get(event.key)?.forEach(notify => notify());
  else listeners.forEach(subs => subs.forEach(notify => notify()));
});

function subscribe(key: string | undefined, notify: () => void) {
  if (!key) return () => {};
  let subs = listeners.get(key);
  if (!subs) listeners.set(key, subs = new Set());
  subs.add(notify);
  return () => {
    subs.delete(notify);
    if (!subs.size) listeners.delete(key);
  };
}

/** A remounted input and a finishing voice request share the same current draft. */
export function useDraft(key?: string) {
  const [local, setLocal] = useState('');
  const stored = useSyncExternalStore(notify => subscribe(key, notify), () => readDraft(key));
  function setText(value: SetStateAction<string>) {
    if (!key) { setLocal(value); return; }
    writeDraft(key, typeof value === 'function' ? value(readDraft(key)) : value);
  }
  return [key ? stored : local, setText] as const;
}
