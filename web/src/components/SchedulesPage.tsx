import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { getState, loadSchedules, setSchedules, useStore } from '../lib/store';
import { navigate, setLeaveGuard } from '../lib/router';
import { toast } from '../lib/toast';
import { engineData, shortPath } from '../lib/format';
import type { Bootstrap, EffortLevel, Engine, PermissionMode, Repeat, ScheduledTask } from '../lib/types';
import { FolderPicker } from './FolderPicker';
import { Switch } from './Switch';
import { ModelEffortPicker, ModePicker } from './ChatControls';
import { IconBack, IconClock, IconFolder, IconMenu, IconPlus, IconTrash } from './icons';

/** Monday first, as on a Russian calendar; values are Date#getDay(). */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const DAY_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const DAY_PLURAL = ['воскресеньям', 'понедельникам', 'вторникам', 'средам', 'четвергам', 'пятницам', 'субботам'];
const REPEATS: { value: Repeat; label: string }[] = [
  { value: 'once', label: 'Один раз' },
  { value: 'daily', label: 'Каждый день' },
  { value: 'weekly', label: 'По дням недели' },
];

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const pad = (n: number) => String(n).padStart(2, '0');
const isoDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** "По понедельникам в 12:00" */
function describe(t: Pick<ScheduledTask, 'repeat' | 'time' | 'date' | 'days' | 'tz'>): string {
  let s: string;
  if (t.repeat === 'once') {
    const [y, m, d] = (t.date || '').split('-').map(Number);
    const sameYear = y === new Date().getFullYear();
    s = `Один раз, ${new Date(y, m - 1, d).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: sameYear ? undefined : 'numeric' })} в ${t.time}`;
  } else {
    const days = t.repeat === 'daily' ? WEEK : WEEK.filter((d) => t.days?.includes(d));
    const weekdays = days.length === 5 && !days.includes(0) && !days.includes(6);
    const weekend = days.length === 2 && days.includes(0) && days.includes(6);
    const when =
      days.length === 7 ? 'Каждый день' : weekdays ? 'По будням' : weekend ? 'По выходным' : days.length === 1 ? `По ${DAY_PLURAL[days[0]]}` : cap(days.map((d) => DAY_SHORT[d]).join(', '));
    s = `${when} в ${t.time}`;
  }
  // the times are the zone's clock: say which, when it isn't this browser's
  return t.tz === browserZone() ? s : `${s} · ${t.tz}`;
}

function fmtWhen(ms: number): string {
  return new Date(ms).toLocaleString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function upsertTask(t: ScheduledTask) {
  const list = getState().schedules || [];
  setSchedules(list.some((x) => x.id === t.id) ? list.map((x) => (x.id === t.id ? t : x)) : [...list, t]);
}

async function setEnabled(t: ScheduledTask, on: boolean) {
  try {
    const r = await api.post<{ task: ScheduledTask }>(`/api/schedules/${t.id}/enabled`, { enabled: on });
    upsertTask(r.task);
  } catch (err) {
    toast((err as Error).message, 'error', 6000);
  }
}

function useSchedules() {
  const tasks = useStore((s) => s.schedules);
  useEffect(() => {
    loadSchedules().catch((err) => toast((err as Error).message, 'error'));
  }, []);
  return tasks;
}

// ---------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------

export function SchedulesPage({ onMenu }: { onMenu: () => void }) {
  const tasks = useSchedules();
  const home = useStore((s) => s.bootstrap?.home);
  const names = useStore((s) => s.projectNames);
  // what runs soonest on top, switched-off ones below
  const sorted = useMemo(
    () =>
      tasks &&
      [...tasks].sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        return (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name, 'ru');
      }),
    [tasks],
  );

  return (
    <div className="page">
      <header className="chat-header">
        <div className="chat-header-main">
          <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
            <IconMenu />
          </button>
          <h2 className="chat-title">Запланированные задачи</h2>
          {sorted && sorted.length > 0 && (
            <button className="btn btn-primary btn-small sched-new" onClick={() => navigate('/schedules/new')}>
              <IconPlus size={14} /> Новая
            </button>
          )}
        </div>
      </header>
      <div className="page-body narrow">
        {!sorted ? (
          <div className="boot"><span className="spinner" /></div>
        ) : !sorted.length ? (
          <div className="card sched-empty">
            <IconClock size={28} />
            <p>Задач пока нет</p>
            <p className="muted small">В назначенное время задача сама создаёт чат в выбранной папке и отправляет в него промпт.</p>
            <button className="btn btn-primary" onClick={() => navigate('/schedules/new')}>
              <IconPlus size={15} /> Создать задачу
            </button>
          </div>
        ) : (
          <div className="sched-list">
            {sorted.map((t) => (
              <div
                key={t.id}
                className={`sched-row${t.enabled ? '' : ' off'}`}
                role="link"
                tabIndex={0}
                onClick={() => navigate(`/schedules/${t.id}`)}
                onKeyDown={(e) => e.key === 'Enter' && navigate(`/schedules/${t.id}`)}
              >
                <div className="sched-main">
                  <div className="sched-name ellipsis">{t.name}</div>
                  <div className="sched-when">{describe(t)}</div>
                  <div className="sched-meta">
                    <span>{t.settings.engine === 'codex' ? 'Codex' : 'Claude'}</span>
                    <span className="sched-dir" title={t.cwd}>
                      <IconFolder size={12} />
                      <span className="ellipsis">{names[t.cwd] || shortPath(t.cwd, home)}</span>
                    </span>
                    {t.enabled && t.nextRunAt !== undefined && (
                      <span className="sched-next">{t.nextRunAt <= Date.now() ? 'запускается…' : `след. ${fmtWhen(t.nextRunAt)}`}</span>
                    )}
                  </div>
                  {t.lastRun?.error && <div className="sched-error">Не запустилась {fmtWhen(t.lastRun.at)}: {t.lastRun.error}</div>}
                </div>
                <Switch on={t.enabled} onChange={(on) => void setEnabled(t, on)} label={t.enabled ? 'Выключить' : 'Включить'} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------
// One task: create / edit
// ---------------------------------------------------------------------

interface Draft {
  engine: Engine;
  name: string;
  cwd: string;
  prompt: string;
  model?: string;
  effort?: EffortLevel;
  mode: PermissionMode;
  fast: boolean;
  repeat: Repeat;
  time: string;
  date: string;
  days: number[];
  enabled: boolean;
}

function fromTask(t: ScheduledTask): Draft {
  return {
    engine: t.settings.engine ?? 'claude',
    name: t.name,
    cwd: t.cwd,
    prompt: t.prompt,
    model: t.settings.model,
    effort: t.settings.effort,
    mode: t.settings.permissionMode || 'default',
    fast: Boolean(t.settings.fast),
    repeat: t.repeat,
    time: t.time,
    date: t.date || isoDate(new Date()),
    days: t.days || [1],
    enabled: t.enabled,
  };
}

/** Model, effort and folder as on the "new chat" screen: the last ones used, else Claude Code's settings. */
function blankDraft(boot: Bootstrap): Draft {
  const d = boot.defaults;
  const last = boot.lastUsed || {};
  const model = last.model || d.model;
  const resolved = boot.models.find((x) => x.value === model)?.resolvedModel || model;
  return {
    engine: 'claude',
    name: '',
    cwd: last.cwd || boot.home,
    prompt: '',
    model,
    effort: last.effort || ((resolved && d.modelSettings[resolved]?.effortLevel) as EffortLevel) || (d.effortLevel as EffortLevel),
    mode: last.permissionMode || (d.permissionMode as PermissionMode) || 'bypassPermissions',
    fast: false,
    repeat: 'weekly',
    time: '12:00',
    date: isoDate(new Date()),
    days: [1],
    enabled: true,
  };
}

/** The next run by this browser's clock, for a task in this browser's zone. */
function previewNext(d: Draft, now = Date.now()): number | undefined {
  const [h, mi] = d.time.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(mi)) return undefined;
  if (d.repeat === 'once') {
    const [y, m, day] = d.date.split('-').map(Number);
    const at = new Date(y, m - 1, day, h, mi).getTime();
    return at > now ? at : undefined;
  }
  const base = new Date(now);
  for (let k = 0; k <= 7; k++) {
    const at = new Date(base.getFullYear(), base.getMonth(), base.getDate() + k, h, mi);
    if (d.repeat === 'weekly' && !d.days.includes(at.getDay())) continue;
    if (at.getTime() > now) return at.getTime();
  }
  return undefined;
}

export function ScheduleForm({ id, onMenu }: { id: string | null; onMenu: () => void }) {
  const tasks = useSchedules();
  const boot = useStore((s) => s.bootstrap);
  const sessions = useStore((s) => s.sessions);
  const names = useStore((s) => s.projectNames);
  const task = id ? tasks?.find((t) => t.id === id) : undefined;
  const [form, setForm] = useState<Draft | null>(null);
  const [saved, setSaved] = useState('');
  const [browse, setBrowse] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const cwdInput = useRef<HTMLInputElement>(null);

  // Filled once; later pushes (a run happened) don't overwrite what is being typed.
  useEffect(() => {
    if (form) return;
    const d = id ? task && fromTask(task) : boot && blankDraft(boot);
    if (!d) return;
    setForm(d);
    setSaved(JSON.stringify(d));
  }, [id, task, boot, form]);

  const dirty = Boolean(form) && JSON.stringify(form) !== saved;
  useEffect(() => {
    if (!dirty) return;
    setLeaveGuard(() => window.confirm('Есть несохранённые изменения. Уйти без сохранения?'));
    const bu = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', bu);
    return () => {
      setLeaveGuard(null);
      window.removeEventListener('beforeunload', bu);
    };
  }, [dirty]);

  // Folders by the chat last started in them, as on the "new chat" screen.
  const recent = useMemo(() => {
    const seen = new Map<string, number>();
    for (const s of sessions.values()) if (s.cwd) seen.set(s.cwd, Math.max(seen.get(s.cwd) || 0, s.createdAt));
    return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([p]) => p);
  }, [sessions]);

  if (id && tasks && !task && !form) {
    return (
      <div className="page">
        <FormHeader title="Задача" onMenu={onMenu} />
        <div className="page-body narrow">
          <div className="card sched-empty">
            <p>Задача не найдена</p>
            <button className="btn" onClick={() => navigate('/schedules')}>К списку задач</button>
          </div>
        </div>
      </div>
    );
  }
  if (!form) {
    return (
      <div className="page">
        <FormHeader title={id ? 'Задача' : 'Новая задача'} onMenu={onMenu} />
        <div className="boot"><span className="spinner" /></div>
      </div>
    );
  }

  const f = form;
  const set = (patch: Partial<Draft>) => setForm({ ...f, ...patch });
  const zone = task?.tz || browserZone();
  const models = engineData(boot, f.engine).models;
  const resolved = models.find((m) => m.value === f.model)?.resolvedModel || f.model;
  const defaultEffort = f.engine === 'claude' ? ((resolved && boot?.defaults.modelSettings[resolved]?.effortLevel) || boot?.defaults.effortLevel) as EffortLevel | undefined : undefined;
  // in another zone the browser can't work it out; the saved value is still right when nothing changed
  const next = zone === browserZone() ? previewNext(f) : dirty ? undefined : task?.nextRunAt;
  const lastChat = task?.lastRun?.chatId;

  function pickEngine(engine: Engine) {
    if (engine === f.engine || !boot) return;
    const defaults = blankDraft(boot);
    const modes = engineData(boot, engine).modes;
    set({ engine, model: engine === 'claude' ? defaults.model : undefined,
      effort: engine === 'claude' ? defaults.effort : undefined, fast: false,
      mode: modes.includes(f.mode) ? f.mode : modes[0] || 'default' });
  }

  function pickModel(model: string) {
    const info = models.find((m) => m.value === model);
    set({ model, ...(f.engine === 'codex' ? {
      effort: f.effort && info?.supportedEffortLevels?.includes(f.effort) ? f.effort : undefined,
      fast: Boolean(f.fast && info?.supportsFastMode),
    } : {}) });
  }

  function pickDir(p: string) {
    set({ cwd: p });
    requestAnimationFrame(() => {
      const el = cwdInput.current;
      if (el) el.scrollLeft = el.scrollWidth;
    });
  }

  /** A one-off starting from a time already gone today moves to tomorrow. */
  function pickRepeat(repeat: Repeat) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const gone = repeat === 'once' && zone === browserZone() && previewNext({ ...f, repeat }) === undefined;
    set(gone ? { repeat, date: isoDate(tomorrow) } : { repeat });
  }

  function toggleDay(d: number) {
    set({ days: f.days.includes(d) ? f.days.filter((x) => x !== d) : [...f.days, d] });
  }

  async function save(): Promise<ScheduledTask | null> {
    const body = {
      name: f.name,
      cwd: f.cwd.trim().replace(/^~(?=\/|$)/, boot?.home || '~'),
      prompt: f.prompt,
      engine: f.engine,
      model: f.model,
      effort: f.effort,
      permissionMode: f.mode,
      fast: f.fast || undefined,
      repeat: f.repeat,
      time: f.time,
      date: f.repeat === 'once' ? f.date : undefined,
      days: f.repeat === 'weekly' ? f.days : undefined,
      tz: zone,
      enabled: f.enabled,
    };
    setBusy(true);
    try {
      const r = await api.post<{ task: ScheduledTask }>(id ? `/api/schedules/${id}` : '/api/schedules', body);
      upsertTask(r.task);
      setSaved(JSON.stringify(f));
      setLeaveGuard(null);
      return r.task;
    } catch (err) {
      toast((err as Error).message, 'error', 6000);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function onSave() {
    if (!(await save())) return;
    toast(id ? 'Задача сохранена' : 'Задача создана', 'ok');
    navigate('/schedules');
  }

  /** Runs what's in the form: unsaved changes are saved first. */
  async function runNow() {
    const t = dirty || !task ? await save() : task;
    if (!t) return;
    setBusy(true);
    try {
      const r = await api.post<{ id: string; task: ScheduledTask }>(`/api/schedules/${t.id}/run`);
      upsertTask(r.task);
      navigate(`/s/${r.id}`);
    } catch (err) {
      toast((err as Error).message, 'error', 6000);
      // a new task is saved by now: stay on it rather than on an empty form
      if (!id) navigate(`/schedules/${t.id}`, true);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!task) return;
    try {
      await api.post(`/api/schedules/${task.id}/delete`);
      setSchedules((getState().schedules || []).filter((x) => x.id !== task.id));
      setLeaveGuard(null);
      toast('Задача удалена', 'ok');
      navigate('/schedules', true);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  return (
    <div className="page">
      <FormHeader title={id ? task?.name || 'Задача' : 'Новая задача'} onMenu={onMenu} />
      <div className="page-body narrow sched-form">
        <div className="field">
          <label htmlFor="sched-name">Название</label>
          <input id="sched-name" className="sched-text" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Например, 3sigma" maxLength={120} autoFocus={!id} />
          <span className="field-hint">Так будут называться чаты запусков, с датой: «{f.name.trim() || 'Название'} · 20 окт»</span>
        </div>

        <div className="field">
          <label htmlFor="sched-cwd"><IconFolder size={14} /> Рабочая папка</label>
          <div className="cwd-row">
            <input id="sched-cwd" ref={cwdInput} list="sched-cwd-suggestions" value={f.cwd} onChange={(e) => set({ cwd: e.target.value })} spellCheck={false} placeholder="/home/dev/Projects/…" />
            <button className={`btn${browse ? ' on' : ''}`} onClick={() => setBrowse(!browse)} aria-expanded={browse}>
              <IconFolder size={15} /> Обзор
            </button>
          </div>
          <datalist id="sched-cwd-suggestions">
            {(boot?.projects || []).map((p) => <option key={p} value={p} />)}
          </datalist>
          {browse && <FolderPicker value={f.cwd} onPick={pickDir} onClose={() => setBrowse(false)} />}
          {!browse && recent.length > 0 && (
            <div className="recent-dirs">
              {recent.map((p) => (
                <button key={p} className={`chip-btn${p === f.cwd ? ' on' : ''}`} onClick={() => set({ cwd: p })} title={p}>
                  {names[p] || shortPath(p, boot?.home)}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="field">
          <label htmlFor="sched-prompt">Промпт</label>
          <textarea id="sched-prompt" className="sched-prompt" value={f.prompt} onChange={(e) => set({ prompt: e.target.value })} placeholder="Что сделать при запуске…" rows={8} />
        </div>

        <div className="field">
          <span><IconClock size={14} /> Расписание</span>
          <div className="seg sched-repeat">
            {REPEATS.map((r) => (
              <button key={r.value} className={f.repeat === r.value ? 'on' : ''} onClick={() => pickRepeat(r.value)}>
                {r.label}
              </button>
            ))}
          </div>
          {f.repeat === 'weekly' && (
            <div className="sched-days">
              {WEEK.map((d) => (
                <button key={d} className={`chip-btn${f.days.includes(d) ? ' on' : ''}`} onClick={() => toggleDay(d)} aria-pressed={f.days.includes(d)}>
                  {cap(DAY_SHORT[d])}
                </button>
              ))}
            </div>
          )}
          <div className="sched-at">
            {f.repeat === 'once' && <input type="date" value={f.date} min={isoDate(new Date())} onChange={(e) => set({ date: e.target.value })} aria-label="Дата" />}
            <input type="time" value={f.time} onChange={(e) => set({ time: e.target.value })} aria-label="Время" />
            {zone !== browserZone() && <span className="field-hint">время по {zone}</span>}
          </div>
          <label className="sched-enabled">
            <Switch on={f.enabled} onChange={(on) => set({ enabled: on })} label="Задача включена" />
            <span>{f.enabled ? 'Включена' : 'Выключена'}</span>
          </label>
          <span className="field-hint">
            {!f.enabled
              ? 'Пока выключена, сама не запускается.'
              : f.repeat === 'weekly' && !f.days.length
                ? 'Выберите хотя бы один день.'
                : next !== undefined
                  ? `Следующий запуск: ${fmtWhen(next)}`
                  : f.repeat === 'once' && zone === browserZone()
                    ? 'Это время уже прошло.'
                    : ''}
          </span>
        </div>

        {task?.lastRun && (
          <div className={`sched-last${task.lastRun.error ? ' failed' : ''}`}>
            {task.lastRun.error ? (
              <>Запуск {fmtWhen(task.lastRun.at)} не удался: {task.lastRun.error}</>
            ) : (
              <>
                Последний запуск: {fmtWhen(task.lastRun.at)}
                {lastChat && (
                  <button className="link-btn" onClick={() => navigate(`/s/${lastChat}`)}>
                    открыть чат
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {task && (
          <div className="sched-delete">
            {confirmDelete ? (
              <>
                <button className="btn btn-danger" onClick={() => void remove()}>Да, удалить</button>
                <button className="btn" onClick={() => setConfirmDelete(false)}>Отмена</button>
              </>
            ) : (
              <button className="btn" onClick={() => setConfirmDelete(true)}>
                <IconTrash size={14} /> Удалить задачу…
              </button>
            )}
          </div>
        )}
      </div>
      <footer className="sched-bar">
        <div className="sched-controls">
          {(boot?.codex?.configured || f.engine === 'codex') && (
            <div className="seg" aria-label="Движок задачи">
              {(['claude', 'codex'] as const).map((engine) => (
                <button key={engine} className={f.engine === engine ? 'on' : ''} aria-pressed={f.engine === engine} onClick={() => pickEngine(engine)}>
                  {engine === 'codex' ? 'Codex' : 'Claude'}
                </button>
              ))}
            </div>
          )}
          <ModelEffortPicker
            engine={f.engine}
            model={f.model}
            resolved={resolved}
            effort={f.effort}
            defaultEffort={defaultEffort}
            onModel={pickModel}
            onEffort={(effort) => set({ effort })}
            fast={f.fast}
            onFast={(fast, model) => set({ fast, ...(model ? { model } : {}) })}
          />
          <ModePicker engine={f.engine} value={f.mode} onChange={(mode) => set({ mode })} />
        </div>
        {f.engine === 'codex' && !boot?.codex?.loggedIn && !boot?.codex?.pending && (
          <span className="field-hint">Для запуска нужен вход в Codex в настройках.</span>
        )}
        <div className="sched-actions">
          <button className="btn" onClick={() => void runNow()} disabled={busy} title={dirty ? 'Сохранить изменения и запустить' : 'Запустить сейчас, не дожидаясь расписания'}>
            Запустить сейчас
          </button>
          <button className="btn btn-primary" onClick={() => void onSave()} disabled={busy || (Boolean(id) && !dirty)}>
            Сохранить
          </button>
        </div>
      </footer>
    </div>
  );
}

function FormHeader({ title, onMenu }: { title: string; onMenu: () => void }) {
  return (
    <header className="chat-header">
      <div className="chat-header-main">
        <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
          <IconMenu />
        </button>
        <button className="icon-btn" onClick={() => navigate('/schedules')} aria-label="К списку задач" title="К списку задач">
          <IconBack />
        </button>
        <h2 className="chat-title ellipsis">{title}</h2>
      </div>
    </header>
  );
}
