import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { fmtDateTime, plural } from '../lib/format';
import { recordCodexLimits } from '../lib/store';
import { toast } from '../lib/toast';
import type { CodexLimits } from '../lib/types';

type Credits = NonNullable<CodexLimits['resetCredits']>;
type Selection = { creditId: string | null; title: string; key: string };
type Outcome = 'reset' | 'alreadyRedeemed' | 'nothingToReset' | 'noCredit';

export function CodexResetCredits({ resetCredits }: { resetCredits: Credits }) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const attemptKeys = useRef(new Map<string, string>());
  const rows = resetCredits.credits;

  useEffect(() => {
    if (!selection) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !inFlight.current) setSelection(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selection]);

  function open(creditId: string | null, title: string) {
    const id = creditId ?? '';
    let key = attemptKeys.current.get(id);
    if (!key) {
      key = crypto.randomUUID();
      attemptKeys.current.set(id, key);
    }
    setError(null);
    setSelection({ creditId, title, key });
  }

  async function useReset() {
    if (!selection || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ outcome: Outcome; limits: CodexLimits | null }>('/api/codex/reset', {
        creditId: selection.creditId,
        idempotencyKey: selection.key,
      });
      recordCodexLimits(r.limits);
      attemptKeys.current.delete(selection.creditId ?? '');
      if (r.outcome === 'reset' || r.outcome === 'alreadyRedeemed') {
        setSelection(null);
        toast('Лимиты Codex сброшены');
      } else {
        setError(r.outcome === 'nothingToReset' ? 'Сейчас нет лимита, который можно сбросить.' : 'Доступных сбросов больше нет.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось использовать сброс');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <>
    <div className="codex-resets">
      <div className="codex-resets-head">
        <h4>Доступные сбросы</h4>
        <span className="codex-resets-count">{plural(resetCredits.availableCount, 'сброс', 'сброса', 'сбросов')}</span>
      </div>
      {resetCredits.availableCount === 0 ? <p className="codex-resets-empty">Сейчас сбросов нет</p> : (
        <div className="codex-reset-list">
          {rows?.map((credit) => (
            <div className="codex-reset" key={credit.id}>
              <div className="codex-reset-title">{credit.title}</div>
              <div className="codex-reset-expiry">{credit.expiresAt ? `Действует до ${fmtDateTime(credit.expiresAt)}` : 'Без срока действия'}</div>
              <button className="btn btn-small" onClick={() => open(credit.id, credit.title)}>Использовать</button>
            </div>
          ))}
          {(!rows || rows.length === 0) && (
            <div className="codex-reset">
              <div className="codex-reset-title">Сброс лимитов Codex</div>
              <div className="codex-reset-expiry">Срок действия не указан</div>
              <button className="btn btn-small" onClick={() => open(null, 'Сброс лимитов Codex')}>Использовать</button>
            </div>
          )}
          {rows && rows.length > 0 && rows.length < resetCredits.availableCount && (
            <p className="codex-resets-empty">Ещё {plural(resetCredits.availableCount - rows.length, 'сброс', 'сброса', 'сбросов')} без подробностей</p>
          )}
        </div>
      )}
    </div>
    {selection && <div className="modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setSelection(null); }} onTouchEnd={(e) => { if (e.target === e.currentTarget && !busy) { e.preventDefault(); setSelection(null); } }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="codex-reset-title">
        <h3 className="modal-title" id="codex-reset-title">Использовать сброс?</h3>
        <p className="modal-text">{selection.title}. Codex восстановит лимиты, которые сейчас можно сбросить.</p>
        <p className="codex-reset-confirm-count">Будет использован один из {plural(resetCredits.availableCount, 'доступного сброса', 'доступных сбросов', 'доступных сбросов')}.</p>
        {error && <p className="system-note error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button className="btn" disabled={busy} onClick={() => setSelection(null)}>Отмена</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void useReset()}>{busy ? 'Использую…' : 'Да, использовать'}</button>
        </div>
      </div>
    </div>}
  </>;
}
