import { useId, useState } from 'react';
import type { ComputerBindingView } from '../../../server/src/computer/protocol.ts';
import { api } from '../lib/api';
import { canTransfer, computerSelection, needsMacGrant, type ComputerSelection } from '../lib/computers';
import { patchSession, useStore } from '../lib/store';
import { ComputerPicker } from './ComputerPicker';
import { ComputerTransfer } from './ComputerTransfer';
import { Modal } from './Modal';

async function saveSelection(id: string, value: ComputerSelection, revision: number) {
  const { computer } = await api.post<{ computer: ComputerBindingView }>(`/api/sessions/${id}/computer`, { ...value, revision });
  patchSession(id, { computer, ...(computer.workspace === 'vps' ? {} : { cwd: computer.cwd }) });
}

export function ComputerAccessModal({ id, computer, onClose }: {
  id: string; computer?: ComputerBindingView; onClose: () => void;
}) {
  const [initial] = useState(() => computer && computerSelection(computer));
  const [revision] = useState(computer?.revision ?? 0);
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const unchanged = JSON.stringify(draft) === JSON.stringify(initial);
  const missing = needsMacGrant(draft, initial);
  async function save() {
    if (!draft || busy || missing || unchanged) return;
    setBusy(true); setError('');
    try {
      await saveSelection(id, draft, revision);
      onClose();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return <Modal title={computer ? 'Компьютеры этого чата' : 'Подключить Mac'} onClose={onClose} dismissible={!busy}>
    <ComputerPicker value={draft} onChange={(next) => { if (!busy) { setDraft(next); setError(''); } }}
      allowServer={!computer} vpsOnly={!initial || initial.workspace === 'vps'} />
    {missing && <p className="computer-picker-hint">Для каждого нового Mac выберите доступ к папке или MCP.</p>}
    {error && <p className="chat-computers-error" role="alert">{error}</p>}
    <div className="modal-actions">
      <button type="button" className="btn" disabled={busy} onClick={onClose}>Отмена</button>
      <button type="button" className="btn btn-primary" disabled={busy || !draft || missing || unchanged} onClick={() => void save()}>
        {busy ? 'Сохраняем…' : computer ? 'Сохранить' : 'Подключить'}
      </button>
    </div>
  </Modal>;
}

const accessNames = { read: 'чтение', write: 'чтение и запись', commands: 'файлы и команды' };

export function ChatComputers({ id }: { id: string }) {
  const computer = useStore((state) => state.sessions.get(id)?.computer);
  const cwd = useStore((state) => state.sessions.get(id)?.cwd);
  const available = useStore((state) => state.computers);
  const controlId = useId();
  const [open, setOpen] = useState(false);
  const [transfer, setTransfer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!computer) return null;
  const selection = computerSelection(computer);
  const active = selection.targets.filter((target) => target.access || target.mcpIds.length);
  const hasTransfer = active.some((target) => canTransfer(target, available.find((item) => item.id === target.computerId)));
  const name = (computerId: string) => {
    const current = available.find((item) => item.id === computerId);
    return (current?.name ?? computer.targets?.find((target) => target.computerId === computerId)?.name ?? computer.name) + (current && (!current.online || current.disabled) ? ' · не в сети' : '');
  };
  async function save(value: ComputerSelection, expectedRevision: number) {
    setBusy(true); setError('');
    try {
      await saveSelection(id, value, expectedRevision);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return <>
    <div className="chat-computers" role="group" aria-label="Где выполнять действия">
      {computer.workspace === 'vps' ? <>
        <div className="chat-computers-status">
          <strong>По умолчанию — VPS</strong>
          {active.length > 0 ? <span className="ellipsis" title={active.map((target) => [name(target.computerId), target.cwd].filter(Boolean).join(' · ')).join('\n')}>
            {active.map((target) => name(target.computerId) + ' · ' + (target.access ? accessNames[target.access] : 'только MCP')).join(', ')}
          </span> : <span>Доступ к Mac отозван</span>}
        </div>
        {active.some((target) => target.access) && <button type="button" className="btn btn-small" disabled={!hasTransfer || !cwd}
          title={hasTransfer ? 'Скопировать файл между Mac и VPS' : 'Проверьте подключение Mac и разрешённую папку в Connect'}
          onClick={() => setTransfer(true)}>Передать файл</button>}
      </> : <>
        <label htmlFor={`${controlId}-commands`}>Команды на<select id={`${controlId}-commands`} disabled={busy} value={selection.primaryComputerId} onChange={(event) => void save({ ...selection, primaryComputerId: event.target.value }, computer.revision ?? 0)}>{selection.targets.map((target) => <option key={target.computerId} value={target.computerId}>{name(target.computerId)}</option>)}</select></label>
        <label htmlFor={`${controlId}-files`}>Файлы на<select id={`${controlId}-files`} disabled={busy} value={selection.fileComputerId} title={selection.targets.find((target) => target.computerId === selection.fileComputerId)?.cwd} onChange={(event) => void save({ ...selection, fileComputerId: event.target.value }, computer.revision ?? 0)}>{selection.targets.map((target) => <option key={target.computerId} value={target.computerId}>{name(target.computerId)}</option>)}</select></label>
      </>}
      <button type="button" className="btn btn-small" disabled={busy} onClick={() => { setError(''); setOpen(true); }}>
        {computer.workspace === 'vps' ? 'Доступ к Mac' : `Компьютеры (${selection.targets.length})`}
      </button>
      {error && !open && <span className="chat-computers-error" role="alert">{error}</span>}
    </div>
    {open && <ComputerAccessModal id={id} computer={computer} onClose={() => setOpen(false)} />}
    {transfer && <ComputerTransfer id={id} computer={computer} cwd={cwd} onClose={() => setTransfer(false)} />}
  </>;
}
