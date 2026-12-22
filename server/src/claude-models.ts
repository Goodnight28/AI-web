import type { ModelInfo, Settings } from '@anthropic-ai/claude-agent-sdk';
import { hasUserModelPicker } from './usage.ts';

// Let Claude Code resolve aliases, enforce model restrictions and supply capabilities.
// The SDK omits a pinned row when the built-in Opus entry already covers that ID.
export function claudeSdkSettings(fast?: boolean): Settings | undefined {
  const settings: Settings = {};
  if (!hasUserModelPicker()) {
    settings.modelPicker = { options: [
      { model: 'claude-opus-5-6', label: 'Opus 5.6', description: 'Claude Opus 5.6' },
      { model: 'claude-opus-5-5', label: 'Opus 5.5', description: 'Claude Opus 5.5' },
    ] };
  }
  if (fast !== undefined) settings.fastMode = fast;
  return Object.keys(settings).length ? settings : undefined;
}

// Older installations may still resolve the Haiku alias to 4.5.
const HAIKU_5_5 = {
  value: 'claude-haiku-5-5',
  resolvedModel: 'claude-haiku-5-5',
  displayName: 'Haiku 5.5',
  description: 'Haiku 5.5 · Fastest for quick answers',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  supportsAdaptiveThinking: true,
  supportsAutoMode: true,
  supportsThinkingOff: false,
} satisfies ModelInfo & { supportsThinkingOff: boolean };

// Preserve the alias for chats that already use it. A new selection of a
// version-labelled row should keep that version even after a CLI update.
export function claudeModels(models: ModelInfo[]): (ModelInfo & { pickerValue?: string })[] {
  if (!models.length || hasUserModelPicker()) return models;
  const result = models.map((model) => {
    const version = /^claude-opus-(\d+)-(\d+)$/.exec(model.resolvedModel ?? '');
    if (model.value !== 'opus' || model.displayName !== 'Opus' || !version) return model;
    return { ...model, pickerValue: model.resolvedModel, displayName: `Opus ${version[1]}.${version[2]}` };
  });
  if (!result.some(m => m.resolvedModel === HAIKU_5_5.value || m.value === HAIKU_5_5.value)) result.push(HAIKU_5_5);
  return result;
}
