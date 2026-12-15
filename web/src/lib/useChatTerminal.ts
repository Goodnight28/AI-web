import { useCallback, useEffect, useState } from 'react';
import { getState } from './store';
import { terminalCommandTitle } from './terminalCommands';
import { closeTerminal, createTerminal, setChatTerminalHandler } from './terminals';

export interface ChatTerminalTab {
  id: string;
  title: string;
  command: string;
}

interface State {
  tabs: ChatTerminalTab[];
  activeId: string | null;
  minimized: boolean;
}

const EMPTY: State = { tabs: [], activeId: null, minimized: false };

export function useChatTerminal(resetKey: string, cwd?: string) {
  const [state, setState] = useState<State>(EMPTY);

  useEffect(() => {
    setState(EMPTY);
  }, [resetKey]);

  const runCommand = useCallback(
    async (command: string) => {
      const title = terminalCommandTitle(command);
      const id = await createTerminal({ cwd, command, title });
      if (!id) return;
      setState((prev) => {
        const exists = prev.tabs.some((t) => t.id === id);
        const tabs = exists ? prev.tabs : [...prev.tabs, { id, title, command }];
        return { tabs, activeId: id, minimized: false };
      });
    },
    [cwd],
  );

  useEffect(() => setChatTerminalHandler(runCommand), [runCommand]);

  const select = useCallback((id: string) => {
    setState((prev) => ({ ...prev, activeId: id, minimized: false }));
  }, []);

  const dismissTab = useCallback((id: string) => {
    setState((prev) => {
      const idx = prev.tabs.findIndex((t) => t.id === id);
      if (idx < 0) return prev;
      const tabs = prev.tabs.filter((t) => t.id !== id);
      const activeId = prev.activeId === id ? (tabs[idx]?.id ?? tabs[idx - 1]?.id ?? null) : prev.activeId;
      return { tabs, activeId, minimized: tabs.length ? prev.minimized : false };
    });
  }, []);

  const killTab = useCallback(async (id: string) => {
    const existing = getState().terminals.find((t) => t.id === id);
    await closeTerminal(existing ?? { id, title: '', cwd: '', command: '', createdAt: 0 });
    // Only drop the tab if the user confirmed and the terminal was actually closed.
    if (getState().terminals.some((t) => t.id === id)) return;
    setState((prev) => {
      const idx = prev.tabs.findIndex((t) => t.id === id);
      if (idx < 0) return prev;
      const tabs = prev.tabs.filter((t) => t.id !== id);
      const activeId = prev.activeId === id ? (tabs[idx]?.id ?? tabs[idx - 1]?.id ?? null) : prev.activeId;
      return { tabs, activeId, minimized: tabs.length ? prev.minimized : false };
    });
  }, []);

  const toggleMinimized = useCallback(() => {
    setState((prev) => ({ ...prev, minimized: !prev.minimized }));
  }, []);

  const closeAll = useCallback(() => {
    setState(EMPTY);
  }, []);

  const active = state.activeId ? state.tabs.find((t) => t.id === state.activeId) ?? null : null;

  return {
    tabs: state.tabs,
    active,
    minimized: state.minimized,
    runCommand,
    select,
    dismissTab,
    killTab,
    toggleMinimized,
    closeAll,
  };
}
