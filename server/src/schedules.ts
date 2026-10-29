import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { state, type Repeat, type ScheduledTask, type SessionSettings } from './state.ts';

// Scheduled tasks: at the set time a new chat starts in the task's folder with its prompt, model
// and permission mode. A run missed while the server was down goes once, as soon as it is back.

const MAX_TASKS = 200;
const TICK_MS = 15_000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------- wall clock in a time zone (the server's own zone is not the user's) ----------

const formats = new Map<string, Intl.DateTimeFormat>();

function wallFormat(tz: string): Intl.DateTimeFormat {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(tz, f);
  }
  return f;
}

function wall(ms: number, tz: string) {
  const p: Record<string, number> = {};
  for (const part of wallFormat(tz).formatToParts(ms)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** How far the zone's clock is ahead of UTC at this instant. */
function offset(ms: number, tz: string): number {
  const w = wall(ms, tz);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}

/** The instant a wall-clock time comes in `tz`. A time skipped by a DST jump lands just after the jump. */
function zoned(y: number, m: number, d: number, h: number, mi: number, tz: string): number {
  const asUtc = Date.UTC(y, m - 1, d, h, mi);
  return asUtc - offset(asUtc - offset(asUtc, tz), tz);
}

export function validZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    wallFormat(tz);
    return true;
  } catch {
    return false;
  }
}

type When = Pick<ScheduledTask, 'repeat' | 'time' | 'date' | 'days' | 'tz'>;

/** The first run strictly after `after`; none for a one-off whose time has passed. */
export function nextRun(t: When, after: number): number | undefined {
  const [h, mi] = t.time.split(':').map(Number);
  if (t.repeat === 'once') {
    const [y, m, d] = t.date!.split('-').map(Number);
    const at = zoned(y, m, d, h, mi, t.tz);
    return at > after ? at : undefined;
  }
  const today = wall(after, t.tz);
  // eight days: a weekly task due only today, past its time, comes next week
  for (let k = 0; k <= 7; k++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + k));
    if (t.repeat === 'weekly' && !t.days?.includes(day.getUTCDay())) continue;
    const at = zoned(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, mi, t.tz);
    if (at > after) return at;
  }
  return undefined;
}

/** "3sigma · 20 окт": the runs of one task differ by date in the sidebar. */
function runTitle(t: ScheduledTask, at: number): string {
  const day = new Intl.DateTimeFormat('ru-RU', { timeZone: t.tz, day: 'numeric', month: 'short' }).format(at).replace(/\.$/, '');
  return `${t.name} · ${day}`;
}

// ---------- the form ----------

type Fields = Omit<ScheduledTask, 'id' | 'createdAt' | 'nextRunAt' | 'lastRun'>;

/** The task as the form sent it, or what is wrong with it. */
function parse(b: any, cleanSettings: (body: unknown) => SessionSettings): Fields | string {
  const name = typeof b?.name === 'string' ? b.name.trim().slice(0, 120) : '';
  if (!name) return 'Укажите название';
  const cwd = typeof b.cwd === 'string' && b.cwd.trim() ? path.resolve(b.cwd.trim()) : '';
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return 'Папка не существует';
  const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
  if (!prompt) return 'Напишите промпт';
  if (prompt.length > 100_000) return 'Слишком длинный промпт';
  const repeat = (['once', 'daily', 'weekly'] as Repeat[]).find((r) => r === b.repeat);
  if (!repeat) return 'Неверное расписание';
  if (typeof b.time !== 'string' || !TIME_RE.test(b.time)) return 'Укажите время';
  if (!validZone(b.tz)) return 'Неизвестный часовой пояс';
  if (b.engine !== undefined && b.engine !== 'claude' && b.engine !== 'codex') return 'Неизвестный движок';
  const settings = { ...cleanSettings(b), engine: b.engine ?? 'claude' };
  // Усилия Codex зависят от модели; обычный cleaner знает только уровни Claude. Проверка по модели — при запуске.
  if (settings.engine === 'codex' && typeof b.effort === 'string' && /^[a-z]{1,20}$/.test(b.effort)) settings.effort = b.effort;
  const out: Fields = { name, cwd, prompt, settings, repeat, time: b.time, tz: b.tz, enabled: b.enabled !== false };
  if (repeat === 'once') {
    const m = typeof b.date === 'string' ? DATE_RE.exec(b.date) : null;
    const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
    if (!m || !d || +m[1] < 2000 || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return 'Укажите дату';
    out.date = b.date;
  }
  if (repeat === 'weekly') {
    const days = Array.isArray(b.days) ? [...new Set<number>(b.days.filter((x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 6))] : [];
    if (!days.length) return 'Выберите дни недели';
    out.days = days.sort((x, y) => x - y);
  }
  return out;
}

// ---------- the scheduler ----------

export interface SchedulerDeps {
  /** Starts a new chat with the task's prompt and returns its id; throws when it can't. */
  launch: (task: ScheduledTask, title: string) => string | Promise<string>;
  /** a session slot is free, or an idle session can give its one up */
  hasRoom: () => boolean;
  /** `claude-web restart` waits for chats to go quiet: a new one would hold it up, and a missed run goes after it anyway */
  paused: () => boolean;
  cleanSettings: (body: unknown) => SessionSettings;
  /** the list changed: push it to the browsers */
  changed: (tasks: ScheduledTask[]) => void;
  /** a due run could not start */
  alert: (task: ScheduledTask, error: string) => void;
}

export class Scheduler {
  private deps: SchedulerDeps;
  private launching = new Set<string>();

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  get hasPendingLaunch(): boolean {
    return this.launching.size > 0;
  }

  get tasks(): ScheduledTask[] {
    return state.data.schedules;
  }

  find(id: string): ScheduledTask | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  start() {
    // missed runs wait until the server has settled after a start
    setTimeout(() => void this.tick(), 10_000).unref();
    setInterval(() => void this.tick(), TICK_MS).unref();
  }

  private async tick() {
    if (this.deps.paused()) return;
    const now = Date.now();
    for (const t of this.tasks) {
      if (this.deps.paused()) return;
      if (this.launching.has(t.id) || !t.enabled || t.nextRunAt === undefined || t.nextRunAt > now) continue;
      // every slot is busy answering: try again on the next tick
      if (!this.deps.hasRoom()) return;
      await this.fire(t);
    }
  }

  /** The due run: the schedule moves on whether or not the chat started. */
  private async fire(t: ScheduledTask) {
    this.launching.add(t.id);
    const now = Date.now();
    try {
      t.lastRun = { at: now, chatId: await this.deps.launch(t, runTitle(t, now)) };
    } catch (err) {
      t.lastRun = { at: now, error: (err as Error).message };
      this.deps.alert(t, t.lastRun.error!);
    }
    if (t.repeat === 'once') t.enabled = false;
    t.nextRunAt = t.enabled ? nextRun(t, now) : undefined;
    this.launching.delete(t.id);
    this.persist();
  }

  /** "Run now" leaves the schedule as it is. Throws when the chat can't start. */
  async runNow(t: ScheduledTask): Promise<string> {
    if (this.launching.has(t.id)) throw new Error('Задача уже запускается');
    this.launching.add(t.id);
    const now = Date.now();
    try {
      const chatId = await this.deps.launch(t, runTitle(t, now));
      t.lastRun = { at: now, chatId };
      return chatId;
    } catch (err) {
      t.lastRun = { at: now, error: (err as Error).message };
      throw err;
    } finally {
      this.launching.delete(t.id);
      this.persist();
    }
  }

  /** A new task (`old` absent) or new contents for one; a string is what's wrong with the form. */
  save(old: ScheduledTask | undefined, body: unknown): ScheduledTask | string {
    if (old && this.launching.has(old.id)) return 'Задача уже запускается — дождитесь создания чата';
    const f = parse(body, this.deps.cleanSettings);
    if (typeof f === 'string') return f;
    if (!old && this.tasks.length >= MAX_TASKS) return 'Слишком много задач';
    const next = f.enabled ? nextRun(f, Date.now()) : undefined;
    if (f.enabled && next === undefined) return 'Это время уже прошло';
    const t: ScheduledTask = { ...f, id: old?.id || randomUUID(), createdAt: old?.createdAt || Date.now(), nextRunAt: next, lastRun: old?.lastRun };
    if (old) this.tasks[this.tasks.indexOf(old)] = t;
    else this.tasks.push(t);
    this.persist();
    return t;
  }

  /** Switching on counts from now: runs missed while it was off don't go. */
  setEnabled(t: ScheduledTask, on: boolean): string | null {
    if (this.launching.has(t.id)) return 'Задача уже запускается — дождитесь создания чата';
    const next = on ? nextRun(t, Date.now()) : undefined;
    if (on && next === undefined) return 'Время запуска уже прошло — поменяйте дату';
    t.enabled = on;
    t.nextRunAt = next;
    this.persist();
    return null;
  }

  remove(t: ScheduledTask): string | null {
    if (this.launching.has(t.id)) return 'Задача уже запускается — дождитесь создания чата';
    state.data.schedules = this.tasks.filter((x) => x !== t);
    this.persist();
    return null;
  }

  private persist() {
    // right away: a run forgotten in a crash would go again after the restart
    state.saveNow();
    this.deps.changed(this.tasks);
  }
}

// ---------- routes ----------

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

export function registerScheduleRoutes(app: FastifyInstance, scheduler: Scheduler) {
  const task = (req: { params: unknown }, reply: FastifyReply) => {
    const id = (req.params as { id: string }).id;
    const t = ID_RE.test(id) ? scheduler.find(id) : undefined;
    if (!t) fail(reply, 404, 'Задача не найдена');
    return t;
  };

  app.get('/api/schedules', async () => ({ tasks: scheduler.tasks }));

  app.post('/api/schedules', async (req, reply) => {
    const t = scheduler.save(undefined, req.body);
    return typeof t === 'string' ? fail(reply, 400, t) : { task: t };
  });

  app.post('/api/schedules/:id', async (req, reply) => {
    const old = task(req, reply);
    if (!old) return;
    const t = scheduler.save(old, req.body);
    return typeof t === 'string' ? fail(reply, 400, t) : { task: t };
  });

  app.post('/api/schedules/:id/enabled', async (req, reply) => {
    const t = task(req, reply);
    if (!t) return;
    const error = scheduler.setEnabled(t, Boolean((req.body as any)?.enabled));
    return error ? fail(reply, 400, error) : { task: t };
  });

  app.post('/api/schedules/:id/delete', async (req, reply) => {
    const t = task(req, reply);
    if (!t) return;
    const error = scheduler.remove(t);
    return error ? fail(reply, 409, error) : { ok: true };
  });

  app.post('/api/schedules/:id/run', async (req, reply) => {
    const t = task(req, reply);
    if (!t) return;
    try {
      return { id: await scheduler.runNow(t), task: t };
    } catch (err) {
      return fail(reply, 409, (err as Error).message);
    }
  });
}
