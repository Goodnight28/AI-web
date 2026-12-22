import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { COMMAND_TOOLS, projectTools, resolveMcpTool, textResult, type ComputerBinding, type ComputerManifest, type Operation, type ToolResult } from './protocol.ts';
import { TransferReceiver } from './transfer.ts';

const MAX_TEXT = 2 * 1024 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const hashOf = (value: string) => createHash('sha256').update(value).digest('hex');
const inside = (root: string, file: string) => file === root || file.startsWith(root + path.sep);
function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('Некорректное поле ' + name);
  return value;
}
interface Command {
  id: string;
  bindingId: string;
  command?: string;
  output: string;
  truncated: boolean;
  status: 'running' | 'completed' | 'interrupted' | 'unknown';
  exitCode: number | null;
  proc?: ChildProcessWithoutNullStreams;
}
interface JournalEntry { status: 'running' | 'done'; fingerprint?: string; result?: ToolResult }

export class LocalComputer {
  private transfers = new TransferReceiver((binding) => this.project(binding));
  transfer(params: unknown) { return this.transfers.handle(params); }
  closeTransfers() { return this.transfers.close(); }
  busy() { return this.transfers.busy() || this.operations.size > 0 || [...this.commands.values()].some((command) => command.status === 'running'); }
  private operations = new Map<string, Promise<ToolResult>>();
  private journal: Record<string, JournalEntry> = {};
  private commands = new Map<string, Command>();
  private fileLocks = new Map<string, Promise<unknown>>();
  private saving: Promise<unknown> = Promise.resolve();
  private outputSave?: ReturnType<typeof setTimeout>;
  private terminations = new Map<number, Promise<void>>();
  private manifest: () => ComputerManifest;
  private directory: string;
  private callMcp: (serverId: string, tool: string, args: Record<string, unknown>, binding: ComputerBinding) => Promise<ToolResult>;
  private environment: () => NodeJS.ProcessEnv;
  constructor(manifest: () => ComputerManifest, directory: string, callMcp: LocalComputer['callMcp'], environment = () => process.env) {
    this.manifest = manifest; this.directory = directory; this.callMcp = callMcp; this.environment = environment;
  }

  async load() {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    try { this.journal = JSON.parse(await fs.readFile(path.join(this.directory, 'operations.json'), 'utf8')); } catch {}
    try {
      const saved: Command[] = JSON.parse(await fs.readFile(path.join(this.directory, 'commands.json'), 'utf8'));
      for (const command of saved) this.commands.set(command.id, { ...command, status: command.status === 'running' ? 'unknown' : command.status });
    } catch {}
  }

  private save() {
    const journal = JSON.stringify(this.journal);
    const commands = JSON.stringify([...this.commands.values()].map(({ proc: _proc, ...command }) => command));
    this.saving = this.saving.catch(() => {}).then(async () => {
      for (const [name, data] of [['operations', journal], ['commands', commands]]) {
        const file = path.join(this.directory, name + '.json');
        const temporary = file + '.tmp';
        await fs.writeFile(temporary, data, { mode: 0o600 });
        await fs.rename(temporary, file);
      }
    });
    return this.saving;
  }

  async project(binding: ComputerBinding) {
    const manifest = this.manifest();
    if (binding.computerId !== manifest.id) throw new Error('Запрос предназначен другому компьютеру');
    const root = manifest.roots.find((item) => item.id === binding.rootId);
    if (!root) throw new Error('Доступ к папке отключён на компьютере');
    const realRoot = await fs.realpath(root.path);
    const project = await fs.realpath(binding.cwd);
    if (!inside(realRoot, project) || !(await fs.stat(project)).isDirectory()) throw new Error('Рабочая папка находится вне выбранного проекта');
    if (binding.workspace === 'vps' && binding.access) {
      // A shared subfolder must not silently switch to a sibling via a symlink.
      const relative = path.relative(root.path, binding.cwd);
      if (!manifest.hybridWorkspace || binding.cwd.split('/').includes('..') ||
        path.resolve(realRoot, relative).normalize() !== project.normalize()) {
        throw new Error('Выберите подпапку внутри проекта без символических ссылок и переходов вверх');
      }
    }
    return project;
  }

  async validate(binding: ComputerBinding) {
    if (binding.workspace !== 'vps' || binding.access !== undefined) {
      if (binding.workspace === 'vps' && !projectTools(this.manifest(), binding, binding.workspace).length) throw new Error('Доступ к папке Mac не разрешён');
      await this.project(binding);
      return;
    }
    if (binding.computerId !== this.manifest().id) throw new Error('Запрос предназначен другому компьютеру');
  }

  private async file(binding: ComputerBinding, value: unknown = '.', create = false) {
    const project = await this.project(binding);
    const requested = path.resolve(project, string(value, 'path'));
    if (!inside(project, requested)) throw new Error('Файл находится вне выбранной папки');
    let real: string;
    try { real = await fs.realpath(requested); }
    catch (error: any) {
      if (!create || error.code !== 'ENOENT') throw error;
      const parent = await fs.realpath(path.dirname(requested));
      real = path.join(parent, path.basename(requested));
    }
    if (!inside(project, real)) throw new Error('Символическая ссылка ведёт за пределы выбранной папки');
    return real;
  }

  async execute(operation: Operation): Promise<ToolResult> {
    if (!/^[0-9a-f-]{36}$/.test(operation.operationId)) return Promise.reject(new Error('Неверный идентификатор операции'));
    if (operation.binding.workspace === 'vps' && !operation.tool.startsWith('mcp_')) {
      if (!operation.binding.access) throw new Error('Для этого чата на компьютере доступны только MCP');
      if (!projectTools(this.manifest(), operation.binding, 'vps').some((tool) => tool.name === operation.tool)) {
        throw new Error('Действие не разрешено для этой папки Mac');
      }
    }
    await this.validate(operation.binding);
    if (COMMAND_TOOLS.some((item) => item.name === operation.tool) && !this.manifest().commands) throw new Error('Доступ к командам отключён на компьютере');
    if (operation.tool.startsWith('mcp_') && !resolveMcpTool(this.manifest(), operation.binding, operation.tool)) throw new Error('MCP отключён');
    const key = operation.binding.id + ':' + operation.operationId;
    const fingerprint = hashOf(JSON.stringify([operation.binding, operation.tool, operation.arguments]));
    const saved = this.journal[key];
    if (saved?.fingerprint && saved.fingerprint !== fingerprint) throw new Error('Идентификатор операции уже использован с другими параметрами');
    const inflight = this.operations.get(key);
    if (inflight) return inflight;
    if (saved?.status === 'done' && saved.result) return saved.result;
    if (saved) return Promise.reject(new Error('Результат прежней операции неизвестен после перезапуска. Проверьте файл или команду перед повтором.'));
    const work = this.run(operation, key, fingerprint);
    this.operations.set(key, work);
    void work.finally(() => this.operations.delete(key)).catch(() => {});
    return work;
  }

  private async run(operation: Operation, key: string, fingerprint: string): Promise<ToolResult> {
    this.journal[key] = { status: 'running', fingerprint };
    await this.save();
    let result: ToolResult;
    try { result = await this.perform(operation); }
    catch (error) { result = { ...textResult(error instanceof Error ? error.message : 'Операция не выполнена'), isError: true }; }
    this.journal[key] = { status: 'done', fingerprint, result };
    // Keep operation IDs indefinitely for replay protection, but bound retained results.
    let bytes = 0;
    for (const entry of Object.values(this.journal).reverse()) if (entry.result) {
      bytes += JSON.stringify(entry.result).length;
      if (bytes > 8 * 1024 * 1024) delete entry.result;
    }
    await this.save();
    return result;
  }

  private async perform({ binding, tool, arguments: args }: Operation): Promise<ToolResult> {
    if (tool.startsWith('mcp_')) {
      const resolved = resolveMcpTool(this.manifest(), binding, tool);
      if (!resolved) throw new Error('MCP отключён или инструмент недоступен');
      try { return await this.callMcp(resolved.mcp.id, resolved.tool.name, args, binding); }
      catch (error) { throw new Error((error as Error).message + '. MCP мог выполнить действие. Проверьте его состояние перед повтором.'); }
    }
    if (COMMAND_TOOLS.some((item) => item.name === tool)) return this.command(binding, tool, args);
    const file = await this.file(binding, args.path ?? '.', tool === 'write_file' || tool === 'create_directory');
    switch (tool) {
      case 'create_directory': {
        await fs.mkdir(file);
        return textResult({ path: file, created: true });
      }
      case 'list_directory': {
        const entries = await fs.readdir(file, { withFileTypes: true });
        return textResult(entries.slice(0, 2000).map((entry) => ({ name: entry.name, directory: entry.isDirectory(), symlink: entry.isSymbolicLink() })));
      }
      case 'read_file': {
        if ((await fs.stat(file)).size > MAX_TEXT) throw new Error('Файл больше 2 МБ');
        const content = await fs.readFile(file, 'utf8');
        const lines = content.split('\n');
        const offset = Math.max(0, Number(args.offset) || 0);
        const limit = Math.min(10000, Math.max(1, Number(args.limit) || 2000));
        return textResult({ path: file, content: lines.slice(offset, offset + limit).join('\n'), hash: hashOf(content), totalLines: lines.length, offset });
      }
      case 'write_file':
      case 'edit_file': {
        const previous = this.fileLocks.get(file) ?? Promise.resolve();
        const work = previous.catch(() => {}).then(() => this.writeFile(binding, file, args, tool));
        this.fileLocks.set(file, work);
        try { return await work; }
        finally { if (this.fileLocks.get(file) === work) this.fileLocks.delete(file); }
      }
      case 'search_files': {
        const query = string(args.query, 'query');
        if (!query) throw new Error('Введите строку поиска');
        const results: Array<{ path: string; line: number; text: string }> = [];
        let visited = 0;
        const walk = async (directory: string) => {
          for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            if (results.length >= 200 || ++visited > 10000) return;
            if (entry.isSymbolicLink() || entry.name === '.git' || entry.name === 'node_modules') continue;
            const target = path.join(directory, entry.name);
            if (entry.isDirectory()) await walk(target);
            else if (entry.isFile()) {
              const safe = await this.file(binding, target);
              if ((await fs.stat(safe)).size > MAX_TEXT) continue;
              const text = await fs.readFile(safe, 'utf8');
              if (text.includes('\0')) continue;
              text.split('\n').forEach((line, index) => {
                if (results.length < 200 && line.includes(query)) results.push({ path: safe, line: index + 1, text: line.slice(0, 1000) });
              });
            }
          }
        };
        await walk(file);
        return textResult({ results, truncated: results.length >= 200 || visited > 10000 });
      }
      default: throw new Error('Неизвестный инструмент компьютера');
    }
  }

  private async writeFile(binding: ComputerBinding, file: string, args: Record<string, unknown>, tool: string) {
    await this.file(binding, file, true);
    let before: string | null = null;
    try { before = await fs.readFile(file, 'utf8'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    if (args.expectedHash !== (before === null ? null : hashOf(before))) throw new Error('Файл изменился. Прочитайте его заново перед правкой.');
    let content: string;
    if (tool === 'edit_file') {
      const oldText = string(args.oldText, 'oldText');
      if (!before || !oldText || before.indexOf(oldText) < 0 || before.indexOf(oldText) !== before.lastIndexOf(oldText)) throw new Error('Исходный фрагмент должен встречаться в файле ровно один раз');
      content = before.replace(oldText, string(args.newText, 'newText'));
    } else content = string(args.content, 'content');
    if (Buffer.byteLength(content) > MAX_TEXT) throw new Error('Файл больше 2 МБ');
    const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
    try {
      const mode = before === null ? 0o600 : (await fs.stat(file)).mode & 0o777;
      await fs.writeFile(temporary, content, { flag: 'wx', mode });
      // Recheck after preparing the replacement to catch ordinary external editors.
      const current = await fs.readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
      if (current !== before) throw new Error('Файл изменился во время правки. Прочитайте его заново.');
      await this.file(binding, file, true);
      await fs.rename(temporary, file);
    } finally { await fs.rm(temporary, { force: true }); }
    return textResult({ path: file, hash: hashOf(content), changed: content !== before });
  }

  private async command(binding: ComputerBinding, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (!this.manifest().commands) throw new Error('Доступ к командам отключён на компьютере');
    if (tool === 'list_commands') return textResult([...this.commands.values()].filter((command) => command.bindingId === binding.id).map(({ id, command, status, exitCode }) => ({ commandId: id, command, status, exitCode })));
    if (tool === 'run_command') {
      const cwd = await this.file(binding, args.cwd ?? '.');
      if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Рабочая папка команды не найдена');
      const environment = this.environment();
      const command: Command = { id: randomUUID(), bindingId: binding.id, command: string(args.command, 'command'), output: '', truncated: false, status: 'running', exitCode: null };
      const proc = spawn(environment.SHELL || '/bin/zsh', ['-lc', command.command!], { cwd, env: environment, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      command.proc = proc;
      this.commands.set(command.id, command);
      const append = (text: string) => {
        const remaining = MAX_OUTPUT - command.output.length;
        if (remaining > 0) command.output += text.slice(0, remaining);
        if (text.length > remaining) command.truncated = true;
        if (!this.outputSave) this.outputSave = setTimeout(() => { this.outputSave = undefined; void this.save().catch(() => {}); }, 1000);
      };
      proc.stdout.setEncoding('utf8').on('data', append);
      proc.stderr.setEncoding('utf8').on('data', append);
      proc.stdin.on('error', () => {});
      proc.on('error', (error) => { append(error.message); command.status = 'completed'; command.exitCode = -1; void this.save().catch(() => {}); });
      proc.once('close', (code, signal) => {
        command.status = signal ? 'interrupted' : 'completed'; command.exitCode = code; delete command.proc;
        void this.save().catch(() => {});
      });
      await this.save();
      await new Promise((resolve) => setTimeout(resolve, 300));
      return this.commandResult(command, 0);
    }
    const command = this.commands.get(string(args.commandId, 'commandId'));
    if (!command || command.bindingId !== binding.id) throw new Error('Команда этого чата не найдена');
    if (tool === 'write_command_input') {
      if (!command.proc || command.status !== 'running') throw new Error('Команда больше не выполняется');
      command.proc.stdin.write(string(args.text, 'text'));
    }
    if (tool === 'stop_command' && command.proc?.pid) this.stop(command);
    return this.commandResult(command, Math.max(0, Number(args.offset) || 0));
  }

  private commandResult(command: Command, offset: number) {
    return textResult({ commandId: command.id, status: command.status, exitCode: command.exitCode, output: command.output.slice(offset, offset + 65536), nextOffset: Math.min(command.output.length, offset + 65536), truncated: command.truncated });
  }
  private stop(command: Command) {
    if (!command.proc?.pid) return;
    const pid = command.proc.pid;
    if (this.terminations.has(pid)) return;
    try { process.kill(-pid, 'SIGTERM'); } catch {}
    // Children may ignore TERM even after their parent exits. Keep the process group
    // until the fallback has run; do not persist PIDs or reuse them after an app restart.
    const stopped = new Promise<void>((resolve) => setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
      this.terminations.delete(pid); resolve();
    }, 2000));
    this.terminations.set(pid, stopped);
  }
  revokeCommands() { for (const command of this.commands.values()) this.stop(command); }
  async close() {
    clearTimeout(this.outputSave);
    await this.closeTransfers();
    this.revokeCommands();
    const running = [...this.commands.values()].filter((command) => command.proc);
    await Promise.race([Promise.all(running.map((command) => new Promise((resolve) => command.proc?.once('close', resolve)))), new Promise((resolve) => setTimeout(resolve, 2500))]);
    await Promise.all(this.terminations.values());
    await this.save();
  }
}
