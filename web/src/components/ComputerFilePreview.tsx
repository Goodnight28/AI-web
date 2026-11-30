import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { getState } from '../lib/store';
import { Modal } from './Modal';

interface Preview { path: string; computerId?: string; computerName?: string; line?: number; content?: string; totalLines?: number; error?: string }
export function ComputerFilePreview({ sessionId }: { sessionId: string }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const sequence = useRef(0);
  const close = () => { sequence.current++; setPreview(null); };
  useEffect(() => {
    let active = true;
    const open = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.sessionId !== sessionId || typeof detail.path !== 'string') return;
      const binding = getState().sessions.get(sessionId)?.computer;
      const computerId = detail.computerId ?? binding?.fileComputerId ?? binding?.computerId;
      const computerName = getState().computers.find((computer) => computer.id === computerId)?.name;
      const snapshot = { ...detail, computerId, computerName };
      const request = ++sequence.current;
      setPreview(snapshot);
      const query = new URLSearchParams({ path: detail.path, ...(computerId ? { computerId } : {}) });
      void api.get<Preview>(`/api/sessions/${sessionId}/computer/file?${query}`).then((result) => {
        if (active && request === sequence.current) setPreview({ ...snapshot, ...result });
      }).catch((error: Error) => { if (active && request === sequence.current) setPreview({ ...snapshot, error: error.message }); });
    };
    window.addEventListener('computer-file', open);
    return () => { active = false; window.removeEventListener('computer-file', open); };
  }, [sessionId]);
  if (!preview) return null;
  return <Modal title={(preview.computerName ? preview.computerName + ' · ' : '') + preview.path} wide onClose={close}>
    {preview.error ? <p role="alert">{preview.error}</p> : preview.content === undefined ? <p>Читаем файл с компьютера…</p> : <>
      <pre className="computer-file-preview">{preview.content}</pre>
      {preview.totalLines && preview.totalLines > 2000 ? <p className="muted">Показаны первые 2000 строк. Полный файл можно прочитать в чате.</p> : null}
    </>}
    <button className="btn" onClick={close}>Закрыть</button>
  </Modal>;
}
