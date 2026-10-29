import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexConfigArgs, codexThreadConfig, mcpFrom, projectSkillRoot, redactConfig, syncCodexEnv } from './env-sync.ts';

/** Временные «~/.claude», «~/.claude.json» и codex-home. */
function rig(o: { claudeMd?: string; skills?: Record<string, string | null>; json?: unknown } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-env-'));
  const claudeDir = path.join(dir, 'claude');
  const codexHome = path.join(dir, 'codex');
  const claudeJson = path.join(dir, 'claude.json');
  fs.mkdirSync(claudeDir);
  if (o.claudeMd !== undefined) fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), o.claudeMd);
  for (const [n, body] of Object.entries(o.skills ?? {})) {
    fs.mkdirSync(path.join(claudeDir, 'skills', n), { recursive: true });
    if (body !== null) fs.writeFileSync(path.join(claudeDir, 'skills', n, 'SKILL.md'), body);
  }
  if (o.json !== undefined) fs.writeFileSync(claudeJson, JSON.stringify(o.json));
  const args = { claudeDir, claudeJson, codexHome };
  return { dir, args, claudeDir, codexHome, claudeJson, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('инструкции: симлинк на CLAUDE.md, повтор не пересоздаёт ссылку, правки видны сразу', () => {
  const r = rig({ claudeMd: 'Правило: claude-web restart\n' });
  try {
    assert.equal(syncCodexEnv(r.args).instructions, true);
    const f = path.join(r.codexHome, 'AGENTS.md');
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(fs.lstatSync(f).isSymbolicLink());
    assert.equal(fs.readlinkSync(f), path.join(r.claudeDir, 'CLAUDE.md'));
    assert.ok(text.endsWith('Правило: claude-web restart\n'));
    const ino = fs.statSync(f).ino;
    syncCodexEnv(r.args);
    assert.equal(fs.statSync(f).ino, ino, 'без изменений файл не пересоздаётся');
    assert.equal(fs.readFileSync(f, 'utf8'), text);
    fs.writeFileSync(path.join(r.claudeDir, 'CLAUDE.md'), 'Новое\n');
    syncCodexEnv(r.args);
    assert.ok(fs.readFileSync(f, 'utf8').endsWith('Новое\n'));
    assert.deepEqual(fs.readdirSync(r.codexHome).filter((n) => n.endsWith('.tmp')), []);
  } finally {
    r.done();
  }
});

test('инструкции: нет CLAUDE.md — нет AGENTS.md; сгенерированный убирается, чужой остаётся', () => {
  const r = rig({ claudeMd: 'x' });
  try {
    const f = path.join(r.codexHome, 'AGENTS.md');
    syncCodexEnv(r.args);
    assert.ok(fs.existsSync(f));
    fs.rmSync(path.join(r.claudeDir, 'CLAUDE.md'));
    assert.equal(syncCodexEnv(r.args).instructions, false);
    assert.equal(fs.existsSync(f), false);
    fs.writeFileSync(f, 'мои правила');
    syncCodexEnv(r.args);
    assert.equal(fs.readFileSync(f, 'utf8'), 'мои правила');
  } finally {
    r.done();
  }
});

test('скиллы: симлинки на каталоги с SKILL.md; без SKILL.md, скрытые и файлы пропускаются; устаревшие убираются, чужое остаётся', () => {
  const r = rig({ skills: { a: 'x', b: 'y', empty: null, '.hidden': 'z' } });
  try {
    fs.writeFileSync(path.join(r.claudeDir, 'skills', 'file.txt'), '');
    fs.mkdirSync(path.join(r.codexHome, 'skills', '.system'), { recursive: true });
    fs.mkdirSync(path.join(r.codexHome, 'skills', 'mine'));
    const other = path.join(r.dir, 'elsewhere');
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(r.codexHome, 'skills', 'foreign'));
    assert.deepEqual(syncCodexEnv(r.args).skills.sort(), ['a', 'b']);
    const link = (n: string) => fs.readlinkSync(path.join(r.codexHome, 'skills', n));
    assert.equal(link('a'), path.join(r.claudeDir, 'skills', 'a'));
    assert.ok(fs.existsSync(path.join(r.codexHome, 'skills', 'b', 'SKILL.md')));
    assert.deepEqual(fs.readdirSync(path.join(r.codexHome, 'skills')).sort(), ['.system', 'a', 'b', 'foreign', 'mine']);
    // повтор — то же самое; удалённый у Claude скилл исчезает и у Codex
    assert.deepEqual(syncCodexEnv(r.args).skills.sort(), ['a', 'b']);
    fs.rmSync(path.join(r.claudeDir, 'skills', 'b'), { recursive: true });
    assert.deepEqual(syncCodexEnv(r.args).skills, ['a']);
    assert.deepEqual(fs.readdirSync(path.join(r.codexHome, 'skills')).sort(), ['.system', 'a', 'foreign', 'mine']);
  } finally {
    r.done();
  }
});

test('скиллы: чужой каталог с тем же именем не затирается; нет каталога скиллов Claude — пусто', () => {
  const r = rig({ skills: { a: 'x' } });
  try {
    fs.mkdirSync(path.join(r.codexHome, 'skills', 'a'), { recursive: true });
    fs.writeFileSync(path.join(r.codexHome, 'skills', 'a', 'SKILL.md'), 'моё');
    assert.deepEqual(syncCodexEnv(r.args).skills, []);
    assert.equal(fs.readFileSync(path.join(r.codexHome, 'skills', 'a', 'SKILL.md'), 'utf8'), 'моё');
  } finally {
    r.done();
  }
  const e = rig();
  try {
    assert.deepEqual(syncCodexEnv(e.args), { instructions: false, skills: [], mcp: [] });
  } finally {
    e.done();
  }
});

const SERVERS = {
  fs: { type: 'stdio', command: 'npx', args: ['-y', 'srv', 'a"b'], env: { TOKEN: 'sekret"1', N: 5 } },
  web: { type: 'http', url: 'https://h.test/mcp', headers: { Authorization: 'Bearer zzz' } },
  'claude.ai Gmail': { type: 'http', url: 'https://g.test' },
  sse: { type: 'sse', url: 'https://s.test/sse' },
  empty: { type: 'stdio' },
  'a b': { command: 'x' },
  'a_b': { command: 'dup' },
};

/** Перехват console.error: возвращает записанные строки. */
function logs() {
  const m = mock.method(console, 'error', () => {});
  return { lines: () => m.mock.calls.map((c) => c.arguments.join(' ')), restore: () => m.mock.restore() };
}

test('MCP: stdio и http переносятся, claude.ai, sse и записи без command/url пропускаются, имена приводятся к [A-Za-z0-9_-]', () => {
  assert.deepEqual(mcpFrom(SERVERS, {}), {
    fs: { command: 'npx', args: ['-y', 'srv', 'a"b'], env: { TOKEN: 'sekret"1' } },
    web: { url: 'https://h.test/mcp', http_headers: { Authorization: 'Bearer zzz' } },
    a_b: { command: 'x' },
  });
  assert.deepEqual(mcpFrom(null), {});
  assert.deepEqual(mcpFrom([1]), {});
});

test('секреты: в аргументах app-server нет значений env/headers, они только в config треда (глобальные + проект, проект главнее)', () => {
  const r = rig({
    json: {
      mcpServers: { ...SERVERS, g: { command: 'g', env: { K: 'GLOBALSECRET' } } },
      projects: { '/p': { mcpServers: { g: { command: 'proj', env: { K: 'PROJSECRET' } }, loc: { url: 'https://l.test', headers: { H: 'LOCSECRET' } } } } },
    },
  });
  try {
    const args = codexConfigArgs();
    assert.deepEqual(args, ['-c', 'project_doc_fallback_filenames=["CLAUDE.md"]']);
    const cfg = codexThreadConfig({ claudeJson: r.claudeJson, cwd: '/p' }) as any;
    assert.deepEqual(Object.keys(cfg).sort(), ['mcp_servers.a_b', 'mcp_servers.fs', 'mcp_servers.g', 'mcp_servers.loc', 'mcp_servers.web']);
    assert.deepEqual(cfg['mcp_servers.fs'].env, { TOKEN: 'sekret"1' });
    assert.deepEqual(cfg['mcp_servers.web'].http_headers, { Authorization: 'Bearer zzz' });
    assert.deepEqual(cfg['mcp_servers.g'], { command: 'proj', env: { K: 'PROJSECRET' } });
    assert.deepEqual(cfg['mcp_servers.loc'], { url: 'https://l.test', http_headers: { H: 'LOCSECRET' } });
    // другая папка — только глобальные; без серверов config нет
    assert.deepEqual((codexThreadConfig({ claudeJson: r.claudeJson, cwd: '/other' }) as any)['mcp_servers.g'], { command: 'g', env: { K: 'GLOBALSECRET' } });
    assert.deepEqual(codexThreadConfig({ claudeJson: r.claudeJson, cwd: '/p' }), cfg, 'повтор даёт то же');
    assert.deepEqual(syncCodexEnv(r.args).mcp.sort(), ['a_b', 'fs', 'g', 'web']);
  } finally {
    r.done();
  }
});

test('config: нет файла, пустые серверы или чужая папка — undefined; BOM в начале файла срезается', () => {
  const r = rig();
  const l = logs();
  try {
    assert.equal(codexThreadConfig({ claudeJson: r.claudeJson, cwd: '/x' }), undefined);
    fs.writeFileSync(r.claudeJson, '\uFEFF' + JSON.stringify({ mcpServers: { a: { command: 'a' } } }));
    assert.deepEqual(codexThreadConfig({ claudeJson: r.claudeJson, cwd: '/x' }), { 'mcp_servers.a': { command: 'a' } });
    assert.deepEqual(l.lines(), []);
  } finally {
    l.restore();
    r.done();
  }
});

test('config: битый JSON — окружение пустое, в логе нет содержимого файла', () => {
  const r = rig();
  const l = logs();
  try {
    fs.writeFileSync(r.claudeJson, '{ "mcpServers": SEKRETNOE');
    assert.equal(codexThreadConfig({ claudeJson: r.claudeJson, cwd: '/x' }), undefined);
    const out = l.lines();
    assert.equal(out.length, 1);
    assert.ok(!out[0].includes('SEKRETNOE'));
  } finally {
    l.restore();
    r.done();
  }
});

test('${VAR} и ${VAR:-default} раскрываются в command, args, env, url, headers; нет значения — сервер пропущен, лог без значений', () => {
  const l = logs();
  try {
    const env = { BIN: '/usr/bin/x', TOK: 'T0K', EMPTY: '' };
    const got = mcpFrom(
      {
        ok: { command: '${BIN}', args: ['--k=${TOK}', '${NOPE:-dflt}', '${EMPTY:-d2}', '${EMPTY}'], env: { A: 'pre-${TOK}-post' } },
        web: { url: 'https://${HOST:-h.test}/m', headers: { Authorization: 'Bearer ${TOK}' } },
        bad1: { command: 'x', args: ['${MISSING}'] },
        bad2: { command: 'x', env: { A: '${MISSING}' } },
        bad3: { url: 'https://h/${MISSING}' },
        bad4: { url: 'https://h', headers: { A: '${MISSING}' } },
        bad5: { command: '${MISSING}' },
        after: { command: 'z' },
      },
      env,
    );
    assert.deepEqual(got, {
      ok: { command: '/usr/bin/x', args: ['--k=T0K', 'dflt', '', ''], env: { A: 'pre-T0K-post' } },
      web: { url: 'https://h.test/m', http_headers: { Authorization: 'Bearer T0K' } },
      after: { command: 'z' },
    });
    const out = l.lines();
    assert.equal(out.length, 5);
    assert.ok(out.every((x) => /bad[1-5]/.test(x) && !x.includes('MISSING') && !x.includes('T0K')));
  } finally {
    l.restore();
  }
});

test('странные символы: одинокий суррогат чинится, NUL — сервер пропущен с логом без значения, остальные работают', () => {
  const l = logs();
  try {
    const got = mcpFrom({
      sur: { command: 'x', env: { K: 'a\uD800b\u007f' } },
      nul: { command: 'x', args: ['SEKRET\0'] },
      nulKey: { command: 'x', env: { 'K\0': 'v' } },
      fine: { command: 'y' },
    }, {});
    assert.deepEqual(got, { sur: { command: 'x', env: { K: 'a\uFFFDb\u007f' } }, fine: { command: 'y' } });
    assert.equal(JSON.stringify(got), JSON.stringify(JSON.parse(JSON.stringify(got))), 'JSON без одиноких суррогатов');
    const out = l.lines();
    assert.equal(out.length, 2);
    assert.ok(out.every((x) => !x.includes('SEKRET')));
  } finally {
    l.restore();
  }
});

test('чужой AGENTS.md в codex-home не затирается (лог без содержимого), наш обновляется, нет файла — создаётся', () => {
  const r = rig({ claudeMd: 'из Claude' });
  const l = logs();
  try {
    const f = path.join(r.codexHome, 'AGENTS.md');
    fs.mkdirSync(r.codexHome, { recursive: true });
    fs.writeFileSync(f, 'МОИ ПРАВИЛА');
    assert.equal(syncCodexEnv(r.args).instructions, false);
    assert.equal(fs.readFileSync(f, 'utf8'), 'МОИ ПРАВИЛА');
    assert.equal(l.lines().length, 1);
    assert.ok(!l.lines()[0].includes('МОИ ПРАВИЛА') && !l.lines()[0].includes('из Claude'));
    fs.rmSync(f);
    assert.equal(syncCodexEnv(r.args).instructions, true);
    fs.writeFileSync(path.join(r.claudeDir, 'CLAUDE.md'), 'новое');
    assert.equal(syncCodexEnv(r.args).instructions, true);
    assert.ok(fs.readFileSync(f, 'utf8').endsWith('новое'));
  } finally {
    l.restore();
    r.done();
  }
});

test('redactConfig: значения config (в т.ч. вложенные) заменяются, длинные раньше коротких', () => {
  const cfg = { 'mcp_servers.a': { command: 'run', args: ['abc'], env: { K: 'abcdef' } } };
  assert.equal(redactConfig('ошибка abcdef и abc, run', cfg), 'ошибка *** и ***, ***');
  assert.equal(redactConfig('текст', undefined), 'текст');
});

test('redactConfig: экранированные значения скрыты, короткие не разрушают слова ошибки', () => {
  const secret = 'quoted"and\\backslash';
  const cfg = { 'mcp_servers.p': { env: { TOKEN: secret, SHORT: 'a' } } };
  const text = `failed config: ${JSON.stringify(secret)}; raw=${secret}; short="a"`;
  const redacted = redactConfig(text, cfg);
  assert.equal(redacted, 'failed config: "***"; raw=***; short="***"');
});

test('MCP: неподдерживаемый транспорт не предупреждает об отсутствующей переменной, имена из прототипа сохраняются', () => {
  const l = logs();
  try {
    const got = mcpFrom(JSON.parse('{"constructor":{"command":"run"},"toString":{"command":"run"},"__proto__":{"command":"run"},"sse":{"type":"sse","url":"https://x.test/${MISSING}"}}'), {});
    assert.deepEqual(Object.keys(got).sort(), ['__proto__', 'constructor', 'toString']);
    assert.equal(Object.getPrototypeOf(got), Object.prototype);
    assert.deepEqual(l.lines(), []);
  } finally {
    l.restore();
  }
});

test('MCP: невалидный проектный сервер не подменяется одноимённым глобальным', () => {
  const r = rig({ json: {
    mcpServers: { shared: { command: 'global' }, keep: { command: 'ok' } },
    projects: { '/p': { mcpServers: { shared: { command: 'project', env: { TOKEN: '${CW_MISSING_PROJECT_TOKEN}' } } } } },
  } });
  const l = logs();
  try {
    assert.deepEqual(codexThreadConfig({ claudeJson: r.claudeJson, cwd: '/p' }), { 'mcp_servers.keep': { command: 'ok' } });
    assert.equal(l.lines().length, 1);
  } finally {
    l.restore();
    r.done();
  }
});

test('проект: скиллы проекта — только если каталог есть', () => {
  const r = rig();
  try {
    const proj = path.join(r.dir, 'proj');
    assert.equal(projectSkillRoot(proj), null);
    fs.mkdirSync(path.join(proj, '.claude', 'skills'), { recursive: true });
    assert.equal(projectSkillRoot(proj), path.join(proj, '.claude', 'skills'));
  } finally {
    r.done();
  }
});

test('инструкции: прежняя сгенерированная копия заменяется ссылкой, чужие ссылки и их цели сохраняются', () => {
  const r = rig({ claudeMd: 'общие правила' });
  const l = logs();
  try {
    fs.mkdirSync(r.codexHome);
    const target = path.join(r.codexHome, 'AGENTS.md');
    const old = '<!-- Сгенерировано claude-web из ~/.claude/CLAUDE.md. Правки теряются: меняйте исходный файл. -->\n\nстарое';
    fs.writeFileSync(target, old);
    syncCodexEnv(r.args);
    assert.ok(fs.lstatSync(target).isSymbolicLink());
    assert.equal(fs.readFileSync(target + '.claude-web-backup', 'utf8'), old);
    fs.unlinkSync(target);
    const other = path.join(r.dir, 'other.md');
    fs.writeFileSync(other, 'чужие правила');
    fs.symlinkSync(other, target);
    assert.equal(syncCodexEnv(r.args).instructions, false);
    assert.equal(fs.readlinkSync(target), other);
    fs.unlinkSync(path.join(r.claudeDir, 'CLAUDE.md'));
    syncCodexEnv(r.args);
    assert.equal(fs.readFileSync(other, 'utf8'), 'чужие правила');
    assert.equal(fs.readlinkSync(target), other);
  } finally { l.restore(); r.done(); }
});

test('память: индекс выбранного проекта передаётся в тред, заметки остаются по исходным путям и обновляются', () => {
  const r = rig();
  try {
    const memory = path.join(r.claudeDir, 'projects', '-work-app', 'memory');
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), '[правило](rule.md) — местные правила\n');
    fs.writeFileSync(path.join(memory, 'rule.md'), 'Не публиковать без просьбы');
    const opts = { ...r.args, cwd: '/work/app' };
    const first = codexThreadConfig(opts)?.developer_instructions as string;
    assert.ok(first?.includes('местные правила'));
    assert.ok(first.includes(memory));
    assert.equal(codexThreadConfig({ ...opts, cwd: '/work/other' }), undefined);
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), 'обновлённый индекс\n');
    assert.match(codexThreadConfig(opts)?.developer_instructions as string, /обновлённый индекс/);
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), 'x'.repeat(40_000));
    assert.ok((codexThreadConfig(opts)?.developer_instructions as string).length < 35_000);
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), Array.from({ length: 250 }, (_, i) => `line-${i}`).join('\n'));
    const bounded = codexThreadConfig(opts)?.developer_instructions as string;
    assert.ok(bounded.includes('line-199'));
    assert.ok(!bounded.includes('line-200'));
  } finally { r.done(); }
});

test('скиллы плагина: только включённый пользовательский плагин, ссылка обновляется и удаляется при отключении', () => {
  const r = rig();
  try {
    const registry = path.join(r.claudeDir, 'plugins');
    const plugin = path.join(registry, 'cache', 'official', 'sample', '1');
    const skill = path.join(plugin, 'skills', 'review');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), 'shared skill');
    fs.writeFileSync(path.join(registry, 'installed_plugins.json'), JSON.stringify({ plugins: {
      'sample@official': [{ scope: 'user', installPath: plugin }],
      'project-only@official': [{ scope: 'project', projectPath: '/other', installPath: plugin }],
    } }));
    fs.writeFileSync(path.join(r.claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'sample@official': true, 'project-only@official': true } }));
    const synced = syncCodexEnv(r.args).skills;
    assert.equal(synced.length, 1);
    const link = path.join(r.codexHome, 'skills', synced[0]);
    assert.equal(fs.realpathSync(link), skill);
    const native = path.join(r.codexHome, 'plugins', 'cache', 'remote', 'sample', '2', 'skills', 'review', 'SKILL.md');
    fs.mkdirSync(path.dirname(native), { recursive: true });
    fs.writeFileSync(native, 'different version');
    const cfg = codexThreadConfig({ ...r.args, cwd: '/other' });
    assert.deepEqual(cfg?.['skills.config'], [{ path: native, enabled: false }]);
    const merged = codexThreadConfig({ ...r.args, cwd: '/other', baseConfig: {
      skills: { config: [{ path: '/independent/SKILL.md', enabled: false }, { path: native, enabled: true }] },
    } });
    assert.deepEqual(merged?.['skills.config'], [{ path: '/independent/SKILL.md', enabled: false }, { path: native, enabled: false }]);
    fs.writeFileSync(path.join(skill, 'SKILL.md'), 'changed upstream');
    assert.equal(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), 'changed upstream');
    const updated = path.join(registry, 'cache', 'official', 'sample', '2');
    const updatedSkill = path.join(updated, 'skills', 'review');
    fs.mkdirSync(updatedSkill, { recursive: true });
    fs.writeFileSync(path.join(updatedSkill, 'SKILL.md'), 'updated version');
    fs.writeFileSync(path.join(registry, 'installed_plugins.json'), JSON.stringify({ plugins: {
      'sample@official': [{ scope: 'user', installPath: updated }],
    } }));
    syncCodexEnv(r.args);
    assert.equal(fs.realpathSync(link), updatedSkill);
    assert.equal(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), 'updated version');
    fs.writeFileSync(path.join(r.claudeDir, 'settings.json'), '{}');
    syncCodexEnv(r.args);
    assert.equal(fs.existsSync(link), false);
    assert.equal(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8'), 'changed upstream');
    assert.equal(codexThreadConfig({ ...r.args, cwd: '/other' }), undefined);
  } finally { r.done(); }
});

test('память: дополнение сохраняет независимые developer_instructions из эффективной конфигурации', () => {
  const r = rig();
  try {
    const memory = path.join(r.claudeDir, 'projects', '-work', 'memory');
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), 'shared memory');
    const cfg = codexThreadConfig({ ...r.args, cwd: '/work', baseConfig: { developer_instructions: 'independent rules' } });
    const instructions = cfg?.developer_instructions as string;
    assert.ok(instructions.startsWith('independent rules\n\n'));
    assert.ok(instructions.includes('shared memory'));
    const other = codexThreadConfig({ ...r.args, cwd: '/other', baseConfig: {} });
    assert.equal(other?.developer_instructions, '');
    assert.deepEqual(other?.['skills.config'], []);
  } finally { r.done(); }
});

test('инструкции: отсутствие источника не уничтожает правки в прежней копии; занятый backup блокирует миграцию', () => {
  const r = rig();
  const l = logs();
  try {
    fs.mkdirSync(r.codexHome);
    const target = path.join(r.codexHome, 'AGENTS.md');
    const old = '<!-- Сгенерировано claude-web из ~/.claude/CLAUDE.md. Правки теряются: меняйте исходный файл. -->\n\nмои дополнения';
    fs.writeFileSync(target, old);
    syncCodexEnv(r.args);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(target + '.claude-web-backup', 'utf8'), old);
    fs.writeFileSync(target, old + ' ещё');
    fs.writeFileSync(path.join(r.claudeDir, 'CLAUDE.md'), 'новый источник');
    assert.equal(syncCodexEnv(r.args).instructions, false);
    assert.equal(fs.readFileSync(target, 'utf8'), old + ' ещё');
    assert.equal(fs.readFileSync(target + '.claude-web-backup', 'utf8'), old);
  } finally { l.restore(); r.done(); }
});

test('скиллы плагина: чужая ссылка не заменяется и отдельная версия Codex при этом не отключается', () => {
  const r = rig();
  const l = logs();
  try {
    const registry = path.join(r.claudeDir, 'plugins');
    const plugin = path.join(registry, 'cache', 'official', 'sample', '1');
    const source = path.join(plugin, 'skills', 'review');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'shared');
    fs.writeFileSync(path.join(registry, 'installed_plugins.json'), JSON.stringify({ plugins: {
      'sample@official': [{ scope: 'user', installPath: plugin }],
    } }));
    fs.writeFileSync(path.join(r.claudeDir, 'settings.json'), '{"enabledPlugins":{"sample@official":true}}');
    const [name] = syncCodexEnv(r.args).skills;
    const link = path.join(r.codexHome, 'skills', name);
    const independent = path.join(r.dir, 'independent');
    fs.mkdirSync(independent);
    fs.writeFileSync(path.join(independent, 'SKILL.md'), 'independent');
    fs.unlinkSync(link);
    fs.symlinkSync(independent, link);
    const native = path.join(r.codexHome, 'plugins', 'cache', 'remote', 'sample', '2', 'skills', 'review', 'SKILL.md');
    fs.mkdirSync(path.dirname(native), { recursive: true });
    fs.writeFileSync(native, 'native');
    syncCodexEnv(r.args);
    assert.equal(fs.readlinkSync(link), independent);
    assert.equal(codexThreadConfig({ ...r.args, cwd: '/other' }), undefined);
    fs.writeFileSync(path.join(r.claudeDir, 'settings.json'), '{}');
    syncCodexEnv(r.args);
    assert.equal(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), 'independent');
  } finally { l.restore(); r.done(); }
});
