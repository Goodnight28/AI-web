import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Modal } from './Modal';

interface Preview { path: string; line?: number; content?: string; totalLines?: number; error?: string }
export function ComputerFilePreview({ sessionId }: { sessionId: string }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const open = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.sessionId !== sessionId) return;
      const request = ++sequence;
      setPreview({ path: detail.path, line: detail.line });
      void api.get<{ content: string; totalLines: number }>(`/api/sessions/${sessionId}/computer/file?path=${encodeURIComponent(detail.path)}`).then((result) => {
        if (active && request === sequence) setPreview({ ...detail, ...result });
      }).catch((error: Error) => { if (active && request === sequence) setPreview({ ...detail, error: error.message }); });
    };
    window.addEventListener('computer-file', open);
    return () => { active = false; window.removeEventListener('computer-file', open); };
  }, [sessionId]);
  if (!preview) return null;
  return <Modal title={preview.path} wide onClose={() => setPreview(null)}>
    {preview.error ? <p role="alert">{preview.error}</p> : preview.content === undefined ? <p>Читаем файл с компьютера…</p> : <>
      <pre className="computer-file-preview">{preview.content}</pre>
      {preview.totalLines && preview.totalLines > 2000 ? <p className="muted">Показаны первые 2000 строк. Полный файл можно прочитать в чате.</p> : null}
    </>}
    <button className="btn" onClick={() => setPreview(null)}>Закрыть</button>
  </Modal>;
}
