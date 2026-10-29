import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { toLocalTime } from '../lib/store';
import { toast } from '../lib/toast';

export function CapacityBanner({ text, sessionId, canContinue = false, retryAt, turnId }: {
  text: string;
  sessionId: string;
  canContinue?: boolean;
  retryAt?: number;
  turnId?: string;
}) {
  const [, tick] = useState(0);
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  useEffect(() => {
    if (!canContinue || retryAt === undefined) return;
    const timer = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, [canContinue, retryAt]);

  async function continueNow() {
    if (submitting.current) return;
    submitting.current = true;
    setSending(true);
    try {
      await api.post(`/api/sessions/${sessionId}/send`, { capacityRetry: true, turnId });
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  const seconds = retryAt === undefined ? undefined : Math.max(0, Math.ceil((toLocalTime(retryAt) - Date.now()) / 1000));
  return (
    <div className="capacity-banner">
      <div className="system-note error">{text}</div>
      {canContinue && turnId && <div className="capacity-banner-actions">
        <button className="btn btn-small" disabled={sending} onClick={continueNow} title="Продолжить сейчас">
          {sending ? 'Продолжаю…' : seconds === undefined ? 'Продолжить' : `Продолжить ${seconds} с.`}
        </button>
      </div>}
    </div>
  );
}
