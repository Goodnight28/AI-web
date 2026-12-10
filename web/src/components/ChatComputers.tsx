import { useId, useState } from 'react';
import type { ComputerBindingView } from '../../../server/src/computer/protocol.ts';
import { api } from '../lib/api';
import { computerSelection, type ComputerSelection } from '../lib/computers';
import { patchSession, useStore } from '../lib/store';
import { ComputerPicker } from './ComputerPicker';
import { Modal } from './Modal';

export function ChatComputers({ id }: { id: string }) {
  const computer = useStore((state) => state.sessions.get(id)?.computer);
  const available = useStore((state) => state.computers);
  const controlId = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ComputerSelection>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!computer) return null;
  const selection = computerSelection(computer);
  const name = (computerId: string) => {
    const current = available.find((item) => item.id === computerId);
    return (current?.name ?? computer.targets?.find((target) => target.computerId === computerId)?.name ?? computer.name) + (current && (!current.online || current.disabled) ? ' · не в сети' : '');
  };
  async function save(value: ComputerSelection, expectedRevision: number, close = false) {
    setBusy(true); setError('');
    try {
      const result = await api.post<{ computer: ComputerBindingView }>(`/api/sessions/${id}/computer`, { ...value, revision: expectedRevision });
      patchSession(id, { computer: result.computer, ...(result.computer.workspace === 'vps' ? {} : { cwd: result.computer.cwd }) });
      if (close) setOpen(false);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return <>
    <div className="chat-computers" role="group" aria-label="Где выполнять действия">
      {computer.workspace === 'vps' ? <span className="computer-picker-hint">Файлы и команды на VPS</span> : <>
        <label htmlFor={`${controlId}-commands`}>Команды на<select id={`${controlId}-commands`} disabled={busy} value={selection.primaryComputerId} onChange={(event) => void save({ ...selection, primaryComputerId: event.target.value }, computer.revision ?? 0)}>{selection.targets.map((target) => <option key={target.computerId} value={target.computerId}>{name(target.computerId)}</option>)}</select></label>
        <label htmlFor={`${controlId}-files`}>Файлы на<select id={`${controlId}-files`} disabled={busy} value={selection.fileComputerId} title={selection.targets.find((target) => target.computerId === selection.fileComputerId)?.cwd} onChange={(event) => void save({ ...selection, fileComputerId: event.target.value }, computer.revision ?? 0)}>{selection.targets.map((target) => <option key={target.computerId} value={target.computerId}>{name(target.computerId)}</option>)}</select></label>
      </>}
      <button type="button" className="btn btn-small" disabled={busy} onClick={() => { setDraft(computerSelection(computer)); setRevision(computer.revision ?? 0); setError(''); setOpen(true); }}>{computer.workspace === 'vps' ? 'Компьютеры для MCP' : 'Компьютеры'} ({selection.targets.length})</button>
      {error && !open && <span className="chat-computers-error" role="alert">{error}</span>}
    </div>
    {open && <Modal title="Компьютеры этого чата" onClose={() => { if (!busy) setOpen(false); }} dismissible={!busy}>
      <ComputerPicker value={draft} onChange={setDraft} allowServer={false} />
      {error && <p className="chat-computers-error" role="alert">{error}</p>}
      <div className="computer-modal-actions"><button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>Отмена</button><button type="button" className="btn btn-primary" disabled={busy || !draft || JSON.stringify(draft) === JSON.stringify(selection)} onClick={() => draft && void save(draft, revision, true)}>{busy ? 'Сохраняем…' : 'Сохранить'}</button></div>
    </Modal>}
  </>;
}
