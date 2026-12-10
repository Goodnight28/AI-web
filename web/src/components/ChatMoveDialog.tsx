import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { plural } from '../lib/format';
import { patchSessions, useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { SessionItem } from '../lib/types';
import { FolderPicker } from './FolderPicker';
import { IconFolder } from './icons';
import { Modal } from './Modal';

type Chat = Pick<SessionItem, 'id' | 'title' | 'cwd'>;
type MoveResult = { id: string; status: number; changed: boolean; error?: string };

export function ChatMoveDialog({ chats, onClose, onMoved }: {
  chats: Chat[];
  onClose: () => void;
  onMoved?: (ids: string[], cwd: string) => void;
}) {
  const home = useStore((s) => s.bootstrap?.home);
  const [multiple] = useState(chats.length > 1);
  const [remaining, setRemaining] = useState(chats);
  const [value, setValue] = useState(() => {
    const first = chats[0]?.cwd;
    return first && chats.every((chat) => chat.cwd === first) ? first : '';
  });
  const [browse, setBrowse] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [failures, setFailures] = useState<{ id: string; title: string; error: string }[]>([]);
  const destination = value.trim().replace(/^~(?=\/|$)/, home || '~');
  const canMove = destination.startsWith('/') && remaining.some((chat) => chat.cwd !== destination) && !(browse && loading) && !saving;
  const label = multiple ? 'Перенести чаты' : 'Перенести чат';

  function pick(path: string) {
    setValue(path);
    setError('');
    setFailures([]);
  }

  async function move(e: FormEvent) {
    e.preventDefault();
    if (!canMove) return;
    setSaving(true);
    setError('');
    setFailures([]);
    try {
      const { cwd, results } = await api.post<{ cwd: string; results: MoveResult[] }>('/api/sessions/move', {
        cwd: destination,
        ids: remaining.map((chat) => chat.id),
      });
      const byId = new Map(results.map((result) => [result.id, result]));
      const moved = remaining.filter((chat) => byId.get(chat.id)?.status === 200).map((chat) => chat.id);
      const failed = remaining.filter((chat) => byId.get(chat.id)?.status !== 200);
      if (moved.length) {
        patchSessions(moved, { cwd });
        onMoved?.(moved, cwd);
        const changed = results.filter((result) => result.changed).length;
        if (changed) toast(changed === 1 ? 'Чат перенесён' : `Перенесено ${plural(changed, 'чат', 'чата', 'чатов')}`, 'ok');
      }
      if (!failed.length) {
        onClose();
        return;
      }
      setRemaining(failed);
      setFailures(failed.map(({ id, title }) => ({ id, title, error: byId.get(id)?.error || 'Не удалось перенести чат' })));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={label} onClose={onClose} dismissible={!saving}>
      <p className="modal-text">
        {multiple ? `Выберите рабочую папку для ${plural(remaining.length, 'чата', 'чатов', 'чатов')}.` : 'Выберите папку, из которой хотите продолжить этот чат.'}
      </p>
      <form id="chat-move-form" className="field" onSubmit={(e) => void move(e)}>
        <label htmlFor="chat-move-cwd">Новая рабочая папка</label>
        <div className="cwd-row">
          <input id="chat-move-cwd" autoFocus value={value} onChange={(e) => pick(e.target.value)}
            placeholder="/home/project_x" spellCheck={false} autoCapitalize="none" autoCorrect="off" disabled={saving} />
          <button type="button" className={`btn${browse ? ' on' : ''}`} aria-expanded={browse}
            disabled={saving} onClick={() => { setLoading(!browse); setBrowse(!browse); }}>
            <IconFolder size={15} /> Обзор
          </button>
        </div>
      </form>
      {browse && (
        <fieldset className="files-move-picker" disabled={saving}>
          <FolderPicker value={value || remaining[0]?.cwd || ''} onPick={pick} onClose={() => setBrowse(false)} onLoadingChange={setLoading} />
        </fieldset>
      )}
      {error && <div className="fp-error" role="alert">{error}</div>}
      {failures.length > 0 && (
        <div className="fp-error files-operation-errors" role="alert">
          {failures.slice(0, 5).map(({ id, title, error }) => <div key={id}>{multiple && <strong>{title} — </strong>}{error}</div>)}
          {failures.length > 5 && <div>И ещё {plural(failures.length - 5, 'чат', 'чата', 'чатов')}</div>}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn" disabled={saving} onClick={onClose}>Отмена</button>
        <button type="submit" form="chat-move-form" className="btn btn-primary" disabled={!canMove}>
          {saving ? 'Перенос…' : label}
        </button>
      </div>
    </Modal>
  );
}
