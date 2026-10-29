import { api } from './api';
import { baseName } from './format';
import { navigate } from './router';
import { getState, setTerminals } from './store';
import { toast } from './toast';
import type { TerminalItem } from './types';

export function terminalTitle(t: Pick<TerminalItem, 'title' | 'cwd'>, home?: string): string {
  if (t.title) return t.title;
  if (!t.cwd) return 'Терминал';
  return t.cwd === home ? '~' : baseName(t.cwd);
}

export async function openTerminal(cwd?: string) {
  try {
    const { id } = await api.post<{ id: string }>('/api/terminals', { cwd });
    navigate(`/t/${id}`);
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

/** An empty title goes back to the folder name. */
export async function renameTerminal(id: string, title: string) {
  try {
    await api.post(`/api/terminals/${id}/rename`, { title });
    setTerminals(getState().terminals.map((t) => (t.id === id ? { ...t, title: title.trim() } : t)));
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

/** Kills the shell and everything running in it; asks first if a program is running. */
export async function closeTerminal(t: TerminalItem) {
  if (t.command && !window.confirm(`В терминале работает ${t.command}. Закрыть его?`)) return;
  try {
    await api.post(`/api/terminals/${t.id}/close`);
  } catch (err) {
    toast((err as Error).message, 'error');
    return;
  }
  const list = getState().terminals;
  const i = list.findIndex((x) => x.id === t.id);
  const rest = list.filter((x) => x.id !== t.id);
  setTerminals(rest);
  if (location.pathname === `/t/${t.id}`) {
    const next = rest[i] || rest[i - 1];
    navigate(next ? `/t/${next.id}` : '/', true);
  }
}
