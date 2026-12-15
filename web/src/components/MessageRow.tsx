import { parseForkPrompt } from '../lib/shared-chat';
import { ChatImage } from './ChatImage';
import { memo, useContext, useState } from 'react';
import { copyWithToast, handleMarkdownClick } from '../lib/markdown';
import { compact, ENGINE_NAMES, fmtTime, modelLabel } from '../lib/format';
import { EngineContext } from '../lib/engine';
import { splitMessageQuotes } from '../lib/quotes';
import type { ClientItem, ToolResult } from '../lib/types';
import { CapacityBanner } from './CapacityBanner';
import { IconBrain, IconChevron, IconCopy, IconSparkle } from './icons';
import { ToolCard } from './ToolCard';
import { GeneratedImage } from './GeneratedImage';
import { StreamText } from './StreamText';
import { MarkdownContent } from './MarkdownContent';
import { ChatFiles } from './ChatFiles';

export function Markdown({ text, className = '' }: { text: string; className?: string }) {
  return <div className={`md ${className}`} onClick={handleMarkdownClick}><MarkdownContent text={text} /></div>;
}

function Thinking({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(Boolean(streaming));
  if (!text.trim()) return null;
  return (
    <div className={`thinking${open ? ' open' : ''}${streaming ? ' live' : ''}`}>
      <button className="thinking-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <IconChevron size={12} className="chev" />
        {streaming ? <span className="spinner small" /> : <IconBrain size={14} />} {streaming ? 'Размышляет' : 'Размышления'}
      </button>
      {open && (streaming ? <StreamText text={text} className="thinking-body" /> : <Markdown text={text} className="thinking-body" />)}
    </div>
  );
}

function Collapsible({ title, children, defaultOpen = false }: { title: React.ReactNode; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={`collapsible${open ? ' open' : ''}`}>
      <button className="collapsible-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <IconChevron size={12} className="chev" /> {title}
      </button>
      {open && <div className="collapsible-body">{children}</div>}
    </div>
  );
}

function LongText({ text, initiallyOpen }: { text: string; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(Boolean(initiallyOpen));
  const long = text.length > 3000 || text.split('\n').length > 40;
  if (!long || open) {
    return (
      <>
        <div className="user-text">{text}</div>
        {long && <button className="link-btn" onClick={() => setOpen(false)}>Свернуть</button>}
      </>
    );
  }
  return (
    <>
      <div className="user-text clamp">{text}</div>
      <button className="link-btn" onClick={() => setOpen(true)}>Показать полностью</button>
    </>
  );
}

function UserQuoteBlock({ text, initiallyOpen }: { text: string; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(Boolean(initiallyOpen));
  const long = text.length > 260 || text.split('\n').length > 4;
  return (
    <blockquote className="user-quote">
      <div className={`user-quote-text${long && !open ? ' clamp' : ''}`}>{text}</div>
      {long && (
        <button type="button" className="link-btn user-quote-toggle" onClick={() => setOpen((v) => !v)}>
          {open ? 'Свернуть' : 'Показать полностью'}
        </button>
      )}
    </blockquote>
  );
}

export function UserMessageText({ text, initiallyOpen }: { text: string; initiallyOpen?: boolean }) {
  const fork = parseForkPrompt(text);
  if (fork) return <>
    <details className="fork-history">
      <summary>История исходного чата · {fork.messages.length} сообщ.</summary>
      {fork.messages.map((line, i) => <p key={i}><strong>{line.role === 'user' ? 'Пользователь' : 'Агент'}</strong>{'\n'}{line.text}</p>)}
    </details>
    <LongText text={fork.request} initiallyOpen={initiallyOpen}/>
  </>;
  const { entries, body } = splitMessageQuotes(text);
  if (!entries.length) return <LongText text={text} initiallyOpen={initiallyOpen} />;
  const hasPerQuoteComments = entries.some((entry) => Boolean(entry.comment));
  return (
    <>
      <div className={`user-quotes${hasPerQuoteComments ? ' paired' : ''}`}>
        {entries.map((entry, idx) => (
          <div key={idx} className={`user-quote-item${entry.comment ? ' has-comment' : ''}`}>
            <UserQuoteBlock text={entry.quote} initiallyOpen={initiallyOpen} />
            {entry.comment ? (
              <div className="user-quote-comment">
                <LongText text={entry.comment} initiallyOpen={initiallyOpen} />
              </div>
            ) : null}
          </div>
        ))}
      </div>
      {body ? (
        <div className={hasPerQuoteComments ? 'user-quote-general' : undefined}>
          <LongText text={body} initiallyOpen={initiallyOpen} />
        </div>
      ) : null}
    </>
  );
}

export interface RowProps {
  item: ClientItem;
  prevKind?: string;
  sessionId: string;
  cwd?: string | null;
  results: Map<string, ToolResult>;
  resultsVersion: number;
  running: boolean;
  apiBase?: string;
  capacityAction?: { retryAt?: number };
  expandText?: boolean;
}

/** Claude Code's confirmation of /model: the picker under the input already shows the model. */
const MODEL_SWITCH_NOTE = /^\s*Set model to /;

export const MessageRow = memo(function MessageRow({ item, prevKind, sessionId, cwd, results, running, apiBase, capacityAction, expandText }: RowProps) {
  const engine = useContext(EngineContext);
  const base = apiBase || `/api/sessions/${sessionId}`;
  switch (item.kind) {
    case 'user':
    case 'queued': {
      if (item.output !== undefined) {
        if (MODEL_SWITCH_NOTE.test(item.output)) return null;
        return (
          <div className="row">
            <pre className="cmd-output">{item.output || '(нет вывода)'}</pre>
          </div>
        );
      }
      if (item.text && /^\[Request interrupted by user/.test(item.text.trim())) {
        return (
          <div className="row">
            <div className="interrupted-note">Прервано</div>
          </div>
        );
      }
      if (item.command) {
        return (
          <div className="row row-user">
            <div className="cmd-chip">
              {item.command.name === '!' ? '!' : '/'}
              {item.command.name === '!' ? '' : item.command.name}
              {item.command.args ? ` ${item.command.args}` : ''}
            </div>
          </div>
        );
      }
      return (
        <div className="row row-user">
          <div className="user-col">
            <div className="user-bubble">
              {item.images?.length ? (
                <div className="user-images">
                  {item.images.map((img) => {
                    const [uuid, block] = img.ref.split(':');
                    const src = `${base}/image/${encodeURIComponent(uuid)}/${block}`;
                    return <ChatImage key={img.ref} src={src} alt="Вложение" />;
                  })}
                </div>
              ) : null}
              <ChatFiles files={item.files} sessionId={sessionId} />
              {item.text ? <UserMessageText text={item.text} initiallyOpen={expandText} /> : null}
              {item.ts && <div className="row-time">{fmtTime(Date.parse(item.ts))}</div>}
            </div>
            {item.text ? (
              <div className="msg-actions">
                <button
                  className="icon-btn tiny"
                  title="Копировать"
                  aria-label="Копировать сообщение"
                  onClick={() => copyWithToast(item.text || '', 'Скопировано', 1500)}
                >
                  <IconCopy size={13} />
                </button>
              </div>
            ) : null}
          </div>
        </div>
      );
    }
    case 'assistant': {
      const first = prevKind !== 'assistant';
      const blocks = item.blocks || [];
      if (!blocks.some((b) => b.type !== 'thinking' || b.text)) return <div className="row-empty" />;
      return (
        <div className={`row row-assistant${first ? ' first' : ''}`} data-message-id={item.uuid}>
          {first && (
            <div className="assistant-head">
              <span className="avatar"><IconSparkle size={12} /></span>
              <span>{ENGINE_NAMES[engine]}</span>
              {item.model && !item.synthetic && <span className="muted">{modelLabel(item.model)}{item.effort ? ` · ${item.effort}` : ''}</span>}
            </div>
          )}
          {blocks.map((b, k) => {
            if (b.type === 'text') {
              return item.apiError ? (
                <div key={k} className="api-error">{b.text}</div>
              ) : item.synthetic ? (
                <Markdown key={k} text={b.text || ''} className="synthetic" />
              ) : item.streaming ? (
                <StreamText key={k} text={b.text || ''} />
              ) : (
                <Markdown key={k} text={b.text || ''} />
              );
            }
            if (b.type === 'thinking') return <Thinking key={k} text={b.text || ''} streaming={item.streaming} />;
            if (b.type === 'image') return <GeneratedImage key={b.id || k} result={b.id ? results.get(b.id) : undefined} sessionId={sessionId} running={running} apiBase={base} />;
            if (b.type === 'tool_use') {
              return (
                <ToolCard
                  key={b.id || k}
                  block={b}
                  result={b.id ? results.get(b.id) : undefined}
                  sessionId={sessionId}
                  itemUuid={item.uuid}
                  cwd={cwd}
                  running={running}
                  streaming={item.streaming}
                  apiBase={base}
                />
              );
            }
            return null;
          })}
        </div>
      );
    }
    case 'system': {
      if (item.subtype === 'compact_boundary') {
        return (
          <div className="row divider">
            <span>
              Контекст сжат{item.trigger === 'auto' ? ' автоматически' : ''}
              {item.preTokens && item.postTokens
                ? ` · ${compact(item.preTokens)} → ${compact(item.postTokens)} токенов`
                : item.preTokens
                  ? ` · было ${compact(item.preTokens)} токенов`
                  : ''}
            </span>
          </div>
        );
      }
      if (item.subtype === 'turn_cut_off') {
        return (
          <div className="row">
            <div className="interrupted-note">Ответ оборвался: процесс Claude остановился, не договорив</div>
          </div>
        );
      }
      if (item.subtype === 'task_notification') {
        return (
          <div className="row">
            <div className="task-note">{item.text}</div>
          </div>
        );
      }
      if (item.subtype === 'local_command') {
        if (MODEL_SWITCH_NOTE.test(item.text || '')) return null;
        return (
          <div className="row">
            <pre className="cmd-output">{item.text || '(нет вывода)'}</pre>
          </div>
        );
      }
      return (
        <div className="row">
          {item.subtype === 'capacity_error'
            ? <CapacityBanner text={item.text || 'Модель временно занята.'} sessionId={sessionId} canContinue={Boolean(capacityAction)} retryAt={capacityAction?.retryAt} turnId={item.msgId} />
            : <div className={`system-note ${item.level === 'error' || item.subtype === 'api_error' ? 'error' : ''}`}>{item.text || item.subtype}</div>}
        </div>
      );
    }
    case 'compact':
      return (
        <div className="row">
          <Collapsible title="Сводка предыдущего контекста">
            <Markdown text={item.text || ''} />
          </Collapsible>
        </div>
      );
    default:
      return null;
  }
});
