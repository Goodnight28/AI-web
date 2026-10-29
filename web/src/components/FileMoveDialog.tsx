import { useState } from 'react';
import { fileBatch, nameOf, parentOf, type FileOperationResult } from '../lib/files';
import { plural } from '../lib/format';
import { FolderPicker } from './FolderPicker';

export function FileOperationErrors({ results }: { results: FileOperationResult[] }) {
  const failed = results.filter((r) => !r.ok);
  if (!failed.length) return null;
  return (
    <div className="fp-error files-operation-errors" role="alert">
      {failed.slice(0, 3).map((r) => <div key={r.path}>«{nameOf(r.path)}»: {r.error || 'Не удалось выполнить действие'}</div>)}
      {failed.length > 3 && <div>И ещё {plural(failed.length - 3, 'элемент', 'элемента', 'элементов')}</div>}
    </div>
  );
}

/** Dialog content; the caller owns the shared modal and disables dismissal while busy. */
export function FileMoveDialog({ paths, folder, onClose, onMoved, onBusy }: {
  paths: string[];
  folder: string;
  onClose: () => void;
  onMoved: (results: FileOperationResult[]) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [destination, setDestination] = useState(folder);
  const [remaining, setRemaining] = useState(paths);
  const [results, setResults] = useState<FileOperationResult[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(true);
  const invalid = remaining.some((p) => destination === p || destination.startsWith(p + '/')) || remaining.every((p) => parentOf(p) === destination);

  async function move() {
    if (busy || browsing || invalid) return;
    setBusy(true);
    onBusy(true);
    setError('');
    try {
      const r = await fileBatch('move', remaining, destination);
      setResults(r);
      setRemaining(r.filter((r) => !r.ok).map((r) => r.path));
      onMoved(r);
      if (r.every((r) => r.ok)) onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  return (
    <>
      <p className="modal-text">Выберите папку для {plural(remaining.length, 'элемента', 'элементов', 'элементов')}.</p>
      <fieldset className="files-move-picker" disabled={busy}>
        <FolderPicker value={destination} onPick={(p) => { setDestination(p); setResults([]); setError(''); }} onLoadingChange={setBrowsing} />
      </fieldset>
      <div className="files-move-path">{destination}</div>
      <FileOperationErrors results={results} />
      {error && <div className="fp-error" role="alert">{error}</div>}
      <div className="modal-actions">
        <button className="btn" disabled={busy} onClick={onClose}>Отмена</button>
        <button className="btn btn-primary" disabled={busy || browsing || invalid || !remaining.length} onClick={() => void move()}>
          {busy ? 'Перенос…' : 'Перенести сюда'}
        </button>
      </div>
    </>
  );
}
