import { useState, type FormEvent } from 'react';
import type { ComputerBindingView } from '../../../server/src/computer/protocol.ts';
import { api } from '../lib/api';
import { canTransfer, computerSelection } from '../lib/computers';
import { bytes } from '../lib/format';
import { useStore } from '../lib/store';
import { Modal } from './Modal';

type Direction = 'to_mac' | 'to_vps';
type Result = { bytes: number; sha256: string };

export function ComputerTransfer({ id, computer, cwd, onClose }: {
  id: string; computer: ComputerBindingView; cwd?: string | null; onClose: () => void;
}) {
  const available = useStore((state) => state.computers);
  const mac = (computerId: string) => available.find((item) => item.id === computerId);
  // Keep the Mac, folder and grant revision the user saw, even when another tab edits the chat.
  const [initial] = useState(() => ({
    cwd, revision: computer.revision ?? 0,
    targets: computerSelection(computer).targets.filter((target) => canTransfer(target, mac(target.computerId))),
  }));
  const [computerId, setComputerId] = useState(initial.targets[0]?.computerId);
  const [direction, setDirection] = useState<Direction>('to_vps');
  const [source, setSource] = useState('');
  const [destination, setDestination] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const target = initial.targets.find((item) => item.computerId === computerId);
  const toMac = direction === 'to_mac';
  const writable = target && canTransfer(target, mac(computerId), 'to_mac');
  const changed = initial.revision !== (computer.revision ?? 0) || initial.cwd !== cwd;
  const unavailable = !target || !canTransfer(target, mac(computerId));
  const canSend = !busy && !changed && !unavailable && (!toMac || writable) && Boolean(source.trim() && destination.trim());

  function reset(next: Direction) {
    setDirection(next); setSource(''); setDestination(''); setError('');
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    setBusy(true); setError('');
    try {
      setResult(await api.post<Result>(`/api/sessions/${id}/computer/transfer`, {
        computerId, direction, revision: initial.revision, expectedVpsCwd: initial.cwd,
        vpsPath: toMac ? source : destination, macPath: toMac ? destination : source,
      }));
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  function pathField(from: boolean) {
    const onMac = from !== toMac;
    return <label className="field">
      <span>{from ? 'Исходный файл' : 'Новый файл'} на {onMac ? 'Mac' : 'VPS'}</span>
      <span className="computer-transfer-path">{onMac ? target?.cwd : initial.cwd}</span>
      <input required disabled={busy} autoCapitalize="none" autoCorrect="off" spellCheck={false}
        placeholder={from ? 'reports/summary.pdf' : 'summary.pdf'}
        value={from ? source : destination}
        onChange={(event) => { (from ? setSource : setDestination)(event.target.value); setError(''); }} />
    </label>;
  }
  return <Modal title="Передать файл" onClose={onClose} dismissible={!busy}>
    {result ? <>
      <p className="modal-text" role="status">Файл скопирован на {toMac ? mac(computerId)?.name ?? 'Mac' : 'VPS'} · {bytes(result.bytes)}</p>
      <span className="computer-transfer-path">{destination}</span>
      <details className="computer-transfer-checksum"><summary>SHA-256</summary><code>{result.sha256}</code></details>
      <div className="modal-actions"><button className="btn btn-primary" onClick={onClose}>Готово</button></div>
    </> : <form className="modal-form computer-transfer" onSubmit={(event) => void send(event)}>
      {initial.targets.length > 1 ? <label className="field">Компьютер
        <select disabled={busy} value={computerId} onChange={(event) => { setComputerId(event.target.value); reset('to_vps'); }}>
          {initial.targets.map((item) => <option key={item.computerId} value={item.computerId} disabled={!canTransfer(item, mac(item.computerId))}>
            {mac(item.computerId)?.name ?? item.computerId}
          </option>)}
        </select>
      </label> : <strong>{mac(computerId)?.name ?? computerId}</strong>}
      <div className="seg" role="group" aria-label="Направление копирования">
        <button type="button" className={!toMac ? 'on' : ''} aria-pressed={!toMac} disabled={busy} onClick={() => toMac && reset('to_vps')}>Mac → VPS</button>
        <button type="button" className={toMac ? 'on' : ''} aria-pressed={toMac} disabled={busy || !writable} onClick={() => !toMac && reset('to_mac')}>VPS → Mac</button>
      </div>
      {target?.access === 'read' && <p className="computer-picker-hint">На Mac разрешено только чтение.</p>}
      {pathField(true)}
      {pathField(false)}
      <p className="computer-picker-hint">Укажите пути с именами файлов. Папка назначения должна существовать. До 512 МиБ, без замены существующего файла. Можно также попросить о передаче в чате.</p>
      {(changed || unavailable || error) && <p role="alert" className="chat-computers-error">
        {changed ? 'Папка или права изменились. Откройте форму заново.' : unavailable ? 'Mac или выбранная папка недоступны.' : error}
      </p>}
      <div className="modal-actions wrap">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Отмена</button>
        <button className="btn btn-primary" type="submit" disabled={!canSend}>
          {busy ? 'Копируем…' : toMac ? 'Скопировать на Mac' : 'Скопировать на VPS'}
        </button>
      </div>
    </form>}
  </Modal>;
}
