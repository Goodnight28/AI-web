import { useEffect, useState } from 'react';
import { api } from './api';
import type { ModelInfo } from './types';

const noModels: ModelInfo[] = [];

export function useMacModels(enabled: boolean) {
  const [result, setResult] = useState<{ models: ModelInfo[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setResult(undefined);
    if (!enabled) return;
    const controller = new AbortController();
    api.get<{ models: ModelInfo[] }>('/api/codex/mac', controller.signal)
      .then((value) => { if (!controller.signal.aborted) setResult(value); })
      .catch((error: Error) => { if (!controller.signal.aborted) setResult({ models: noModels, error: error.message }); });
    return () => controller.abort();
  }, [enabled, attempt]);
  return {
    models: result?.models ?? noModels,
    pending: enabled && !result,
    error: result?.error,
    retry: () => { setResult(undefined); setAttempt((n) => n + 1); },
  };
}
