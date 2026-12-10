import { useSyncExternalStore } from 'react';

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error' | 'ok';
  /** playing its exit animation */
  leaving?: boolean;
}

const LEAVE_MS = 180;

let toasts: Toast[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function toast(text: string, kind: Toast['kind'] = 'info', ms = 3500) {
  const t = { id: ++seq, text, kind };
  toasts = [...toasts, t].slice(-4);
  emit();
  setTimeout(() => dismissToast(t.id), ms);
}

export function dismissToast(id: number) {
  if (!toasts.some((x) => x.id === id && !x.leaving)) return;
  toasts = toasts.map((x) => (x.id === id ? { ...x, leaving: true } : x));
  emit();
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== id);
    emit();
  }, LEAVE_MS);
}

export function useToasts() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => toasts,
  );
}

/** One-shot hand-offs between views (new chat → chat view). */
export const handoff: {
  newChatCwd?: string;
  newChatMac?: boolean;
  pending?: { sessionId: string; uuid: string; text: string; images: string[]; files: { name: string }[] };
} = {};
