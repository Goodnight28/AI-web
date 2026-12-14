import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAccount, type CodexModelInfo } from './account.ts';
import { ChatError, CodexHistories, adoptHistory, codexRunnerFactory, codexThreadCwd, openCodexChat, parseCodexSettings, prepareCodex, resolveEngine, updateCodexSettings, withinMs, type CodexChatDeps } from './chats.ts';
import { CodexHost } from './host.ts';
import type { AppServer } from './appserver.ts';
import { RunnerManager } from '../runner.ts';
import type { Config } from '../config.ts';
import type { SessionSettings } from '../state.ts';

const FAKE = path.join(import.meta.dirname, 'fake-appserver.ts');
const T = '11111111-1111-4111-8111-111111111111';
const SRC = '22222222-2222-4222-8222-222222222222';

const MODELS = {
  data: [
    {
      model: 'gpt-x', displayName: 'GPT X', description: '', hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }],
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }], additionalSpeedTiers: ['fast'],
    },
    {
      model: 'gpt-y', displayName: 'GPT Y', description: '', hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }, { reasoningEffort: 'max', description: '' }],
      serviceTiers: [], additionalSpeedTiers: [],
    },
  ],
  nextCursor: null,
};
const loggedIn = { expect: { method: 'account/read' }, reply: { result: { account: { type: 'chatgpt', email: 'a@b.c', planType: 'plus' }, requiresOpenaiAuth: true } } };
const modelList = { expect: { method: 'model/list' }, reply: { result: MODELS } };
const turnStart = (extra: object = {}) => ({ expect: { method: 'turn/start', params: { threadId: T, ...extra } }, reply: { result: { turn: { id: 't1', status: 'inProgress' } } } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await sleep(10);
  }
}

/** Хозяин app-server с обёрткой вместо `codex` (сценарий s<N>.json по номеру запуска), каталог чатов и раннеры. */
function rig(scenarios: unknown[][], opts: { install?: boolean; maxRunners?: number; projectEnv?: ConstructorParameters<typeof CodexHost>[0]['projectEnv'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-chats-'));
  scenarios.forEach((s, i) => fs.writeFileSync(path.join(dir, `s${i + 1}.json`), JSON.stringify(s)));
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(
    bin,
    `#!/bin/sh
cd "${dir}"
n=$(( $(wc -l < launches.log 2>/dev/null || echo 0) + 1 ))
echo "$n" >> launches.log
s=s$n.json
[ -f "$s" ] || s=s${scenarios.length}.json
FAKE_APPSERVER_LOG="${dir}/proto$n.jsonl" exec "${process.execPath}" "${FAKE}" "$s"
`,
    { mode: 0o755 },
  );
  const cfg = { codexPath: opts.install === false ? path.join(dir, 'нет-такого') : bin, maxRunners: opts.maxRunners ?? 8, runnerIdleMinutes: 30 } as Config;
  const real = new CodexHost({ getConfig: () => cfg, codexHome: path.join(dir, 'home'), backoffMs: [10], projectEnv: opts.projectEnv });
  const account = new CodexAccount(() => real.server(), () => real.installed());
  const calls: string[] = [];
  const host = {
    installed: () => real.installed(),
    ensure: () => real.ensure(),
    server: () => real.server(),
    threadEnv: (cwd: string) => real.threadEnv(cwd),
    registerRunner: (id: string, r: Parameters<typeof real.registerRunner>[1]) => {
      calls.push(`reg ${id}`);
      real.registerRunner(id, r);
    },
    unregisterRunner: (id: string, r?: Parameters<typeof real.registerRunner>[1]) => {
      calls.push(`unreg ${id}`);
      real.unregisterRunner(id, r);
    },
  };
  const proto = (n: number): any[] => {
    const f = path.join(dir, `proto${n}.jsonl`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const methods = (n: number) => proto(n).map((m) => m.method);
  const factory = codexRunnerFactory(host, account);
  const runners = new RunnerManager(() => cfg, () => {}, () => {}, { codex: factory }, factory);
  const st = { data: { engines: {} as Record<string, 'claude' | 'codex'>, sessionSettings: {} as Record<string, SessionSettings>, codexDefaults: undefined as SessionSettings | undefined }, save: () => void saves++ };
  let saves = 0;
  let syncs = 0;
  const deps: CodexChatDeps = { host, account, catalog: { sync: () => void syncs++ }, state: st, runners };
  const done = () => {
    runners.closeAll();
    real.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, deps, runners, host, calls, proto, methods, st, done, saves: () => saves, syncs: () => syncs, tmp: os.tmpdir() };
}

test('создание: нет бинаря -> 409 «Codex не настроен», app-server не запускается', async () => {
  const r = rig([[]], { install: false });
  try {
    await assert.rejects(prepareCodex(r.deps), (e: any) => e instanceof ChatError && e.status === 409 && e.message === 'Codex не настроен');
    assert.equal(fs.existsSync(path.join(r.dir, 'launches.log')), false);
  } finally {
    r.done();
  }
});

test('создание: нет входа -> 409 «Нужен вход в Codex», тред не создаётся', async () => {
  const r = rig([[{ expect: { method: 'account/read' }, reply: { result: { account: null, requiresOpenaiAuth: true } } }]]);
  try {
    await assert.rejects(prepareCodex(r.deps), (e: any) => e instanceof ChatError && e.status === 409 && e.message === 'Нужен вход в Codex');
    assert.ok(!r.methods(1).includes('thread/start'));
    assert.deepEqual(r.st.data.engines, {});
  } finally {
    r.done();
  }
});

test('создание: thread/start заранее, id чата = id треда, engines и настройки записаны, resume не делается, ход идёт', async () => {
  const cwd = os.tmpdir();
  const r = rig([[
    loggedIn,
    modelList,
    { expect: { method: 'thread/start', params: { cwd, model: 'gpt-x', approvalPolicy: 'untrusted', sandbox: 'workspace-write', serviceTier: 'priority' } }, reply: { result: { thread: { id: T } } } },
    turnStart({ effort: 'high', serviceTier: 'priority', clientUserMessageId: '33333333-3333-4333-8333-333333333333' }),
  ]]);
  try {
    const models = await prepareCodex(r.deps);
    assert.deepEqual(models.map((m) => m.value), ['gpt-x', 'gpt-y']);
    const settings = parseCodexSettings({ model: 'gpt-x', effort: 'high', fast: true }, models);
    const id = await openCodexChat(r.deps, { cwd, settings, content: 'привет', uuid: '33333333-3333-4333-8333-333333333333' });
    assert.equal(id, T);
    assert.equal(r.st.data.engines[T], 'codex');
    assert.deepEqual(r.st.data.sessionSettings[T], { model: 'gpt-x', effort: 'high', fast: true, engine: 'codex' });
    assert.deepEqual(r.st.data.codexDefaults, { model: 'gpt-x', effort: 'high', fast: true, engine: 'codex' });
    assert.ok(r.saves() >= 1);
    assert.equal(r.syncs(), 1);
    assert.equal(r.runners.get(T)?.engine, 'codex');
    assert.deepEqual(r.calls, [`reg ${T}`]);
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
    assert.ok(!r.methods(1).includes('thread/resume'), 'тред уже загружен: resume не нужен');
    assert.equal(fs.existsSync(path.join(r.dir, 'launches.log')) && fs.readFileSync(path.join(r.dir, 'launches.log'), 'utf8').trim().split('\n').length, 1);
  } finally {
    r.done();
  }
});

test('Mac chat saves its computer and sends the turn from a Mac-only directory', async () => {
  const cwd = '/Users/example/mac-only-project';
  const r = rig([[
    { expect: { method: 'thread/start', params: { cwd } }, reply: { result: { thread: { id: T } } } },
    turnStart({ cwd }),
  ]]);
  const macChats: NonNullable<CodexChatDeps['macChats']> = {};
  try {
    await openCodexChat({ ...r.deps, macChats }, { cwd, settings: {}, content: 'Read project' });
    assert.equal(macChats[T].cwd, cwd);
    assert.equal(r.st.data.engines[T], 'codex');
    assert.equal(r.st.data.codexDefaults, undefined);
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
  } finally {
    r.done();
  }
});

test('создание: goal waits for the first message/settings before automatic continuation and is not a default', async () => {
  const goal = { threadId: T, objective: 'Проверить вход', status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
  const r = rig([[
    { expect: { method: 'thread/start' }, reply: { result: { thread: { id: T } } } },
    { expect: { method: 'thread/goal/set', params: { threadId: T, objective: goal.objective, status: 'paused', origin: 'user' } }, reply: { result: { goal: { ...goal, status: 'paused' } } } },
    turnStart(),
    { expect: { method: 'thread/goal/set', params: { threadId: T, status: 'active', origin: 'user' } }, reply: { result: { goal } } },
  ]]);
  try {
    await openCodexChat(r.deps, { cwd: os.tmpdir(), settings: {}, content: 'Начни', goal: { objective: goal.objective } });
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
    assert.deepEqual(r.runners.get(T)?.state.goal, goal);
    assert.equal(r.runners.get(T)?.hasBackgroundWork, true);
    assert.equal('goal' in (r.st.data.codexDefaults || {}), false);
  } finally { r.done(); }
});

test('создание: режим разрешений уходит в approvalPolicy/sandbox', async () => {
  const cwd = os.tmpdir();
  const r = rig([[
    { expect: { method: 'thread/start', params: { approvalPolicy: 'never', sandbox: 'danger-full-access' } }, reply: { result: { thread: { id: T } } } },
    turnStart(),
  ]]);
  try {
    await openCodexChat(r.deps, { cwd, settings: { permissionMode: 'bypassPermissions' }, content: 'x' });
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
  } finally {
    r.done();
  }
});

test('создание: нет места — ошибка как у Claude ДО thread/start, брошенного треда нет', async () => {
  const r = rig([[{ expect: { method: 'thread/start' }, reply: { result: { thread: { id: T } } } }]], { maxRunners: 0 });
  try {
    await assert.rejects(openCodexChat(r.deps, { cwd: os.tmpdir(), settings: {}, content: 'x' }), (e: any) => e instanceof ChatError && e.status === 409 && e.message === r.runners.fullMessage());
    assert.ok(!r.methods(1).includes('thread/start'));
    assert.deepEqual(r.st.data.engines, {});
  } finally {
    r.done();
  }
});

test('создание: если раннер не стартовал после thread/start (место заняли), записи о чате откатываются', async () => {
  const r = rig([[{ expect: { method: 'thread/start' }, reply: { result: { thread: { id: T } } } }]]);
  const deps = { ...r.deps, runners: { hasRoom: () => true, fullMessage: () => '', get: () => undefined, start: () => { throw new Error('нет места'); } } };
  try {
    await assert.rejects(openCodexChat(deps, { cwd: os.tmpdir(), settings: {}, content: 'x' }), (e: any) => e instanceof ChatError && e.status === 409);
    assert.deepEqual(r.st.data.engines, {});
    assert.deepEqual(r.st.data.sessionSettings, {});
  } finally {
    r.done();
  }
});

test('создание: сбой чтения входа — 503 «Codex временно недоступен», а не «Нужен вход»', async () => {
  const r = rig([[{ expect: { method: 'account/read' }, reply: { error: { code: -32000, message: 'внутренний сбой' } } }]]);
  try {
    await assert.rejects(prepareCodex(r.deps), (e: any) => e instanceof ChatError && e.status === 503 && e.message === 'Codex временно недоступен');
  } finally {
    r.done();
  }
});

test('регистрация раннера у хозяина до первого ответа на запрос сервера: запрос разрешения по треду доходит до раннера', async () => {
  const cwd = os.tmpdir();
  const r = rig([[
    { expect: { method: 'thread/start' }, reply: { result: { thread: { id: T } } } },
    { ...turnStart(), serverRequest: { method: 'item/commandExecution/requestApproval', params: { threadId: T, turnId: 't1', itemId: 'c1', command: 'ls' } } },
  ]]);
  try {
    await openCodexChat(r.deps, { cwd, settings: {}, content: 'x' });
    await waitFor(() => r.runners.get(T)?.state.pending.length === 1, 'запрос разрешения у раннера (иначе хозяин отклонил его как чужой)');
  } finally {
    r.done();
  }
});

test('создание: ошибка thread/start и неожиданный id -> 502, записей нет', async () => {
  const r = rig([[{ expect: { method: 'thread/start' }, reply: { error: { code: -32000, message: 'нельзя в /home/secret/path' } } }]]);
  const r2 = rig([[{ expect: { method: 'thread/start' }, reply: { result: { thread: { id: '../etc' } } } }]]);
  try {
    // текст ошибки app-server (в нём бывают пути) клиенту не уходит
    await assert.rejects(openCodexChat(r.deps, { cwd: os.tmpdir(), settings: {}, content: 'x' }), (e: any) => e.status === 502 && e.message === 'Не удалось создать чат Codex');
    await assert.rejects(openCodexChat(r2.deps, { cwd: os.tmpdir(), settings: {}, content: 'x' }), (e: any) => e.status === 502);
    assert.deepEqual(r.st.data.engines, {});
    assert.deepEqual(r2.st.data.engines, {});
  } finally {
    r.done();
    r2.done();
  }
});

test('ответвление: thread/fork от чата, id нового чата — новый тред, настройки копируются', async () => {
  const cwd = os.tmpdir();
  const config = { 'mcp_servers.project': { command: 'project-mcp', env: { TOKEN: 'FAKE-FORK-TOKEN' } } };
  const r = rig([[
    { expect: { method: 'thread/fork', params: { threadId: SRC, cwd, excludeTurns: true, config } }, reply: { result: { thread: { id: T } } } },
    turnStart(),
  ]], { projectEnv: () => ({ config }) });
  try {
    const id = await openCodexChat(r.deps, { cwd, settings: { model: 'gpt-y' }, content: 'дальше', fromId: SRC });
    assert.equal(id, T);
    assert.equal(r.st.data.engines[T], 'codex');
    assert.equal(r.st.data.engines[SRC], undefined);
    assert.ok(!r.methods(1).includes('thread/start'));
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
    assert.ok(!r.methods(1).includes('thread/resume'));
  } finally {
    r.done();
  }
});

for (const method of ['thread/start', 'thread/fork']) test(`создание: ${method} ограничен 10 секундами, раннер после таймаута не запускается`, { timeout: 10_000 }, async (t) => {
  const r = rig([[{ expect: { method } }]]);
  try {
    const srv = await r.host.ensure();
    const request = srv.request.bind(srv);
    let entered!: () => void;
    const requested = new Promise<void>((resolve) => (entered = resolve));
    t.mock.method(srv, 'request', ((m: string, params: unknown, timeoutMs?: number) => {
      if (m !== method) return request(m, params, timeoutMs);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const p = request(m, params, timeoutMs);
      entered();
      return p;
    }) as typeof srv.request);
    let ended = false;
    const result = openCodexChat(r.deps, { cwd: os.tmpdir(), settings: {}, content: 'x', ...(method === 'thread/fork' ? { fromId: SRC } : {}) })
      .catch((e) => { ended = true; return e; });
    await requested;
    t.mock.timers.tick(10_000);
    for (let i = 0; i < 15; i++) await Promise.resolve();
    assert.equal(ended, true, 'создание завершилось ошибкой через 10 секунд');
    assert.ok(await result instanceof ChatError);
    assert.equal(r.runners.get(T), undefined);
    assert.deepEqual(r.st.data.engines, {});
  } finally {
    t.mock.timers.reset();
    r.done();
  }
});

test('чат без раннера: пустой раннер делает thread/resume один раз, перед первым ходом, а не при создании', async () => {
  const cwd = os.tmpdir();
  const r = rig([[
    { expect: { method: 'thread/resume', params: { threadId: T, cwd, excludeTurns: true } }, reply: { result: {} } },
    turnStart({ cwd }),
    { expect: { method: 'turn/steer', params: { threadId: T } }, reply: { result: { turnId: 't1' } }, async: true },
  ]]);
  try {
    await r.host.ensure();
    const runner = r.runners.start({ engine: 'codex', sessionId: T, cwd, resume: T, settings: {} });
    assert.ok(!r.methods(1).includes('thread/resume'), 'пока ничего не отправлено, resume не нужен');
    runner.send('снова');
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
    assert.equal(r.proto(1).find((m) => m.method === 'turn/start').params.cwd, cwd);
    assert.deepEqual(r.methods(1).filter((m) => m === 'thread/resume' || m === 'turn/start'), ['thread/resume', 'turn/start']);
    // повторный старт возвращает тот же раннер
    assert.equal(r.runners.start({ engine: 'codex', sessionId: T, cwd, resume: T, settings: {} }), runner);
  } finally {
    r.done();
  }
});

test('окружение проекта: config и каталог скиллов уходят в thread/start до него, каталог не дублируется', async () => {
  const cwd = os.tmpdir();
  const config = { mcp_servers: { p: { command: 'echo' } } };
  const r = rig([[
    { expect: { method: 'skills/extraRoots/set', params: { extraRoots: [`${cwd}/.claude/skills`] } }, reply: { result: {} } },
    { expect: { method: 'thread/start', params: { cwd, config } }, reply: { result: { thread: { id: T } } } },
    turnStart(),
  ]], { projectEnv: (c) => ({ config, skillRoot: `${c}/.claude/skills` }) });
  try {
    await r.host.ensure();
    await openCodexChat(r.deps, { cwd, settings: {}, content: 'x' });
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
    await r.host.threadEnv(cwd);
    assert.equal(r.methods(1).filter((m) => m === 'skills/extraRoots/set').length, 1);
  } finally {
    r.done();
  }
});

test('окружение проекта: thread/resume старого чата получает config', async () => {
  const cwd = os.tmpdir();
  const config = { mcp_servers: { p: { url: 'https://x.test/mcp' } } };
  const r = rig([[
    { expect: { method: 'thread/resume', params: { threadId: T, config } }, reply: { result: {} } },
    turnStart(),
  ]], { projectEnv: () => ({ config }) });
  try {
    await r.host.ensure();
    r.runners.start({ engine: 'codex', sessionId: T, cwd, resume: T, settings: {} }).send('снова');
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
  } finally {
    r.done();
  }
});

test('ошибка thread/resume с config: секрет из текста ошибки не попадает ни клиенту (state.error, lastResult), ни в лог', async () => {
  const cwd = os.tmpdir();
  const config = { 'mcp_servers.p': { command: 'echo', env: { K: 'SEKRET-TOKEN-777' } } };
  const r = rig([[
    { expect: { method: 'thread/resume' }, reply: { error: { code: -32600, message: 'invalid config env K=SEKRET-TOKEN-777 at /x' } } },
  ]], { projectEnv: () => ({ config }) });
  const logged = mock.method(console, 'error', () => {});
  try {
    await r.host.ensure();
    const runner = r.runners.start({ engine: 'codex', sessionId: T, cwd, resume: T, settings: {} });
    runner.send('снова');
    await waitFor(() => runner.state.error !== undefined, 'ошибка раннера');
    const all = JSON.stringify([runner.state.error, runner.state.lastResult, logged.mock.calls.map((c) => c.arguments)]);
    assert.ok(!all.includes('SEKRET-TOKEN-777'), all);
    assert.match(runner.state.error ?? '', /Не удалось продолжить чат Codex/);
    assert.ok(logged.mock.calls.some((c) => String(c.arguments.join(' ')).includes('thread/resume')), 'причина записана в лог');
  } finally {
    logged.mock.restore();
    r.done();
  }
});

test('ошибка thread/start с config: секрет не попадает ни в ответ, ни в лог', async () => {
  const config = { 'mcp_servers.p': { url: 'https://x.test', http_headers: { A: 'SEKRET-HDR-888' } } };
  const r = rig([[{ expect: { method: 'thread/start' }, reply: { error: { code: -32600, message: 'bad header SEKRET-HDR-888' } } }]], { projectEnv: () => ({ config }) });
  const logged = mock.method(console, 'error', () => {});
  try {
    await assert.rejects(openCodexChat(r.deps, { cwd: os.tmpdir(), settings: {}, content: 'x' }), (e: any) => e instanceof ChatError && !e.message.includes('SEKRET'));
    assert.ok(!JSON.stringify(logged.mock.calls.map((c) => c.arguments)).includes('SEKRET-HDR-888'));
  } finally {
    logged.mock.restore();
    r.done();
  }
});

test('окружение проекта: сбой projectEnv не мешает создать чат, config не отправляется', async () => {
  const cwd = os.tmpdir();
  const r = rig([[
    { expect: { method: 'thread/start' }, reply: { result: { thread: { id: T } } } },
    turnStart(),
  ]], { projectEnv: () => { throw new Error('секрет в тексте'); } });
  try {
    await openCodexChat(r.deps, { cwd, settings: {}, content: 'x' });
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
    const start = r.proto(1).find((m) => m.method === 'thread/start');
    assert.ok(!('config' in start.params));
  } finally {
    r.done();
  }
});

test('перезапуск app-server: старый раннер убран, регистрация снята, следующая отправка создаёт новый раннер с thread/resume', async () => {
  const cwd = os.tmpdir();
  const r = rig([
    [{ expect: { method: 'thread/start' }, reply: { result: { thread: { id: T } } } }, turnStart(), { exit: 1 }],
    [{ expect: { method: 'thread/resume', params: { threadId: T } }, reply: { result: {} } }, turnStart({ input: [{ type: 'text', text: 'после' }] })],
  ]);
  try {
    await openCodexChat(r.deps, { cwd, settings: {}, content: 'до' });
    const old = r.runners.get(T)!;
    await waitFor(() => r.runners.get(T) === undefined, 'раннер убран после падения app-server');
    assert.equal(old.state.status, 'error');
    assert.ok(r.calls.includes(`unreg ${T}`));
    // хозяин сам поднял новый процесс; маршрут делает ensure, затем создаёт раннер
    await r.host.ensure();
    const fresh = r.runners.start({ engine: 'codex', sessionId: T, cwd, resume: T, settings: {} });
    assert.notEqual(fresh, old);
    fresh.send('после');
    await waitFor(() => r.methods(2).includes('turn/start'), 'turn/start на втором процессе');
    assert.deepEqual(r.methods(2).filter((m) => m === 'thread/resume' || m === 'turn/start'), ['thread/resume', 'turn/start']);
  } finally {
    r.done();
  }
});

test('фабрика: без запущенного app-server раннер не создаётся', () => {
  const r = rig([[]], { install: false });
  try {
    assert.throws(() => r.runners.start({ engine: 'codex', sessionId: T, cwd: os.tmpdir(), settings: {} }), /Codex не запущен/);
    assert.equal(r.runners.get(T), undefined);
  } finally {
    r.done();
  }
});

// ---- настройки ----

const info = (value: string, levels: string[], fastTier?: string): CodexModelInfo => ({
  value, displayName: value, description: '', supportsEffort: levels.length > 0, supportedEffortLevels: levels, supportsFastMode: Boolean(fastTier), ...(fastTier ? { fastTier } : {}),
});
const LIST = [{ ...info('a', ['low', 'high', 'ultra'], 'priority'), isDefault: true }, info('b', ['medium']), info('c', [])];

test('настройки: допустимые значения проходят', () => {
  assert.deepEqual(parseCodexSettings({ model: 'a', effort: 'ultra', permissionMode: 'plan', fast: true }, LIST), { model: 'a', effort: 'ultra', permissionMode: 'plan', fast: true });
  assert.deepEqual(parseCodexSettings({}, LIST), {});
  assert.deepEqual(parseCodexSettings({ fast: false }, LIST), { fast: false });
});

test('настройки: недопустимое -> 400 с понятным текстом', () => {
  const bad = (raw: unknown, msg: string, current?: SessionSettings) =>
    assert.throws(() => parseCodexSettings(raw, LIST, current), (e: any) => e instanceof ChatError && e.status === 400 && e.message === msg, JSON.stringify(raw));
  bad({ model: 'b', effort: 'max' }, 'Недопустимое усилие для модели'); // уровень Claude у модели Codex
  bad({ model: 'c', effort: 'low' }, 'Недопустимое усилие для модели'); // у модели нет усилий
  bad({ effort: 'medium' }, 'Недопустимое усилие для модели'); // модель не выбрана: проверка по модели по умолчанию (a)
  bad({ effort: 'medium' }, 'Недопустимое усилие для модели', { model: 'a' }); // берётся модель чата
  bad({ effort: 5 }, 'Недопустимое усилие для модели');
  bad({ model: 'nope' }, 'Неизвестная модель Codex');
  bad({ model: 7 }, 'Неизвестная модель Codex');
  bad({ permissionMode: 'auto' }, 'Недопустимый режим разрешений'); // режим только Claude
  bad({ permissionMode: 'dontAsk' }, 'Недопустимый режим разрешений');
  bad({ fast: 'yes' }, 'Недопустимое значение быстрого режима');
  bad({ model: 'b', fast: true }, 'Быстрый режим недоступен для этой модели');
  bad({ fast: true }, 'Быстрый режим недоступен для этой модели', { model: 'b' });
});

test('fast без выбранной модели закрепляет модель по умолчанию', () => {
  assert.deepEqual(parseCodexSettings({ fast: true }, LIST), { model: 'a', fast: true });
  const models = [info('b', ['medium']), { ...info('gpt-6.1-sol', ['high'], 'priority'), isDefault: true }];
  assert.deepEqual(parseCodexSettings({ fast: true }, models), { model: 'gpt-6.1-sol', fast: true });
  assert.throws(() => parseCodexSettings({ fast: true }, []), /Быстрый режим недоступен/);
});

test('настройки: без выбранной модели усилие проверяется по модели по умолчанию; смена модели сбрасывает неподходящее', () => {
  assert.deepEqual(parseCodexSettings({ effort: 'ultra' }, LIST), { effort: 'ultra' });
  // isDefault у другой модели
  const L2 = [info('a', ['low']), { ...info('b', ['medium']), isDefault: true }];
  assert.deepEqual(parseCodexSettings({ effort: 'medium' }, L2), { effort: 'medium' });
  assert.throws(() => parseCodexSettings({ effort: 'low' }, L2), /усилие/);
  assert.throws(() => parseCodexSettings({ effort: 'low' }, []), /усилие/);
  // новая модель не знает прежнего усилия и быстрого режима
  assert.deepEqual(parseCodexSettings({ model: 'b' }, LIST, { model: 'a', effort: 'ultra', fast: true }), { model: 'b', effort: undefined, fast: false });
  // а подходящее остаётся
  assert.deepEqual(parseCodexSettings({ model: 'a' }, LIST, { model: 'b', effort: 'medium' }), { model: 'a', effort: undefined });
  assert.deepEqual(parseCodexSettings({ model: 'a' }, LIST, { model: 'b', effort: 'high' }), { model: 'a' });
  // без смены модели ничего не трогается
  assert.deepEqual(parseCodexSettings({ permissionMode: 'default' }, LIST, { model: 'b', effort: 'zzz' }), { permissionMode: 'default' });
});

// ---- истории ----

const stubServer = () => ({ request: async () => ({ thread: { turns: [] } }) }) as unknown as AppServer;
const agentDone = (id: string) => ({ method: 'item/completed', params: { threadId: 'th', turnId: 't1', item: { type: 'agentMessage', id, text: 'ответ', phase: null, memoryCitation: null, delivery: null, questions: null } } });

test('истории: одна на тред, пока жив тот же app-server; после замены — новая с другой эпохой; без сервера null', () => {
  let srv: AppServer | null = stubServer();
  const h = new CodexHistories(() => srv, () => false);
  const a = h.forId('th')!;
  assert.equal(h.forId('th'), a);
  assert.notEqual(h.forId('other'), a);
  const old = srv;
  srv = stubServer();
  const b = h.forId('th')!;
  assert.notEqual(b, a);
  assert.equal(b.epoch, a.epoch + 1);
  assert.equal(h.forId('th'), b);
  srv = null;
  assert.equal(h.forId('th'), null);
  srv = old;
  assert.notEqual(h.forId('th'), b); // сервер снова другой — ещё одна замена
  assert.equal(h.forId('th')!.epoch, b.epoch + 1);
});

test('истории: при переполнении выбрасываются только неиспользуемые', () => {
  const srv = stubServer();
  const busy = new Set(['keep']);
  const h = new CodexHistories(() => srv, (id) => busy.has(id), 3);
  const keep = h.forId('keep')!;
  const x = h.forId('x')!;
  h.forId('y');
  h.forId('z'); // третий уже был: освобождаем место
  assert.equal(h.forId('keep'), keep);
  assert.notEqual(h.forId('x'), x);
});

test('уведомление: сначала запись в историю, потом проверка ленты подписчиков', async () => {
  const srv = stubServer();
  const h = new CodexHistories(() => srv, () => false);
  const seen: number[] = [];
  await h.notify('th', agentDone('a1'), async (id) => {
    assert.equal(id, 'th');
    seen.push(h.forId('th')!.total);
  });
  assert.deepEqual(seen, [1]);
  // app-server не запущен: истории нет, лента не проверяется
  const none = new CodexHistories(() => null, () => false);
  let called = false;
  await none.notify('th', agentDone('a2'), async () => void (called = true));
  assert.equal(called, false);
});

test('уведомление userMessage: раннер опознаёт сообщение до записи, история даёт наш uuid (в том числе при чтении)', async () => {
  const srv = stubServer();
  const claimed: string[] = [];
  const map: Record<string, string> = {};
  const h = new CodexHistories(() => srv, () => false, 50, {
    claim: (id, item) => {
      claimed.push(`${id}:${item.id}`);
      map[item.id] = 'ours-1';
    },
    uuidOf: (_id, itemId) => map[itemId],
  });
  const um = { type: 'userMessage', id: 'i1', clientId: null, content: [{ type: 'text', text: 'привет', text_elements: [] }] };
  await h.notify('th', { method: 'item/started', params: { threadId: 'th', turnId: 't1', item: um } }, async () => {});
  await h.notify('th', { method: 'item/completed', params: { threadId: 'th', turnId: 't1', item: um } }, async () => {});
  await h.notify('th', agentDone('a1'), async () => {}); // не userMessage: опознавать нечего
  assert.deepEqual(claimed, ['th:i1']);
  const items = (await h.forId('th')!.window({ tail: 5 })).items;
  assert.equal(items[0].uuid, 'ours-1');
});

test('уведомление без подписчиков создаёт историю и пишет в неё', async () => {
  const srv = stubServer();
  const h = new CodexHistories(() => srv, () => false);
  await h.notify('th', agentDone('a1'), async () => {});
  await h.notify('th', agentDone('a1'), async () => {}); // дубль по id
  await h.notify('th', agentDone('a2'), async () => {});
  assert.equal(h.forId('th')!.total, 2);
});

test('withinMs: ответ вовремя — как есть, зависший — 504, ошибка проходит', async () => {
  assert.equal(await withinMs(Promise.resolve(5), 1000, 'долго'), 5);
  await assert.rejects(withinMs(new Promise(() => {}), 20, 'долго'), (e: any) => e instanceof ChatError && e.status === 504 && e.message === 'долго');
  await assert.rejects(withinMs(Promise.reject(new Error('упало')), 1000, 'долго'), /упало/);
});

// ---- движок чата, настройки, лента ----

test('resolveEngine: известный чат Claude не поднимает app-server; Codex по состоянию; неизвестный id — Claude (маршрут вернёт 404)', async () => {
  const calls: string[] = [];
  const mk = (o: { engines?: Record<string, 'codex'>; claude?: Set<string>; codex?: Set<string>; installed?: boolean; ensureFails?: boolean } = {}) => {
    const codex = o.codex ?? new Set<string>();
    return {
      engineOf: (id: string) => (o.engines?.[id] === 'codex' || codex.has(id) ? ('codex' as const) : ('claude' as const)),
      claudeHas: (id: string) => (o.claude ?? new Set()).has(id),
      refreshClaude: async () => void calls.push('refreshClaude'),
      codexInstalled: () => o.installed ?? true,
      ensureCodex: async () => { calls.push('ensure'); if (o.ensureFails) throw new Error('x'); },
      refreshCodex: async () => void calls.push('refreshCodex'),
    };
  };
  assert.equal(await resolveEngine(mk({ claude: new Set(['c1']) }), 'c1'), 'claude');
  assert.deepEqual(calls.splice(0), [], 'известный Claude-чат: ни обновления, ни app-server');
  assert.equal(await resolveEngine(mk({ engines: { x1: 'codex' } }), 'x1'), 'codex');
  assert.deepEqual(calls.splice(0), []);
  assert.equal(await resolveEngine(mk(), 'unknown'), 'claude');
  assert.deepEqual(calls.splice(0), ['refreshClaude', 'ensure', 'refreshCodex']);
  assert.equal(await resolveEngine(mk({ installed: false }), 'unknown'), 'claude');
  assert.deepEqual(calls.splice(0), ['refreshClaude'], 'без CLI app-server не поднимается');
  assert.equal(await resolveEngine(mk({ ensureFails: true }), 'unknown'), 'claude');
  assert.deepEqual(calls.splice(0), ['refreshClaude', 'ensure']);
  // чат Codex, о котором знает только каталог app-server (создан не здесь)
  const codex = new Set<string>();
  const p = { ...mk({ codex }), refreshCodex: async () => void codex.add('cx') };
  assert.equal(await resolveEngine(p, 'cx'), 'codex');
});

test('codexThreadCwd: папка из thread/read без ходов; ошибка и пустое — null', async () => {
  const srv = (res: unknown, fail = false) => ({ request: async (m: string, p: any) => { assert.equal(m, 'thread/read'); assert.equal(p.includeTurns, false); if (fail) throw new Error('нет'); return res; } }) as unknown as AppServer;
  assert.equal(await codexThreadCwd(srv({ thread: { cwd: '/w' } }), T), '/w');
  assert.equal(await codexThreadCwd(srv({ thread: { cwd: '' } }), T), null);
  assert.equal(await codexThreadCwd(srv({}), T), null);
  assert.equal(await codexThreadCwd(srv(null, true), T), null);
});

test('настройки маршрута: порядок «сохранить, потом раннер», effort только когда пришёл или сбрасывается', async () => {
  const r = rig([[modelList, modelList, modelList, modelList]]);
  try {
    r.st.data.sessionSettings[T] = { model: 'gpt-x', effort: 'high', engine: 'codex' };
    const log: string[] = [];
    const fakeRunner = {
      setModel: async (m: string) => void log.push(`model ${m} saved=${r.st.data.sessionSettings[T].model}`),
      setEffort: async (e: unknown) => void log.push(`effort ${e}`),
      setPermissionMode: async (m: string) => void log.push(`mode ${m}`),
      setFast: async (f: boolean) => void log.push(`fast ${f}`),
    };
    const deps = { ...r.deps, runners: { ...r.deps.runners, get: () => fakeRunner as any } };
    const out = await updateCodexSettings(deps, T, { model: 'gpt-y', permissionMode: 'plan' });
    // gpt-y не знает прежнего усилия 'high': сбрасывается и у раннера
    assert.deepEqual(log, ['model gpt-y saved=gpt-y', 'effort undefined', 'mode plan']);
    assert.deepEqual(out, { model: 'gpt-y', effort: undefined, permissionMode: 'plan', engine: 'codex' });
    log.length = 0;
    await updateCodexSettings(deps, T, { effort: 'max' });
    assert.deepEqual(log, ['effort max']);
    assert.deepEqual(r.st.data.codexDefaults, { model: 'gpt-y', effort: 'max', permissionMode: 'plan', engine: 'codex' });
    log.length = 0;
    await updateCodexSettings(deps, T, { fast: false });
    assert.deepEqual(log, ['fast false']);
    // недопустимое — ничего не сохраняется и раннер не вызывается
    log.length = 0;
    const before = JSON.stringify(r.st.data.sessionSettings[T]);
    const saves = r.saves();
    await assert.rejects(updateCodexSettings(deps, T, { effort: 'ultra' }), (e: any) => e.status === 400);
    assert.deepEqual(log, []);
    assert.equal(JSON.stringify(r.st.data.sessionSettings[T]), before);
    assert.equal(r.saves(), saves);
  } finally {
    r.done();
  }
});

test('быстрый режим без выбранной модели: fast закрепляет модель, ход идёт с serviceTier', async () => {
  const cwd = os.tmpdir();
  const r = rig([[modelList, turnStart({ model: 'gpt-x', serviceTier: 'priority' }), modelList]]);
  try {
    await r.host.ensure();
    r.st.data.sessionSettings[T] = { engine: 'codex' };
    const runner = r.runners.start({ engine: 'codex', sessionId: T, cwd, threadLoaded: true, settings: {} });
    await updateCodexSettings(r.deps, T, { fast: true });
    assert.equal(r.st.data.sessionSettings[T].model, 'gpt-x');
    assert.deepEqual(runner.state.fast, { state: 'on' });
    runner.send('поехали');
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start с serviceTier');
    // fast у модели без быстрого уровня — 400
    await assert.rejects(updateCodexSettings(r.deps, T, { model: 'gpt-y', fast: true }), (e: any) => e.status === 400);
  } finally {
    r.done();
  }
});

test('лента: первая история — reset ждавшим; замена после перезапуска app-server — reset всем; та же — ничего; закрыта — не принимается', async () => {
  const srv = stubServer();
  const mk = (): any => ({ sessionId: 's', closed: false, idx: undefined, waiting: new Set(['w1', 'w2']) });
  const out: string[] = [];
  const io = {
    markSent: () => void out.push('mark'),
    broadcast: (_f: unknown, m: any) => void out.push(`all:${m.type}:${m.epoch}`),
    sendTo: (c: string, m: any) => void out.push(`${c}:${m.type}:${m.epoch}`),
  };
  const feed = mk();
  const h1 = new CodexHistories(() => srv, () => false).forId('s')!;
  assert.equal(await adoptHistory(feed, h1, io), 'adopted');
  assert.deepEqual(out.splice(0), ['mark', 'w1:reset:0', 'w2:reset:0']);
  assert.equal(feed.waiting.size, 0);
  assert.equal(feed.idx, h1);
  assert.equal(await adoptHistory(feed, h1, io), 'same');
  assert.deepEqual(out, []);
  // новая история (после перезапуска) — другая эпоха, reset всем подписчикам
  const h2 = new CodexHistories(() => srv, () => false).forId('s')!;
  h2.epoch = h1.epoch + 1;
  assert.equal(await adoptHistory(feed, h2, io), 'adopted');
  assert.deepEqual(out.splice(0), ['mark', 'all:reset:1']);
  assert.equal(feed.idx, h2);
  // закрыли ленту, пока история читалась
  const closing = mk();
  const slow = { update: async () => void (closing.closed = true), epoch: 0 } as any;
  assert.equal(await adoptHistory(closing, slow, io), 'closed');
  assert.equal(closing.idx, undefined);
  assert.deepEqual(out, []);
});

for (const workspace of [undefined, 'vps'] as const) test(`connected computer uses the generic MCP for a ${workspace ?? 'Mac'} project and persists settings only for this chat`, async () => {
  const binding = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const r = rig([[
    { expect: { method: 'thread/start' }, reply: { result: { thread: { id: T } } } },
    turnStart(),
  ]]);
  const bound: string[] = [];
  try {
    await openCodexChat({ ...r.deps, bindComputer: (id, session) => bound.push(id + ':' + session) }, { cwd: r.tmp, settings: { computerBinding: binding, computerWorkspace: workspace, permissionMode: 'default' }, content: 'Read the project' });
    await waitFor(() => r.methods(1).includes('turn/start'), 'turn/start');
    const start = r.proto(1).find((item) => item.method === 'thread/start');
    assert.deepEqual(start.params.config['mcp_servers.computer'].args.slice(-3), ['computer', 'mcp', binding]);
    assert.equal(start.params.cwd, r.tmp);
    assert.match(start.params.config.developer_instructions, workspace === 'vps' ? /native working directory on the VPS/ : /not the project/);
    assert.deepEqual(bound, [binding + ':' + T]);
    assert.equal(r.st.data.sessionSettings[T].computerBinding, binding);
    assert.equal(r.st.data.sessionSettings[T].computerWorkspace, workspace);
    assert.equal(r.st.data.codexDefaults?.computerBinding, undefined);
    assert.equal(r.st.data.codexDefaults?.computerWorkspace, undefined);
  } finally { r.done(); }
});

test('Linear draft gets one read-only result without project MCPs or changes to chat defaults', async () => {
  const text = '{"title":"test","description":"draft"}';
  const r = rig([[
    { expect: { method: 'thread/start', params: { model: 'gpt-x', approvalPolicy: 'never', sandbox: 'read-only' } }, reply: { result: { thread: { id: T } } } },
    { ...turnStart({ model: 'gpt-x', effort: 'high', approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } }), emit: [
      { method: 'turn/started', params: { threadId: T, turn: { id: 't1' } } },
      { method: 'item/completed', params: { threadId: T, turnId: 't1', item: { type: 'agentMessage', id: 'a', text } } },
      { method: 'turn/completed', params: { threadId: T, turn: { id: 't1', status: 'completed' } } },
    ] },
  ]], { projectEnv: async () => { throw new Error('must not inherit tools'); } });
  try {
    let output: string | undefined;
    const draft = { signal: new AbortController().signal, finish: (value?: string) => { output = value; } };
    await openCodexChat(r.deps, { cwd: r.dir, settings: { model: 'gpt-x', effort: 'high', permissionMode: 'plan' }, content: 'draft', draft });
    await waitFor(() => output !== undefined, 'result');
    assert.equal(output, text);
    const config = r.proto(1).find(x => x.method === 'thread/start').params.config;
    assert.deepEqual(config.mcp_servers, {});
    assert.equal(config['features.shell_tool'], false);
    assert.deepEqual(r.st.data.sessionSettings[T], { model: 'gpt-x', effort: 'high', permissionMode: 'plan', engine: 'codex' });
    assert.equal(r.st.data.codexDefaults, undefined);
  } finally { r.done(); }
});
