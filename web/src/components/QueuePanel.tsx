import { useState } from 'react';
import { quotePreviewLine, splitMessageQuotes } from '../lib/quotes';
import type { InflightMessage } from '../lib/types';
import { IconEdit, IconReply, IconX } from './icons';

/** Messages waiting for the turn to end. Idle with a queue means Stop paused it. */
export function QueuePanel({
  items,
  running,
  onNow,
  onEdit,
  onCancel,
  onClear,
}: {
  items: InflightMessage[];
  running: boolean;
  onNow: (uuid: string) => Promise<void>;
  onEdit?: (item: InflightMessage) => Promise<void>;
  onCancel: (uuid: string) => Promise<void>;
  onClear?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!items.length) return null;

  async function act(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="queue-panel">
      <div className="queue-head">
        <span>{running ? 'В очереди — уйдёт после ответа' : 'Очередь приостановлена'}</span>
        {onClear && (items.length > 1 || !running) && (
          <button
            type="button"
            className="link-btn queue-clear"
            disabled={busy !== null}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void act('clear', onClear)}
          >
            Очистить
          </button>
        )}
      </div>
      {items.map((m) => {
        const { entries, quotes, body } = m.text ? splitMessageQuotes(m.text) : { entries: [], quotes: [], body: '' };
        const firstComment = entries.find((e) => e.comment)?.comment || '';
        const mainText = quotes.length ? (body || firstComment) : m.text;
        const canEdit = Boolean(onEdit && m.text && !m.files?.length && !m.images);
        return (
          <div key={m.uuid} className="queue-item">
            <span className="queue-text">
              {quotes.length > 0 && (
                <span className="queue-quote">
                  <IconReply size={12} />
                  <span>
                    {quotePreviewLine(quotes[0], 60)}
                    {quotes.length > 1 ? ` (+${quotes.length - 1})` : ''}
                  </span>
                </span>
              )}
              {mainText || (!quotes.length && !m.files?.length && '(без текста)')}
              {m.files?.length ? <span className="muted"> {(mainText || quotes.length > 0) && '· '}{m.files.map((file) => file.name).join(', ')}</span> : null}
              {m.images > 0 && <span className="muted"> · {m.images} изобр.</span>}
            </span>
            <button
              type="button"
              className="link-btn"
              disabled={busy !== null}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void act(m.uuid, () => onNow(m.uuid))}
              title={running ? 'Сразу скорректировать работу агента' : 'Отправить сообщение и продолжить очередь'}
            >
              {running ? 'Сейчас' : 'Отправить'}
            </button>
            {canEdit && (
              <button
                type="button"
                className="icon-btn tiny"
                disabled={busy !== null}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void act(m.uuid, () => onEdit!(m))}
                aria-label="Вернуть в поле ввода"
                title="Вернуть в поле ввода"
              >
                <IconEdit size={12} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn tiny"
              disabled={busy !== null}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void act(m.uuid, () => onCancel(m.uuid))}
              aria-label="Убрать из очереди"
              title="Убрать из очереди"
            >
              <IconX size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
