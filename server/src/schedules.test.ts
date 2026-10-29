import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import Fastify from 'fastify';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-schedules-'));
process.env.CLAUDE_WEB_CONFIG_DIR = dir;
process.env.CLAUDE_WEB_DATA_DIR = dir;
const { Scheduler, registerScheduleRoutes } = await import('./schedules.ts');
const { state } = await import('./state.ts');
const { scheduleCli } = await import('./schedule-cli.ts');
const { CONTROL_SOCKET } = await import('./config.ts');
const body = { name: 'Тест', cwd: dir, prompt: 'Проверить', repeat: 'daily', time: '12:00', tz: 'UTC' };

beforeEach(() => { state.data.schedules = []; });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function scheduler(launch: (task: any) => any = () => 'chat') {
  return new Scheduler({ launch, hasRoom: () => true, paused: () => false, cleanSettings: () => ({}), changed: () => {}, alert: () => {} });
}

// Catches dropping engine because the ordinary settings cleaner deliberately omits it.
test('schedule routes preserve Codex independently of the settings cleaner and default old tasks to Claude', async () => {
  const app = Fastify();
  registerScheduleRoutes(app, scheduler());
  try {
    const codex = await app.inject({ method: 'POST', url: '/api/schedules', payload: { ...body, engine: 'codex', effort: 'minimal' } });
    assert.equal(codex.json().task.settings.engine, 'codex');
    assert.equal(codex.json().task.settings.effort, 'minimal');
    const claude = await app.inject({ method: 'POST', url: '/api/schedules', payload: body });
    assert.equal(claude.json().task.settings.engine, 'claude');
    const invalid = await app.inject({ method: 'POST', url: '/api/schedules', payload: { ...body, engine: 'other' } });
    assert.equal(invalid.statusCode, 400);
  } finally { await app.close(); }
});

// Catches treating an asynchronous launcher as a chat id or forgetting launch failures.
test('scheduled run awaits Codex launch, records missing login and does not launch the same due task twice', async () => {
  let finish!: (id: string) => void;
  let calls = 0;
  const s = scheduler((t) => {
    assert.equal(t.settings.engine, 'codex');
    calls++;
    return new Promise<string>((resolve) => { finish = resolve; });
  });
  const task = s.save(undefined, { ...body, engine: 'codex' });
  assert.equal(typeof task, 'object');
  if (typeof task === 'string') return;
  task.nextRunAt = 0;
  const first = (s as any).tick();
  await (s as any).tick();
  assert.equal(calls, 1);
  finish('codex-thread');
  await first;
  assert.equal(task.lastRun?.chatId, 'codex-thread');
  assert.equal(task.lastRun?.error, undefined);

  const failed = scheduler(async () => { throw new Error('Нужен вход в Codex'); });
  task.nextRunAt = 0;
  await (failed as any).tick();
  assert.match(task.lastRun?.error || '', /Нужен вход в Codex/);
  assert.equal(task.lastRun?.chatId, undefined);
});

test('run now persists asynchronous errors and returns a route error without moving the schedule', async () => {
  const s = scheduler(async () => { throw new Error('Нужен вход в Codex'); });
  const task = s.save(undefined, { ...body, engine: 'codex' });
  if (typeof task === 'string') throw new Error(task);
  const next = task.nextRunAt;
  const app = Fastify();
  registerScheduleRoutes(app, s);
  try {
    const response = await app.inject({ method: 'POST', url: `/api/schedules/${task.id}/run`, payload: {} });
    assert.equal(response.statusCode, 409);
    assert.match(response.json().error, /Нужен вход/);
    assert.match(task.lastRun?.error || '', /Нужен вход/);
    assert.equal(task.nextRunAt, next);
  } finally { await app.close(); }
});

test('schedule CLI adds Codex, preserves it on edit, switches to Claude, and lists engine', async (t) => {
  const app = Fastify();
  registerScheduleRoutes(app, scheduler());
  const output: string[] = [];
  t.mock.method(console, 'log', (...args: any[]) => output.push(args.join(' ')));
  await app.listen({ path: CONTROL_SOCKET });
  try {
    await scheduleCli(['add', '--name', 'Codex CLI', '--cwd', dir, '--daily', '--time', '12:00', '--prompt', 'Тест', '--engine', 'codex', '--effort', 'minimal']);
    assert.equal(state.data.schedules[0]?.settings.engine, 'codex');
    await scheduleCli(['edit', 'Codex CLI', '--name', 'Переименована']);
    assert.equal(state.data.schedules[0]?.settings.engine, 'codex');
    await scheduleCli(['list']);
    assert.match(output.join('\n'), /движок: codex/);
    await scheduleCli(['edit', 'Переименована', '--engine', 'claude']);
    assert.equal(state.data.schedules[0]?.settings.engine, 'claude');
    await scheduleCli(['add', '--name', 'Claude CLI', '--daily', '--time', '12:00', '--prompt', 'Тест']);
    assert.equal(state.data.schedules[1]?.settings.engine, 'claude');
    await assert.rejects(scheduleCli(['edit', 'Переименована', '--engine', 'other']), /--engine/);
  } finally { await app.close(); }
});

// A restart requested while Codex prepares must stop the rest of this due batch.
test('scheduler checks pause again after an asynchronous launch before starting another due task', async () => {
  let paused = false;
  let finish!: (id: string) => void;
  let calls = 0;
  const s = new Scheduler({ launch: () => { calls++; return new Promise<string>((resolve) => { finish = resolve; }); }, hasRoom: () => true, paused: () => paused, cleanSettings: () => ({}), changed: () => {}, alert: () => {} });
  for (const name of ['first', 'second']) {
    const task = s.save(undefined, { ...body, name });
    if (typeof task === 'string') throw new Error(task);
    task.nextRunAt = 0;
  }
  const tick = (s as any).tick();
  paused = true;
  finish('first-chat');
  // Release any incorrectly started second launch too, so a broken implementation fails an assertion, not hangs.
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (calls > 1) finish('unexpected-chat');
  await tick;
  assert.equal(calls, 1);
  assert.equal(s.tasks[1].lastRun, undefined);
});

test('scheduler reports pending chat creation as busy before a runner exists and clears it after success or failure', async () => {
  let finish!: (id: string) => void;
  const s = scheduler(() => new Promise<string>((resolve) => { finish = resolve; }));
  const task = s.save(undefined, body);
  if (typeof task === 'string') throw new Error(task);
  assert.equal(s.hasPendingLaunch, false);
  const run = s.runNow(task);
  assert.equal(s.hasPendingLaunch, true);
  finish('chat');
  await run;
  assert.equal(s.hasPendingLaunch, false);
  const failed = scheduler(async () => { throw new Error('Нужен вход'); });
  const rejection = failed.runNow(task);
  assert.equal(failed.hasPendingLaunch, true);
  await assert.rejects(rejection, /Нужен вход/);
  assert.equal(failed.hasPendingLaunch, false);
});

test('an in-flight launch rejects task edits, removal, switching and another launch, then records its result', async () => {
  let finish!: (id: string) => void;
  const s = scheduler(() => new Promise<string>((resolve) => { finish = resolve; }));
  const task = s.save(undefined, body);
  if (typeof task === 'string') throw new Error(task);
  const next = task.nextRunAt;
  const run = s.runNow(task);
  const app = Fastify();
  registerScheduleRoutes(app, s);
  try {
    for (const [suffix, payload] of [['', { ...body, name: 'changed' }], ['/delete', {}], ['/enabled', { enabled: false }], ['/run', {}]] as const) {
      const response = await app.inject({ method: 'POST', url: `/api/schedules/${task.id}${suffix}`, payload });
      assert.ok(response.statusCode >= 400, `must reject ${suffix || 'edit'}`);
      assert.match(response.json().error, /запускается/);
    }
    finish('original-chat');
    await run;
    assert.equal(s.find(task.id), task);
    assert.equal(task.lastRun?.chatId, 'original-chat');
    assert.equal(task.nextRunAt, next);
    assert.equal(task.name, 'Тест');
    assert.equal(task.enabled, true);
    const edited = s.save(task, { ...body, name: 'after launch' });
    assert.equal(typeof edited, 'object');
    if (typeof edited !== 'string') assert.equal(edited.lastRun?.chatId, 'original-chat');
  } finally { finish('cleanup'); await run; await app.close(); }
});
