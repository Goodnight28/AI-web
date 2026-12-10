import { memo, useContext } from 'react';
import { displayItemKey } from '../lib/chatDisplay';
import { ENGINE_NAMES, modelLabel, plural } from '../lib/format';
import { EngineContext } from '../lib/engine';

import type { ClientItem, ToolResult } from '../lib/types';
import { IconChevron, IconSparkle } from './icons';
import { MessageRow } from './MessageRow';
import { toolSummary } from './ToolCard';
export { buildRows } from '../lib/chatRows';

const CATEGORIES: { match: (name: string) => boolean; forms: [string, string, string] }[] = [
  { match: (n) => n === 'Bash' || n === 'BashOutput', forms: ['команда', 'команды', 'команд'] },
  { match: (n) => n === 'Read', forms: ['чтение', 'чтения', 'чтений'] },
  { match: (n) => ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(n), forms: ['правка', 'правки', 'правок'] },
  { match: (n) => n === 'Grep' || n === 'Glob', forms: ['поиск', 'поиска', 'поисков'] },
  { match: (n) => n === 'WebFetch' || n === 'WebSearch', forms: ['веб-запрос', 'веб-запроса', 'веб-запросов'] },
  { match: (n) => n === 'Task' || n === 'Agent', forms: ['агент', 'агента', 'агентов'] },
  { match: () => true, forms: ['действие', 'действия', 'действий'] },
];

function isGroupLive(items: ClientItem[], results: Map<string, ToolResult>, running: boolean): boolean {
  if (!running) return false;
  for (const it of items) {
    if (it.streaming) return true;
    for (const b of it.blocks || []) {
      if (b.type === 'tool_use' && b.status !== 'completed' && b.status !== 'failed' && (!b.id || !results.has(b.id))) {
        return true;
      }
    }
  }
  return false;
}

function summarize(items: ClientItem[], results: Map<string, ToolResult>, live: boolean) {
  let thinking = false;
  let errors = 0;
  const counts = new Array(CATEGORIES.length).fill(0);
  for (const it of items) {
    for (const b of it.blocks || []) {
      if (b.type === 'thinking' && b.text?.trim()) thinking = true;
      else if (b.type === 'tool_use' && b.name) {
        counts[CATEGORIES.findIndex((c) => c.match(b.name!))]++;
        const r = b.id ? results.get(b.id) : undefined;
        if (r?.isError || (!r && b.status === 'failed')) errors++;
      }
    }
  }
  const parts = CATEGORIES.map((c, k) => (counts[k] ? plural(counts[k], ...c.forms) : '')).filter(Boolean);
  if (thinking) parts.unshift(parts.length ? 'Размышления' : live ? 'Размышляет' : 'Размышлял');
  return { text: parts.join(' · '), errors };
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i]
      .replace(/^[\s>#*-]+/, '')
      .replace(/\*\*|__|`/g, '')
      .trim();
    if (cleaned) return cleaned;
  }
  return '';
}

function livePreview(items: ClientItem[], results: Map<string, ToolResult>, cwd?: string | null): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    const blocks = it.blocks || [];
    for (let k = blocks.length - 1; k >= 0; k--) {
      const b = blocks[k];
      if (b.type === 'tool_use' && b.status !== 'completed' && b.status !== 'failed' && (!b.id || !results.has(b.id))) {
        const s = toolSummary(b.name || '', b.input, cwd);
        if (s.detail) return `${s.label}: ${s.detail}`;
        const out = b.liveOutput ? lastNonEmptyLine(b.liveOutput) : '';
        return out ? `${s.label}: ${out}` : s.label;
      }
      if (it.streaming && b.type === 'thinking' && b.text?.trim()) {
        return lastNonEmptyLine(b.text);
      }
    }
  }
  return '';
}

interface Props {
  items: ClientItem[];
  showHead: boolean;
  open: boolean;
  onToggle: () => void;
  sessionId: string;
  cwd?: string | null;
  results: Map<string, ToolResult>;
  resultsVersion: number;
  running: boolean;
}

function ActivityGroupImpl({ items, showHead, open, onToggle, sessionId, cwd, results, resultsVersion, running }: Props) {
  const engine = useContext(EngineContext);
  const live = isGroupLive(items, results, running);
  const { text, errors } = summarize(items, results, live);
  const current = live && !open ? livePreview(items, results, cwd) : '';
  const modelItem = items.find((i) => i.model);
  return (
    <div className={`row row-assistant activity${showHead ? ' first' : ''}${open ? ' open' : ''}${live ? ' live' : ''}`}>
      {showHead && (
        <div className="assistant-head">
          <span className="avatar"><IconSparkle size={12} /></span>
          <span>{ENGINE_NAMES[engine]}</span>
          {modelItem?.model && <span className="muted">{modelLabel(modelItem.model)}{modelItem.effort ? ` · ${modelItem.effort}` : ''}</span>}
        </div>
      )}
      <button className="activity-head" onClick={onToggle} aria-expanded={open}>
        <IconChevron size={12} className="chev" />
        {live && <span className="spinner small" />}
        <span className="activity-text ellipsis">{text}</span>
        {current && <span className="activity-current ellipsis">{current}</span>}
        {errors > 0 && <span className="activity-errors">{plural(errors, 'ошибка', 'ошибки', 'ошибок')}</span>}
      </button>
      {open && (
        <div className="activity-body">
          {items.map((it) => (
            <MessageRow
              key={displayItemKey(it)}
              item={it}
              prevKind="assistant"
              sessionId={sessionId}
              cwd={cwd}
              results={results}
              resultsVersion={resultsVersion}
              running={running}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export const ActivityGroup = memo(
  ActivityGroupImpl,
  (a, b) =>
    a.showHead === b.showHead &&
    a.open === b.open &&
    a.running === b.running &&
    a.resultsVersion === b.resultsVersion &&
    a.cwd === b.cwd &&
    a.items.length === b.items.length &&
    a.items.every((x, i) => x === b.items[i]),
);
