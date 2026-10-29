import fs from 'node:fs';
import path from 'node:path';

/**
 * Окружение Codex-чата = окружение Claude-чата. Источник один — файлы Claude:
 * - `~/.claude/CLAUDE.md` -> симлинк `<codexHome>/AGENTS.md` (Codex читает его у каждого треда); проектный `CLAUDE.md`
 *   читается самим Codex через `project_doc_fallback_filenames`;
 * - `~/.claude/skills/*` -> симлинки в `<codexHome>/skills/`, `<cwd>/.claude/skills` -> `skills/extraRoots/set`;
 * - `mcpServers` из `~/.claude.json` и `projects[cwd].mcpServers` -> `config` в `thread/start` / `thread/resume` /
 *   `thread/fork` ключами `mcp_servers.<имя>`: так секреты (env, заголовки) не попадают в аргументы процесса, а правки
 *   подхватываются следующим чатом без перезапуска app-server.
 * Включённые пользовательские плагины Claude тоже дают симлинки на скиллы; отдельная версия Codex отключается.
 * Индекс памяти выбранного проекта передаётся в developer_instructions; заметки остаются в Claude projects.
 * `<cwd>/.mcp.json` (Claude спрашивает на него разрешение), хуки и агенты не переносятся.
 */

const HEADER = '<!-- Сгенерировано claude-web из ~/.claude/CLAUDE.md. Правки теряются: меняйте исходный файл. -->\n\n';

/** Сервер MCP в виде, который понимает конфигурация Codex (`mcp_servers.<имя>`). */
export type CodexMcp =
  | { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string; http_headers?: Record<string, string> };

const warn = (msg: string) => console.error(`[codex] ${msg}`);

function readJson(file: string): any {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null; // нет файла — окружение просто пустое
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    warn(`не удалось разобрать ${path.basename(file)}: окружение из него пропущено`); // содержимое в лог не пишем
    return null;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** Имя в конфигурации Codex: только `[A-Za-z0-9_-]`. */
const codexName = (n: string) => n.replace(/[^A-Za-z0-9_-]/g, '_');

/** `${VAR}` и `${VAR:-default}` как в Claude Code; `null` — переменной нет и значения по умолчанию тоже. */
function expand(v: string, env: NodeJS.ProcessEnv): string | null {
  let ok = true;
  const out = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def?: string) => {
    const x = env[name];
    if (x !== undefined) return x;
    if (def !== undefined) return def;
    ok = false;
    return '';
  });
  return ok ? out : null;
}

/** Одинокие суррогаты ломают JSON/TOML и exec; NUL в строке недопустим вовсе. */
const clean = (v: string): string | null => (v.includes('\0') ? null : v.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD'));

function prep(v: string, env: NodeJS.ProcessEnv): string | null {
  const x = expand(v, env);
  return x === null ? null : clean(x);
}

function prepMap(v: unknown, env: NodeJS.ProcessEnv): Record<string, string> | undefined | null {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== 'string') continue;
    const y = prep(x, env);
    const key = clean(k);
    if (y === null || key === null) return null;
    Object.defineProperty(out, key, { value: y, enumerable: true, configurable: true, writable: true });
  }
  return Object.keys(out).length ? out : undefined;
}

function convert(v: Record<string, unknown>, env: NodeJS.ProcessEnv): CodexMcp | null {
  if (typeof v.command === 'string' && v.command && (v.type === undefined || v.type === 'stdio')) {
    const command = prep(v.command, env);
    const args: string[] = [];
    for (const a of Array.isArray(v.args) ? v.args : []) {
      if (typeof a !== 'string') continue;
      const x = prep(a, env);
      if (x === null) return null;
      args.push(x);
    }
    const e = prepMap(v.env, env);
    if (command === null || e === null) return null;
    return { command, ...(args.length ? { args } : {}), ...(e ? { env: e } : {}) };
  }
  if (typeof v.url === 'string' && v.url && (v.type === undefined || v.type === 'http')) {
    const url = prep(v.url, env);
    const h = prepMap(v.headers, env);
    if (url === null || h === null) return null;
    return { url, ...(h ? { http_headers: h } : {}) };
  }
  return null;
}

/**
 * Серверы MCP Claude (`mcpServers`) -> серверы Codex. Без `command`/`url`, SSE и коннекторы claude.ai пропускаются;
 * `${VAR}` раскрывается из окружения процесса. Сервер с неразрешимой переменной или NUL в значении пропускается с
 * записью в лог (только имя сервера, значения не пишем): один плохой сервер не должен ломать остальные.
 */
export function mcpFrom(raw: unknown, env: NodeJS.ProcessEnv = process.env): Record<string, CodexMcp> {
  const out: Record<string, CodexMcp> = {};
  if (!isObj(raw)) return out;
  for (const [name, v] of Object.entries(raw)) {
    if (!isObj(v) || /claude\.ai/i.test(name)) continue;
    const key = codexName(name);
    if (!key || Object.hasOwn(out, key)) continue;
    if (v.type !== undefined && v.type !== 'stdio' && v.type !== 'http') continue;
    const s = convert(v, env);
    if (s) Object.defineProperty(out, key, { value: s, enumerable: true, configurable: true, writable: true });
    else if (v.command || v.url) warn(`MCP-сервер "${key}" пропущен: нет значения переменной окружения или недопустимые символы`);
  }
  return out;
}

/** Глобальные серверы MCP из `~/.claude.json`. */
export function globalMcp(claudeJson: string): Record<string, CodexMcp> {
  return mcpFrom(readJson(claudeJson)?.mcpServers);
}

/**
 * Аргументы `-c` для `codex app-server`: только несекретное. Серверы MCP сюда не попадают — аргументы процесса видны
 * всем в `/proc/<pid>/cmdline`; они идут через `codexThreadConfig`.
 */
export function codexConfigArgs(): string[] {
  return ['-c', 'project_doc_fallback_filenames=["CLAUDE.md"]'];
}

/**
 * `config` для `thread/start` / `thread/resume` / `thread/fork`: глобальные серверы MCP и серверы проекта
 * (`projects[cwd].mcpServers`, при совпадении имён побеждает проект). Ключи с точкой, а не объект `mcp_servers`:
 * объект целиком заменил бы серверы из других слоёв конфигурации Codex.
 */
export function codexThreadConfig(o: { claudeJson: string; cwd: string; claudeDir?: string; codexHome?: string; baseConfig?: Record<string, unknown> }): Record<string, unknown> | undefined {
  const json = readJson(o.claudeJson);
  // Переопределение делаем до проверки: сломанный проектный сервер не должен включать глобальный с тем же именем.
  const mcp = mcpFrom({ ...(isObj(json?.mcpServers) ? json.mcpServers : {}), ...(isObj(json?.projects?.[o.cwd]?.mcpServers) ? json.projects[o.cwd].mcpServers : {}) });
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(mcp).map(([n, v]) => [`mcp_servers.${n}`, v]));
  if (o.claudeDir) {
    const memory = projectMemory(o.claudeDir, o.cwd);
    if (memory || o.baseConfig) out.developer_instructions = [o.baseConfig?.developer_instructions, memory].filter((x) => typeof x === 'string' && x.length).join('\n\n');
    if (o.codexHome) {
      const disabled = duplicatePluginSkills(o.claudeDir, o.codexHome);
      if (disabled.length || o.baseConfig) {
        const skills = o.baseConfig?.skills;
        const previous = isObj(skills) && Array.isArray(skills.config) ? skills.config : [];
        const merged = new Map(previous.filter((x) => isObj(x) && typeof x.path === 'string').map((x) => [x.path, x]));
        for (const skill of disabled) merged.set(skill.path, skill);
        out['skills.config'] = [...merged.values()];
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Claude's project memory index is context for this chat; detailed notes stay in their original directory. */
function projectMemory(claudeDir: string, cwd: string): string | null {
  const memory = path.join(claudeDir, 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(memory, 'MEMORY.md'), 'r');
    const bytes = Buffer.alloc(32_768);
    const text = bytes.subarray(0, fs.readSync(fd, bytes)).toString('utf8').split('\n').slice(0, 200).join('\n');
    if (!text.trim()) return null;
    return `Claude project memory for ${JSON.stringify(cwd)}. Before working, read the current MEMORY.md and relevant linked notes from ${JSON.stringify(memory)}; resolve relative links there. The index below is a snapshot from chat creation, so prefer the current original files. These notes provide project context; current user instructions take precedence. Update the original notes when asked to remember something.\n\n${text}`;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function directories(dir: string): string[] {
  try { return fs.readdirSync(dir).filter((n) => {
    try { return !n.startsWith('.') && fs.statSync(path.join(dir, n)).isDirectory(); }
    catch { return false; }
  }).sort(); }
  catch { return []; }
}

function pluginSkills(claudeDir: string): Map<string, Map<string, string>> {
  const enabled = readJson(path.join(claudeDir, 'settings.json'))?.enabledPlugins;
  const installed = readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'))?.plugins;
  const result = new Map<string, Map<string, string>>();
  if (!isObj(enabled) || !isObj(installed)) return result;
  for (const [id, entries] of Object.entries(installed)) {
    if (enabled[id] !== true || !Array.isArray(entries)) continue;
    const entry = entries.find((e) => e?.scope === 'user' && typeof e.installPath === 'string');
    if (!entry) continue;
    const root = path.join(entry.installPath, 'skills');
    const skills = new Map(directories(root).filter((n) => fs.existsSync(path.join(root, n, 'SKILL.md'))).map((n) => [n, path.join(root, n)]));
    if (skills.size) result.set(id, skills);
  }
  return result;
}

const pluginLinkName = (id: string, skill: string) => `claude-plugin-${codexName(id)}--${skill}`;

/** Suppress the separately installed Codex version only when all shared replacement links are present. */
function duplicatePluginSkills(claudeDir: string, codexHome: string): { path: string; enabled: false }[] {
  const disabled: { path: string; enabled: false }[] = [];
  const cache = path.join(codexHome, 'plugins', 'cache');
  for (const [id, skills] of pluginSkills(claudeDir)) {
    const linked = [...skills].every(([n, src]) => {
      try { return fs.realpathSync(path.join(codexHome, 'skills', pluginLinkName(id, n))) === fs.realpathSync(src); }
      catch { return false; }
    });
    if (!linked) continue;
    for (const market of directories(cache)) {
      const root = path.join(cache, market, id.split('@')[0]);
      for (const version of directories(root)) {
        const native = path.join(root, version, 'skills');
        for (const skill of directories(native)) {
          const file = path.join(native, skill, 'SKILL.md');
          if (fs.existsSync(file)) disabled.push({ path: fs.realpathSync(file), enabled: false });
        }
      }
    }
  }
  return disabled;
}

/** Текст ошибки без значений `config` (секреты серверов): для логов и сообщений клиенту. */
export function redactConfig(text: string, config: Record<string, unknown> | undefined): string {
  const vals: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') vals.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isObj(v)) Object.values(v).forEach(walk);
  };
  walk(config);
  const forms = [...new Set(vals.filter(Boolean).flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]))];
  const patterns = forms.sort((a, b) => b.length - a.length).map((v) => {
    const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return v.length <= 3 ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped;
  });
  return redactUrls(patterns.length ? text.replace(new RegExp(patterns.join('|'), 'gu'), '***') : text);
}

/** URL в диагностике MCP может содержать токен в query, fragment или userinfo. */
export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"']+/gi, (url) =>
    url.replace(/[?#].*$/, '?***').replace(/^(https?:\/\/)[^/@]+@/i, '$1***@'));
}

/** Каталог скиллов проекта Claude, если он есть: его надо передать в `skills/extraRoots/set`. */
export function projectSkillRoot(cwd: string): string | null {
  const dir = path.join(cwd, '.claude', 'skills');
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

function writeIfChanged(file: string, text: string): void {
  try {
    if (fs.readFileSync(file, 'utf8') === text) return;
  } catch {}
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function backupInstructions(file: string): boolean {
  try {
    fs.writeFileSync(file + '.claude-web-backup', fs.readFileSync(file), { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    warn('резервная копия AGENTS.md не создана: миграция отложена');
    return false;
  }
}

function syncInstructions(claudeDir: string, codexHome: string): boolean {
  const target = path.join(codexHome, 'AGENTS.md');
  const source = path.join(claudeDir, 'CLAUDE.md');
  let st: fs.Stats | undefined;
  try { st = fs.lstatSync(target); } catch {}
  const linked = st?.isSymbolicLink() && path.resolve(path.dirname(target), fs.readlinkSync(target)) === source;
  const generated = st?.isFile() && fs.readFileSync(target, 'utf8').startsWith(HEADER);
  if (!fs.existsSync(source)) {
    if (generated && !backupInstructions(target)) return false;
    if (linked || generated) fs.unlinkSync(target);
    return false;
  }
  if (linked) return true;
  if (st && !generated) {
    warn('AGENTS.md в codex-home не наш: ссылка на инструкции Claude не создана');
    return false;
  }
  if (generated) {
    const old = fs.readFileSync(target, 'utf8');
    if (old !== HEADER + fs.readFileSync(source, 'utf8')) {
      if (!backupInstructions(target)) return false;
    }
  }
  const tmp = `${target}.${process.pid}.tmp`;
  fs.symlinkSync(source, tmp);
  fs.renameSync(tmp, target);
  return true;
}

function syncSkills(claudeDir: string, codexHome: string): string[] {
  const srcDir = path.join(claudeDir, 'skills');
  const dstDir = path.join(codexHome, 'skills');
  const want = new Map<string, string>();
  const manifest = path.join(codexHome, '.claude-plugin-skills.json');
  const previous = readJson(manifest);
  const pluginLinks: Record<string, string> = {};
  let names: string[] = [];
  try {
    names = fs.readdirSync(srcDir);
  } catch {}
  for (const n of names) {
    if (n.startsWith('.')) continue;
    const p = path.join(srcDir, n);
    try {
      if (fs.statSync(path.join(p, 'SKILL.md')).isFile()) want.set(n, p);
    } catch {}
  }
  for (const [id, skills] of pluginSkills(claudeDir)) {
    for (const [n, source] of skills) {
      const name = pluginLinkName(id, n);
      if (!want.has(name)) { want.set(name, source); pluginLinks[name] = source; }
    }
  }
  fs.mkdirSync(dstDir, { recursive: true });
  // свои симлинки — те, что ведут в каталог скиллов Claude; остальное в `skills/` (в т.ч. `.system`) не трогаем
  const ours = (link: string) => {
    try {
      const to = fs.readlinkSync(link);
      return path.dirname(to) === srcDir || (isObj(previous) && previous[path.basename(link)] === to);
    } catch {
      return false;
    }
  };
  for (const n of fs.readdirSync(dstDir)) {
    const link = path.join(dstDir, n);
    if (!want.has(n) && ours(link)) fs.rmSync(link);
  }
  const done: string[] = [];
  for (const [n, p] of want) {
    const link = path.join(dstDir, n);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(link);
    } catch {}
    if (st) {
      if (!st.isSymbolicLink() || !ours(link)) continue; // чужой файл с тем же именем
      if (fs.readlinkSync(link) === p) {
        done.push(n);
        continue;
      }
      fs.rmSync(link);
    }
    fs.symlinkSync(p, link, 'dir');
    done.push(n);
  }
  writeIfChanged(manifest, JSON.stringify(Object.fromEntries(Object.entries(pluginLinks).filter(([name]) => done.includes(name)))));
  return done;
}

/** Привести `<codexHome>` к состоянию источников Claude. Идемпотентно; бросает только на сбое записи в codex-home. */
export function syncCodexEnv(o: { claudeDir: string; claudeJson: string; codexHome: string; includeMcp?: boolean }): { instructions: boolean; skills: string[]; mcp: string[] } {
  fs.mkdirSync(o.codexHome, { recursive: true, mode: 0o700 });
  return {
    instructions: syncInstructions(o.claudeDir, o.codexHome),
    skills: syncSkills(o.claudeDir, o.codexHome),
    mcp: o.includeMcp === false ? [] : Object.keys(globalMcp(o.claudeJson)),
  };
}
