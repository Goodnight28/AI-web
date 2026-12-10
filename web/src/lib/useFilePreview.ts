import { useCallback, useEffect, useState } from 'react';
import { setFilePreviewHandler } from './files';
import {
  closePreviewTab,
  EMPTY_PREVIEW,
  openPreviewTab,
  type OpenFileOptions,
  type PreviewState,
} from './filePreview';

export function useChatFilePreview(resetKey: string) {
  const [state, setState] = useState<PreviewState>(EMPTY_PREVIEW);

  useEffect(() => {
    setState(EMPTY_PREVIEW);
  }, [resetKey]);

  const open = useCallback((path: string, opts: OpenFileOptions = {}) => {
    setState((prev) => openPreviewTab(prev, path, opts));
  }, []);

  const select = useCallback((path: string) => {
    setState((prev) => (prev.active === path ? prev : { ...prev, active: path }));
  }, []);

  const closeTab = useCallback((path: string) => {
    setState((prev) => closePreviewTab(prev, path));
  }, []);

  const close = useCallback(() => {
    setState(EMPTY_PREVIEW);
  }, []);

  useEffect(() => setFilePreviewHandler(open), [open]);

  const active = state.active ? state.tabs.find((t) => t.path === state.active) || null : null;
  return { tabs: state.tabs, active, open, select, closeTab, close };
}
