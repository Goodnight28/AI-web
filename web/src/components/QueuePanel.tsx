import { useState } from 'react';
import type { InflightMessage } from '../lib/types';
import { IconX } from './icons';

/** Messages waiting for the turn to end. Idle with a queue means Stop paused it. */
export function QueuePanel({
  items,
  running,
  onNow,
  onCancel,
}: {
  items: InflightMessage[];
  running: boolean;
  onNow: (uuid: string) => Promise<void>;
  onCancel: (uuid: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!items.length) return null;

  async function act(uuid: string, fn: (uuid: string) => Promise<void>) {
    setBusy(uuid);
    try {
      await fn(uuid);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="queue-panel">
      <div className="queue-head">{running ? 'В очереди — уйдёт после ответа' : 'Очередь приостановлена'}</div>
      {items.map((m) => (
        <div key={m.uuid} className="queue-item">
          <span className="queue-text">
            {m.text || (!m.files?.length && '(без текста)')}
            {m.files?.length ? <span className="muted"> {m.text && '· '}{m.files.map((file) => file.name).join(', ')}</span> : null}
            {m.images > 0 && <span className="muted"> · {m.images} изобр.</span>}
          </span>
          <button className="link-btn" disabled={busy === m.uuid} onClick={() => void act(m.uuid, onNow)}>
            {running ? 'Сейчас' : 'Отправить'}
          </button>
          <button className="icon-btn tiny" disabled={busy === m.uuid} onClick={() => void act(m.uuid, onCancel)} aria-label="Убрать из очереди" title="Убрать из очереди">
            <IconX size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
