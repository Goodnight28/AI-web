import { createContext } from 'react';
import type { Engine, ModelInfo, SessionSettings } from './types';

/** Engine of the chat on screen: rows far below ChatView need only its name. */
export const EngineContext = createContext<Engine>('claude');

export function findModel(models: ModelInfo[], value?: string) {
  if (!value) return undefined;
  return models.find((m) => m.value === value) || models.find((m) => m.resolvedModel === value && m.value !== 'default');
}

/** The model a picker shows: `resolved` is the model of the last answer, so right after a switch it is still the old one — the choice wins. */
export function pickModel(models: ModelInfo[], model?: string, resolved?: string): ModelInfo | undefined {
  return (model && model !== 'default' ? findModel(models, model) : undefined) || findModel(models, resolved) || findModel(models, model);
}


/** Codex can have no effort at all; an empty list must clear a choice from the previous model. */
export function settingsForModel(models: ModelInfo[], model: string, current: SessionSettings): SessionSettings {
  const info = models.find((m) => m.value === model);
  return { model, effort: current.effort && info?.supportedEffortLevels?.includes(current.effort) ? current.effort : undefined, fast: Boolean(current.fast && info?.supportsFastMode) };
}

/** Local /effort uses the same model as the picker, with Codex's own default if none is selected. */
export function effortLevelsFor(engine: Engine, models: ModelInfo[], model?: string, resolved?: string, claude: string[] = []): string[] {
  if (engine === 'claude') return claude;
  const info = pickModel(models, model, resolved) || models.find((m) => m.isDefault) || models[0];
  return info?.supportedEffortLevels ?? [];
}
