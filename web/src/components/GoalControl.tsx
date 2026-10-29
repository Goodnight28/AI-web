import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { compact } from '../lib/format';
import { goalPatch, goalStatusLabel, type GoalPatch } from '../lib/goal';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { GoalInfo } from '../lib/types';
import { IconCheck, IconEdit, IconGoal, IconPause, IconPlay, IconX } from './icons';

export function useGoal(sessionId?: string, live?: GoalInfo | null, liveError?: string) {
  const connected = useStore(s => s.connected);
  const [value, setValue] = useState<{ id?: string; goal: GoalInfo | null }>({ id: sessionId, goal: null });
  const [loading, setLoading] = useState(Boolean(sessionId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const revision = useRef(0);
  const currentId = useRef(sessionId);
  currentId.current = sessionId;
  const lock = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const draftKey = useRef(0);
  const [draft, setDraft] = useState<{ key: number; objective: string; editing: boolean } | null>(null);
  useEffect(() => { setDraft(null); setError(''); }, [sessionId]);
  const goal = value.id === sessionId ? value.goal : null;
  useEffect(() => { if (liveError) { setError(liveError); toast(liveError, 'error'); } }, [liveError]);

  useEffect(() => {
    if (!sessionId || live === undefined || (live && live.threadId !== sessionId)) return;
    revision.current++;
    setValue({ id: sessionId, goal: live });
    setLoading(false);
  }, [sessionId, live]);

  useEffect(() => {
    if (!sessionId) { setLoading(false); return; }
    let cancelled = false;
    const version = revision.current;
    setLoading(true);
    setError('');
    api.get<{ goal: GoalInfo | null }>(`/api/sessions/${sessionId}/goal`).then(r => {
      if (!cancelled && currentId.current === sessionId && version === revision.current) setValue({ id: sessionId, goal: r.goal });
    }).catch(err => { if (!cancelled) setError((err as Error).message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [sessionId, connected, retry]);

  async function update(patch: GoalPatch | null): Promise<boolean> {
    if (lock.current) return false;
    lock.current = true;
    const version = ++revision.current;
    const id = sessionId;
    setSaving(true);
    setError('');
    try {
      if (id) {
        const r = patch === null
          ? await api.delete<{ goal: null }>(`/api/sessions/${id}/goal`)
          : await api.post<{ goal: GoalInfo | null }>(`/api/sessions/${id}/goal`, patch);
        if (currentId.current === id && revision.current === version) setValue({ id, goal: r.goal });
      } else {
        setValue({ goal: patch === null ? null : {
          threadId: '', objective: '', status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
          createdAt: Date.now(), updatedAt: Date.now(), ...goal, ...patch,
        } });
      }
      return true;
    } catch (err) {
      if (currentId.current === id) { setError((err as Error).message); toast((err as Error).message, 'error'); }
      return false;
    } finally { lock.current = false; setSaving(false); }
  }

  function edit() {
    if (loading || saving) return;
    setError('');
    inputRef.current?.focus();
    if (draft) return;
    setDraft({ key: ++draftKey.current, objective: goal?.objective || '', editing: Boolean(goal) });
  }

  async function submit(create?: (patch: GoalPatch) => Promise<boolean>): Promise<boolean> {
    if (!draft || saving) return false;
    const id = sessionId;
    try {
      const patch = goalPatch(draft.objective, '', goal);
      const ok = id
        ? !Object.keys(patch).length || await update(patch)
        : await createGoal(patch);
      async function createGoal(patch: GoalPatch) {
        if (!create || lock.current) return false;
        lock.current = true;
        setSaving(true);
        try { return await create(patch); }
        finally { lock.current = false; setSaving(false); }
      }
      if (ok && currentId.current === id) setDraft(null);
      return ok;
    } catch (err) {
      if (currentId.current === id) setError((err as Error).message);
      return false;
    }
  }

  async function clear() {
    const id = sessionId;
    if (await update(null) && currentId.current === id) setDraft(null);
  }

  function cancel() { if (!saving) { inputRef.current?.focus(); setDraft(null); setError(''); } }

  return { goal, sessionId, loading, saving, error, update, inputRef, draft, setDraft, edit, cancel, submit, clear, retry: () => setRetry(n => n + 1) };
}

export type GoalController = ReturnType<typeof useGoal>;

export function GoalControl({ control: c }: { control: GoalController }) {
  const { goal, loading, saving, draft } = c;
  const pending = loading && !goal;
  const label = goal ? goalStatusLabel(goal.status) : 'Задать цель';
  return <div className={`picker goal-picker${draft ? ' goal-editing' : ''} goal-${goal?.status || 'none'}`}>
    <button className={`pill goal-pill${goal || draft ? ' on' : ''}${pending ? ' goal-pill-skeleton' : ''}`} disabled={pending || saving} aria-busy={pending} onClick={() => draft ? c.cancel() : c.edit()} aria-label={pending ? 'Загрузка цели' : `Цель: ${label}`} aria-pressed={Boolean(draft)} title={pending ? 'Загрузка цели' : `Цель: ${label}`}>
      {pending ? <span className="rl-skeleton" aria-hidden="true" /> : <><IconGoal size={17} /><span>Цель</span></>}
      {goal?.status === 'paused' && <IconPause size={12} />}
      {goal?.status === 'complete' && <IconCheck size={13} />}
      {goal && ['blocked', 'usageLimited', 'budgetLimited'].includes(goal.status) && <span className="goal-alert">!</span>}
    </button>
  </div>;
}

export function GoalEditorHeader({ control: c }: { control: GoalController }) {
  if (!c.draft) return null;
  return <div className="goal-editor-head">
    <span className="goal-editor-label"><IconGoal size={17} />{c.draft.editing ? 'Правка цели' : 'Цель'}</span>
    <button className="goal-cancel" disabled={c.saving} onClick={c.cancel}>Отмена</button>
  </div>;
}

export function GoalError({ control: c }: { control: GoalController }) {
  if (!c.error) return null;
  return <div className="goal-error" role="alert">{c.error}{!c.draft && <button className="link-btn" onClick={c.retry}>Повторить</button>}</div>;
}

export function GoalStrip({ control: c }: { control: GoalController }) {
  const g = c.goal;
  if (!g) return null;
  return <div className={`goal-strip goal-${g.status}`}>
    <div className="goal-strip-head">
      <IconGoal size={17} />
      <span className="goal-status"><span className="goal-status-dot" />{goalStatusLabel(g.status)}</span>
      <div className="goal-strip-actions">
        <button className="icon-btn" disabled={c.saving || c.loading} aria-label="Редактировать цель" title="Редактировать цель" onClick={c.edit}><IconEdit size={16} /></button>
        <button className="icon-btn" disabled={c.saving} aria-label={g.status === 'active' ? 'Приостановить цель' : 'Продолжить цель'} title={g.status === 'active' ? 'Приостановить цель' : 'Продолжить цель'} onClick={() => void c.update({ status: g.status === 'active' ? 'paused' : 'active', ...(g.status !== 'active' && g.tokenBudget !== null ? { tokenBudget: null } : {}) })}>{g.status === 'active' ? <IconPause size={16} /> : <IconPlay size={16} />}</button>
        <button className="icon-btn" disabled={c.saving} aria-label="Удалить цель" title="Удалить цель" onClick={() => void c.clear()}><IconX size={17} /></button>
      </div>
    </div>
    <button className="goal-summary" disabled={c.saving || c.loading} onClick={c.edit}>{g.objective}</button>
    <div className="goal-stats">{Math.floor(g.timeUsedSeconds / 60)} мин · {compact(g.tokensUsed)} токенов</div>
  </div>;
}
