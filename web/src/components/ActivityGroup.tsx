import { memo, useContext } from 'react';
import { ENGINE_NAMES, modelLabel, plural } from '../lib/format';
import { EngineContext } from '../lib/engine';

import type { ClientItem, ToolResult } from '../lib/types';
import { IconChevron, IconSparkle } from './icons';
import { MessageRow } from './MessageRow';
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

function summarize(items: ClientItem[], results: Map<string, ToolResult>) {
  let thinking = false;
  let errors = 0;
  const counts = new Array(CATEGORIES.length).fill(0);
  for (const it of items) {
    for (const b of it.blocks || []) {
      if (b.type === 'thinking' && b.text?.trim()) thinking = true;
      else if (b.type === 'tool_use' && b.name) {
        counts[CATEGORIES.findIndex((c) => c.match(b.name!))]++;
        const r = b.id ? results.get(b.id) : undefined;
        if (r?.isError) errors++;
      }
    }
  }
  const parts = CATEGORIES.map((c, k) => (counts[k] ? plural(counts[k], ...c.forms) : '')).filter(Boolean);
  if (thinking) parts.unshift(parts.length ? 'Размышления' : 'Размышлял');
  return { text: parts.join(' · '), errors };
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
  const { text, errors } = summarize(items, results);
  const modelItem = items.find((i) => i.model);
  return (
    <div className={`row row-assistant activity${showHead ? ' first' : ''}${open ? ' open' : ''}`}>
      {showHead && (
        <div className="assistant-head">
          <span className="avatar"><IconSparkle size={12} /></span>
          <span>{ENGINE_NAMES[engine]}</span>
          {modelItem?.model && <span className="muted">{modelLabel(modelItem.model)}{modelItem.effort ? ` · ${modelItem.effort}` : ''}</span>}
        </div>
      )}
      <button className="activity-head" onClick={onToggle} aria-expanded={open}>
        <IconChevron size={12} className="chev" />
        <span className="activity-text ellipsis">{text}</span>
        {errors > 0 && <span className="activity-errors">{plural(errors, 'ошибка', 'ошибки', 'ошибок')}</span>}
      </button>
      {open && (
        <div className="activity-body">
          {items.map((it) => (
            <MessageRow
              key={`${it.uuid}:${it.seq}`}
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
