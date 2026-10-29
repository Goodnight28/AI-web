import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CONTROL_SOCKET, STATE_FILE, loadConfig, readJson } from './config.ts';
import type { AppState, ScheduledTask } from './state.ts';

// `claude-web schedule …`: scheduled tasks from a shell, and from Claude's own chats. The running
// server keeps the list and runs the tasks; this talks to it over its control socket.

const HELP = `claude-web schedule <команда>

  list                       все задачи (--json — как есть)
  show <задача>              задача целиком, с промптом (--json)
  add  --name N --time HH:MM (--daily | --weekly ДНИ | --once ГГГГ-ММ-ДД) [параметры]
  edit <задача> [параметры]  меняет только переданное
  on | off <задача>          включить / выключить
  run <задача>               запустить сейчас; расписание не сдвигается
  rm <задача>                удалить

<задача> — id, его начало (от 4 знаков) или название.

Параметры:
  --cwd DIR          папка, в которой работает чат (у add по умолчанию — текущая)
  --prompt TEXT      промпт; --prompt-file FILE — из файла; без них add читает промпт из stdin
  --weekly ДНИ       mon,thu или пн,чт; будни, выходные
  --time HH:MM       по часовому поясу браузера, из которого последний раз открывали Claude Web
  --tz ZONE          другой пояс, например Europe/Moscow
  --engine E         claude | codex (по умолчанию claude)
  --model M          opus, sonnet, haiku или полный id
  --effort E         low | medium | high | xhigh | max (Codex также none | minimal)
  --mode M           default | acceptEdits | plan | auto | dontAsk | bypassPermissions
  --fast, --no-fast  fast mode
  --off              создать выключенной`;

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];
const DAYS: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  вс: 0, пн: 1, вт: 2, ср: 3, чт: 4, пт: 5, сб: 6,
  вос: 0, пон: 1, вто: 2, сре: 3, чет: 4, пят: 5, суб: 6,
};
const DAY_PLURAL = ['воскресеньям', 'понедельникам', 'вторникам', 'средам', 'четвергам', 'пятницам', 'субботам'];
const DAY_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const WEEK = [1, 2, 3, 4, 5, 6, 0];

type Body = Record<string, unknown>;

// ---------- the control socket ----------

function call<T>(method: 'GET' | 'POST', url: string, body?: Body): Promise<T> {
  // Fastify refuses an empty JSON body: every POST carries an object
  const data = method === 'POST' ? JSON.stringify(body ?? {}) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: CONTROL_SOCKET,
        method,
        path: url,
        headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json: any = {};
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          if ((res.statusCode || 500) >= 400) reject(new Error(json.error || `HTTP ${res.statusCode}`));
          else resolve(json as T);
        });
      },
    );
    req.on('error', (err: NodeJS.ErrnoException) => {
      const down = err.code === 'ENOENT' || err.code === 'ECONNREFUSED';
      reject(down ? new Error(`сервис не отвечает (${CONTROL_SOCKET}): он запущен и перезапущен после обновления?`) : err);
    });
    req.end(data);
  });
}

const list = () => call<{ tasks: ScheduledTask[] }>('GET', '/api/schedules').then((r) => r.tasks);

function find(tasks: ScheduledTask[], key: string | undefined): ScheduledTask {
  if (!key) throw new Error('Укажите задачу: id, его начало или название (claude-web schedule list)');
  const k = key.trim().toLowerCase();
  const exact = tasks.find((t) => t.id === k);
  if (exact) return exact;
  const byName = tasks.filter((t) => t.name.toLowerCase() === k);
  const byPrefix = k.length >= 4 ? tasks.filter((t) => t.id.startsWith(k)) : [];
  if (byName.length === 1) return byName[0];
  if (byPrefix.length === 1) return byPrefix[0];
  if (byName.length > 1 || byPrefix.length > 1) throw new Error(`«${key}» подходит нескольким задачам — укажите id`);
  throw new Error(`Задача «${key}» не найдена`);
}

// ---------- flags → the body the server's form takes ----------

function parseDays(s: string): number[] {
  const out = new Set<number>();
  for (const word of s.toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    if (word === 'weekdays' || word === 'будни') [1, 2, 3, 4, 5].forEach((d) => out.add(d));
    else if (word === 'weekend' || word === 'выходные') [0, 6].forEach((d) => out.add(d));
    else if (/^[0-6]$/.test(word)) out.add(Number(word));
    else {
      const d = DAYS[word] ?? DAYS[word.slice(0, 3)];
      if (d === undefined) throw new Error(`Не понимаю день недели: ${word}`);
      out.add(d);
    }
  }
  return [...out];
}

function bodyOf(t: ScheduledTask): Body {
  const { engine, model, effort, permissionMode, fast } = t.settings;
  return { name: t.name, cwd: t.cwd, prompt: t.prompt, engine: engine ?? 'claude', model, effort, permissionMode, fast, repeat: t.repeat, time: t.time, date: t.date, days: t.days, tz: t.tz, enabled: t.enabled };
}

/** A new task starts like the "new chat" screen: the last model, effort and access used there. */
function blankBody(): Body {
  const st = readJson<Partial<AppState>>(STATE_FILE, {});
  const d = st.defaults || {};
  const zone = st.browserZone || st.schedules?.at(-1)?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { engine: 'claude', cwd: process.cwd(), model: d.model, effort: d.effort, permissionMode: d.permissionMode || 'bypassPermissions', fast: d.fast, tz: zone, enabled: true };
}

function apply(body: Body, v: Record<string, string | boolean | undefined>, readStdin: boolean) {
  const str = (k: string) => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
  if (str('name') !== undefined) body.name = str('name');
  if (str('cwd') !== undefined) body.cwd = path.resolve(str('cwd')!.replace(/^~(?=\/|$)/, os.homedir()));
  if (str('prompt') !== undefined) body.prompt = str('prompt');
  else if (str('prompt-file') !== undefined) body.prompt = fs.readFileSync(str('prompt-file')!, 'utf8');
  else if (readStdin && !process.stdin.isTTY) body.prompt = fs.readFileSync(0, 'utf8');
  const kinds = [v.daily, str('weekly') !== undefined, str('once') !== undefined].filter(Boolean).length;
  if (kinds > 1) throw new Error('Расписание одно: --daily, --weekly или --once');
  if (v.daily) body.repeat = 'daily';
  if (str('weekly') !== undefined) {
    body.repeat = 'weekly';
    body.days = parseDays(str('weekly')!);
  }
  if (str('once') !== undefined) {
    body.repeat = 'once';
    body.date = str('once');
  }
  const time = str('time');
  if (time !== undefined) {
    const m = /^(\d{1,2})[:.](\d{2})$/.exec(time.trim());
    if (!m) throw new Error(`Время — ЧЧ:ММ, а не «${time}»`);
    body.time = `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  if (str('tz')) body.tz = str('tz');
  if (str('engine') !== undefined) {
    if (!['claude', 'codex'].includes(str('engine')!)) throw new Error('--engine — claude или codex');
    if (body.engine !== str('engine')) {
      delete body.model;
      delete body.effort;
      body.fast = false;
      if (str('engine') === 'codex' && !['default', 'acceptEdits', 'plan', 'bypassPermissions'].includes(String(body.permissionMode))) body.permissionMode = 'default';
    }
    body.engine = str('engine');
  }
  if (str('model')) body.model = str('model');
  if (str('effort')) {
    const efforts = body.engine === 'codex' ? [...EFFORTS, 'none', 'minimal'] : EFFORTS;
    if (!efforts.includes(str('effort')!)) throw new Error(`effort — одно из: ${efforts.join(', ')}`);
    body.effort = str('effort');
  }
  if (str('mode')) {
    if (!MODES.includes(str('mode')!)) throw new Error(`--mode — одно из: ${MODES.join(', ')}`);
    body.permissionMode = str('mode');
  }
  if (v.fast) body.fast = true;
  if (v['no-fast']) body.fast = false;
  if (v.off) body.enabled = false;
}

// ---------- output ----------

function describe(t: ScheduledTask): string {
  if (t.repeat === 'once') {
    const [y, m, d] = (t.date || '').split('-').map(Number);
    return `один раз, ${new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })} в ${t.time}`;
  }
  const days = t.repeat === 'daily' ? WEEK : WEEK.filter((d) => t.days?.includes(d));
  const when =
    days.length === 7
      ? 'каждый день'
      : days.length === 5 && !days.includes(0) && !days.includes(6)
        ? 'по будням'
        : days.length === 1
          ? `по ${DAY_PLURAL[days[0]]}`
          : days.map((d) => DAY_SHORT[d]).join(', ');
  return `${when} в ${t.time}`;
}

const at = (ms: number, tz: string) =>
  new Date(ms).toLocaleString('ru-RU', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function print(t: ScheduledTask, withPrompt: boolean) {
  const origin = loadConfig().publicOrigins[0] || '';
  const s = t.settings;
  console.log(`${t.name}  [${t.id}]${t.enabled ? '' : '  — выключена'}`);
  console.log(`  расписание: ${describe(t)} (${t.tz})`);
  console.log(`  следующий запуск: ${t.nextRunAt ? at(t.nextRunAt, t.tz) : '—'}`);
  console.log(`  папка: ${t.cwd}`);
  console.log(`  движок: ${s.engine || 'claude'}`);
  console.log(`  модель: ${s.model || 'по умолчанию'}${s.effort ? ` · effort ${s.effort}` : ''} · доступ: ${s.permissionMode || 'default'}${s.fast ? ' · fast' : ''}`);
  if (t.lastRun) {
    const how = t.lastRun.error ? `не удался: ${t.lastRun.error}` : t.lastRun.chatId ? `${origin}/s/${t.lastRun.chatId}` : '';
    console.log(`  последний запуск: ${at(t.lastRun.at, t.tz)} — ${how}`);
  }
  if (origin) console.log(`  в вебе: ${origin}/schedules/${t.id}`);
  if (withPrompt) console.log(`  промпт:\n${t.prompt.replace(/^/gm, '    ')}`);
}

// ---------- commands ----------

export async function scheduleCli(argv: string[]) {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      cwd: { type: 'string' },
      prompt: { type: 'string' },
      'prompt-file': { type: 'string' },
      daily: { type: 'boolean' },
      weekly: { type: 'string' },
      once: { type: 'string' },
      time: { type: 'string' },
      tz: { type: 'string' },
      engine: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      mode: { type: 'string' },
      fast: { type: 'boolean' },
      'no-fast': { type: 'boolean' },
      off: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const [cmd, key] = positionals;
  switch (cmd) {
    case 'list':
    case 'ls': {
      const tasks = await list();
      if (v.json) console.log(JSON.stringify(tasks, null, 2));
      else if (!tasks.length) console.log('Задач нет.');
      else
        tasks.forEach((t, i) => {
          if (i) console.log('');
          print(t, false);
        });
      break;
    }
    case 'show': {
      const t = find(await list(), key);
      if (v.json) console.log(JSON.stringify(t, null, 2));
      else print(t, true);
      break;
    }
    case 'add': {
      const body = blankBody();
      apply(body, v, true);
      if (!body.repeat) throw new Error('Укажите расписание: --daily, --weekly ДНИ или --once ГГГГ-ММ-ДД');
      const { task } = await call<{ task: ScheduledTask }>('POST', '/api/schedules', body);
      console.log('✔ Задача создана\n');
      print(task, false);
      break;
    }
    case 'edit': {
      const old = find(await list(), key);
      const body = bodyOf(old);
      apply(body, v, false);
      const { task } = await call<{ task: ScheduledTask }>('POST', `/api/schedules/${old.id}`, body);
      console.log('✔ Задача изменена\n');
      print(task, false);
      break;
    }
    case 'on':
    case 'off': {
      const t = find(await list(), key);
      const { task } = await call<{ task: ScheduledTask }>('POST', `/api/schedules/${t.id}/enabled`, { enabled: cmd === 'on' });
      console.log(cmd === 'on' ? '✔ Задача включена\n' : '✔ Задача выключена\n');
      print(task, false);
      break;
    }
    case 'run': {
      const t = find(await list(), key);
      const { id } = await call<{ id: string }>('POST', `/api/schedules/${t.id}/run`);
      const origin = loadConfig().publicOrigins[0] || '';
      console.log(`✔ «${t.name}» запущена: ${origin ? `${origin}/s/${id}` : id}`);
      break;
    }
    case 'rm':
    case 'delete': {
      const t = find(await list(), key);
      await call('POST', `/api/schedules/${t.id}/delete`);
      console.log(`✔ Задача «${t.name}» удалена`);
      break;
    }
    default:
      console.log(HELP);
  }
}
