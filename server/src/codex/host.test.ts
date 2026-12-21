import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexHost } from './host.ts';
import type { Config } from '../config.ts';

const FAKE = path.join(import.meta.dirname, 'fake-appserver.ts');

/**
 * Обёртка вместо `codex`: каждый запуск пишет в launches.log время, pid, аргументы и CODEX_HOME и берёт сценарий
 * s<N>.json по номеру запуска (после последнего — последний). `fail<N>` в имени файла s<N>.json = «упасть сразу».
 */
function setup(scenarios: unknown[][], opts: { failFrom?: number; extraArgs?: () => string[]; projectEnv?: ConstructorParameters<typeof CodexHost>[0]['projectEnv']; backoffMs?: number[]; stableMs?: number; install?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-host-'));
  scenarios.forEach((s, i) => fs.writeFileSync(path.join(dir, `s${i + 1}.json`), JSON.stringify(s)));
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(
    bin,
    `#!/bin/sh
cd "${dir}"
n=$(( $(wc -l < launches.log 2>/dev/null || echo 0) + 1 ))
echo "$(date +%s%N) $$ $CODEX_HOME $*" >> launches.log
${opts.failFrom ? `[ "$n" -ge ${opts.failFrom} ] && exit 1` : ''}
s=s$n.json
[ -f "$s" ] || s=s${scenarios.length}.json
FAKE_APPSERVER_LOG="${dir}/proto$n.jsonl" exec "${process.execPath}" "${FAKE}" "$s"
`,
    { mode: 0o755 },
  );
  const codexPath = opts.install === false ? path.join(dir, 'нет-такого') : bin;
  const home = path.join(dir, 'home');
  const host = new CodexHost({
    getConfig: () => ({ codexPath }) as Config,
    codexHome: home,
    extraArgs: opts.extraArgs,
    projectEnv: opts.projectEnv,
    backoffMs: opts.backoffMs ?? [10],
    stableMs: opts.stableMs,
  });
  const launches = () => (fs.existsSync(path.join(dir, 'launches.log')) ? fs.readFileSync(path.join(dir, 'launches.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
  const proto = (n: number) => {
    const f = path.join(dir, `proto${n}.jsonl`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const done = () => {
    host.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { host, dir, home, launches, proto, done };
}

async function waitFor(cond: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('без CLI: ensure отклоняется по-русски, процесс не запускается, server() = null', async () => {
  const { host, launches, done } = setup([[]], { install: false });
  try {
    await assert.rejects(host.ensure(), /Codex не установлен/);
    assert.equal(host.server(), null);
    assert.equal(host.installed(), false);
    assert.equal(launches().length, 0);
  } finally {
    done();
  }
});

test('сам по себе хост ничего не запускает; параллельные ensure делят один процесс', async () => {
  const { host, launches, done } = setup([[]]);
  try {
    assert.equal(host.server(), null);
    host.registerRunner('t', { onServerRequest: async () => ({}) }); // раннер без ensure процесс не поднимает
    const [a, b, c] = await Promise.all([host.ensure(), host.ensure(), host.ensure()]);
    assert.equal(a, b);
    assert.equal(b, c);
    assert.equal(host.server(), a);
    assert.equal(await host.ensure(), a);
    assert.equal(launches().length, 1);
  } finally {
    done();
  }
});

test('запуск: CODEX_HOME с правами 0700 и дополнительные аргументы после app-server', async () => {
  const { host, home, launches, done } = setup([[]], { extraArgs: () => ['-c', 'a=1'] });
  try {
    fs.mkdirSync(home, { mode: 0o755 }); // уже существующая папка тоже закрывается
    await host.ensure();
    assert.equal(fs.statSync(home).mode & 0o777, 0o700);
    const [, , codexHome, ...args] = launches()[0].split(' ');
    assert.equal(codexHome, home);
    assert.deepEqual(args, ['app-server', '-c', 'a=1']);
  } finally {
    done();
  }
});

test('процесс не поднялся: ошибка «Не удалось запустить Codex», потом повторный ensure работает', async () => {
  const { host, launches, done } = setup([[]], { failFrom: 1 });
  try {
    await assert.rejects(host.ensure(), (e: Error) => e.message === 'Не удалось запустить Codex'); // без пути к бинарю
    assert.equal(host.server(), null);
    assert.equal(launches().length, 1);
    await assert.rejects(host.ensure(), /Не удалось запустить Codex/);
    assert.equal(launches().length, 2);
  } finally {
    done();
  }
});

test('каталоги скиллов проекта: после перезапуска app-server отправляются заново, сбой projectEnv отдаёт пустое окружение', async () => {
  const roots = ['/a/.claude/skills', '/b/.claude/skills'];
  const { host, proto, done } = setup([
    [{ expect: { method: 'skills/extraRoots/set', params: { extraRoots: [roots[0]] } }, reply: { result: {} } }, { expect: { method: 'skills/extraRoots/set' }, reply: { result: {} } }, { expect: { method: 'die' }, exit: 1 }],
    [],
  ], { projectEnv: (cwd) => { if (cwd === '/bad') throw new Error('x'); return { skillRoot: `${cwd}/.claude/skills`, config: { k: cwd } }; } });
  try {
    const started: unknown[] = [];
    host.onRestart((s) => started.push(s));
    const first = await host.ensure();
    assert.deepEqual(await host.threadEnv('/a'), { k: '/a' });
    assert.equal(await host.threadEnv('/bad'), undefined);
    await host.threadEnv('/a'); // тот же каталог — повторной отправки нет
    await host.threadEnv('/b');
    await assert.rejects(first.request('die'));
    await waitFor(() => started.length === 2, 'второй запуск');
    await waitFor(() => proto(2).some((m) => m.method === 'skills/extraRoots/set'), 'каталоги после перезапуска');
    assert.deepEqual(proto(2).find((m) => m.method === 'skills/extraRoots/set').params, { extraRoots: roots });
    assert.equal(proto(1).filter((m) => m.method === 'skills/extraRoots/set').length, 2);
  } finally {
    done();
  }
});

test('падение процесса: onStop, перезапуск, onRestart с новым сервером', async () => {
  const { host, launches, done } = setup([[{ expect: { method: 'die' }, exit: 1 }], []]);
  try {
    const started: unknown[] = [];
    let stops = 0;
    host.onRestart((s) => started.push(s));
    host.onStop(() => stops++);
    const first = await host.ensure();
    await assert.rejects(first.request('die'));
    await waitFor(() => started.length === 2, 'второй запуск');
    assert.equal(stops, 1);
    assert.equal(launches().length, 2);
    assert.notEqual(started[1], first);
    assert.equal(host.server(), started[1]);
  } finally {
    done();
  }
});

test('перезапуск с нарастающей паузой, пока запуск не удаётся', async () => {
  const { host, launches, done } = setup([[{ expect: { method: 'die' }, exit: 1 }]], { failFrom: 2, backoffMs: [10, 300] });
  try {
    const first = await host.ensure();
    await assert.rejects(first.request('die'));
    await waitFor(() => launches().length >= 3, 'три запуска');
    const t = launches().map((l) => Number(l.split(' ')[0]) / 1e6);
    assert.ok(t[2] - t[1] >= 280, `вторая пауза должна быть длиннее: ${t[2] - t[1]} мс`);
  } finally {
    done();
  }
});

test('нет бинаря после падения: перезапуски не крутятся', async () => {
  const { host, dir, launches, done } = setup([[{ expect: { method: 'die' }, exit: 1 }]], { backoffMs: [200] });
  try {
    const first = await host.ensure();
    fs.rmSync(path.join(dir, 'codex'));
    await assert.rejects(first.request('die'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(launches().length, 1);
    assert.equal(host['timer'], null); // таймер перезапуска не взведён и не перевзводится вхолостую
    assert.equal(host.server(), null);
  } finally {
    done();
  }
});

test('stop(): процесс завершён, перезапуска нет, ensure отклоняется', async () => {
  const { host, launches, done } = setup([[]], { backoffMs: [10] });
  try {
    await host.ensure();
    const pid = Number(launches()[0].split(' ')[1]);
    let stops = 0;
    host.onStop(() => stops++);
    host.stop();
    assert.equal(host.server(), null);
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 'процесс завершён');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(launches().length, 1);
    assert.equal(stops, 0);
    await assert.rejects(host.ensure(), /остановлен/);
  } finally {
    done();
  }
});

test('stop() во время запуска: процесс не остаётся', async () => {
  const { host, launches, done } = setup([[]]);
  try {
    const p = host.ensure();
    p.catch(() => {});
    host.stop();
    await assert.rejects(p, /остановлен/);
    const pid = Number(launches()[0].split(' ')[1]);
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 'процесс завершён');
    assert.equal(host.server(), null);
  } finally {
    done();
  }
});

test('запросы сервера: по threadId на раннер, неизвестный тред — decline', async () => {
  const { host, proto, done } = setup([
    [
      { expect: { method: 'go' }, reply: { result: {} } }, // запросы сервера — только после initialized
      { serverRequest: { method: 'item/commandExecution/requestApproval', params: { threadId: 'mine', itemId: 'i1' }, id: 'a' } },
      { serverRequest: { method: 'item/commandExecution/requestApproval', params: { threadId: 'other', itemId: 'i2' }, id: 'b' } },
      { serverRequest: { method: 'item/permissions/requestApproval', params: { itemId: 'i3' }, id: 'c' } },
    ],
  ]);
  try {
    const got: Array<[string, any]> = [];
    host.registerRunner('mine', { onServerRequest: async (m, p) => (got.push([m, p]), { decision: 'accept' }) });
    host.registerRunner('gone', { onServerRequest: async () => assert.fail('чужой раннер') });
    host.unregisterRunner('gone');
    await (await host.ensure()).request('go');
    await waitFor(() => proto(1).filter((m) => m.method === undefined).length === 3, 'три ответа');
    const byId = Object.fromEntries(proto(1).filter((m) => m.method === undefined).map((m) => [m.id, m.result]));
    assert.deepEqual(byId.a, { decision: 'accept' });
    assert.deepEqual(byId.b, { decision: 'decline' });
    assert.deepEqual(byId.c, { permissions: {}, scope: 'turn' }); // без threadId — тоже неизвестный тред
    assert.equal(got.length, 1);
    assert.equal(got[0][1].threadId, 'mine');
  } finally {
    done();
  }
});

test('unregisterRunner с другим раннером не снимает текущий', async () => {
  const { host, proto, done } = setup([
    [{ expect: { method: 'go' }, reply: { result: {} } }, { serverRequest: { method: 'item/fileChange/requestApproval', params: { threadId: 't' }, id: 'a' } }],
  ]);
  try {
    const a = { onServerRequest: async () => ({ decision: 'accept' }) };
    host.registerRunner('t', a);
    host.unregisterRunner('t', { onServerRequest: async () => ({}) });
    await (await host.ensure()).request('go');
    await waitFor(() => proto(1).some((m) => m.id === 'a'), 'ответ');
    assert.deepEqual(proto(1).find((m) => m.id === 'a').result, { decision: 'accept' });
  } finally {
    done();
  }
});

const die = { expect: { method: 'die' }, exit: 1 };

test('после стабильной работы пауза перезапуска начинается заново', async () => {
  const { host, launches, done } = setup([[die], [die], []], { backoffMs: [10, 5000], stableMs: 0 });
  try {
    const first = await host.ensure();
    await assert.rejects(first.request('die'));
    await waitFor(() => launches().length === 2 && host.server() !== null, 'второй запуск');
    await assert.rejects(host.server()!.request('die'));
    await waitFor(() => launches().length === 3 && host.server() !== null, 'третий запуск', 2000); // без сброса пауза была бы 5 с
  } finally {
    done();
  }
});

test('быстрые падения подряд пауза не сбрасывают', async () => {
  const { host, launches, done } = setup([[die], [die], []], { backoffMs: [10, 5000], stableMs: 60_000 });
  try {
    const first = await host.ensure();
    await assert.rejects(first.request('die'));
    await waitFor(() => launches().length === 2 && host.server() !== null, 'второй запуск');
    await assert.rejects(host.server()!.request('die'));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(launches().length, 2);
    assert.notEqual(host['timer'], null);
  } finally {
    done();
  }
});

test('ensure во время паузы запускает сразу и снимает таймер перезапуска', async () => {
  const { host, launches, done } = setup([[die], []], { backoffMs: [5000] });
  try {
    const first = await host.ensure();
    await assert.rejects(first.request('die'));
    assert.notEqual(host['timer'], null);
    await host.ensure();
    assert.equal(launches().length, 2);
    assert.equal(host['timer'], null);
  } finally {
    done();
  }
});

test('CLI update waits for hosted chats, then starts a new process and notifies lifecycle listeners', async () => {
  const { host, launches, done } = setup([[], []]);
  try {
    const first = await host.ensure();
    let stops = 0;
    host.onStop(() => { stops++; });
    const runner = { onServerRequest: async () => ({}) };
    host.registerRunner('active', runner);
    host.reloadWhenUnused();
    assert.equal(await host.ensure(), first);
    assert.equal(launches().length, 1);
    host.unregisterRunner('active', { onServerRequest: async () => ({}) });
    assert.equal(await host.ensure(), first, 'unregistering a different runner must not allow replacement');
    host.unregisterRunner('active', runner);
    const second = await host.ensure();
    assert.notEqual(second, first);
    assert.equal(launches().length, 2);
    assert.equal(stops, 1);
  } finally { done(); }
});

test('CLI update replaces an unused process and does not start an unused host', async () => {
  const { host, launches, done } = setup([[], []]);
  try {
    host.reloadWhenUnused();
    assert.equal(launches().length, 0);
    const first = await host.ensure();
    host.reloadWhenUnused();
    assert.notEqual(await host.ensure(), first);
    assert.equal(launches().length, 2);
    host.stop();
    host.reloadWhenUnused();
    assert.equal(launches().length, 2);
  } finally { done(); }
});

test('update during startup lets the awaiting caller register its chat before replacement', async () => {
  const { host, launches, done } = setup([[], []]);
  try {
    const starting = host.ensure();
    host.reloadWhenUnused();
    const first = await starting;
    host.registerRunner('new-chat', { onServerRequest: async () => ({}) });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await host.ensure(), first);
    assert.equal(launches().length, 1);
    host.unregisterRunner('new-chat');
    assert.notEqual(await host.ensure(), first);
    assert.equal(launches().length, 2);
  } finally { done(); }
});

test('reloadWhenUnused closes idle canReload runners immediately while keeping busy ones until idle', async () => {
  const { host, launches, done } = setup([[], []]);
  try {
    const first = await host.ensure();
    let idleClosed = false;
    let busyIdle = false;
    const idleRunner = {
      onServerRequest: async () => ({}),
      canReload: () => true,
      close() {
        idleClosed = true;
        host.unregisterRunner('idle-chat', idleRunner);
      },
    };
    const busyRunner = {
      onServerRequest: async () => ({}),
      canReload: () => busyIdle,
      close() {
        host.unregisterRunner('busy-chat', busyRunner);
      },
    };
    host.registerRunner('idle-chat', idleRunner);
    host.registerRunner('busy-chat', busyRunner);

    host.reloadWhenUnused();
    assert.equal(idleClosed, true);
    assert.equal(host.hasPendingReload(), true);
    assert.equal(await host.ensure(), first);
    assert.equal(launches().length, 1);

    busyIdle = true;
    host.reloadWhenUnused();
    await waitFor(() => !host.hasPendingReload() && launches().length === 2, 'reloaded after busy runner became idle');
    assert.notEqual(await host.ensure(), first);
  } finally { done(); }
});
