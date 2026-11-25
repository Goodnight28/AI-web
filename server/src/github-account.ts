import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const HOST = 'github.com';
const exec = promisify(execFile);
const LOGIN_NAME = /^[a-z\d][a-z\d-]{0,38}$/i;

type Account = { installed: boolean; login?: string };
type DeviceStatus =
  | { state: 'starting' | 'finishing' | 'success' }
  | { state: 'code'; code: string }
  | { state: 'failed'; error: string };
type Attempt = { id: string; owner: string; child: ChildProcess; timer: NodeJS.Timeout; status: DeviceStatus };

export function registerGitHubAccount(app: FastifyInstance, options: {
  owner(req: FastifyRequest): string;
  isAlive(owner: string): boolean;
}, binary = 'gh') {
  let attempt: Attempt | undefined;
  let mutating = false;
  let stopped = false;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_BROWSER: '/bin/true',
    GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', LC_ALL: 'C.UTF-8',
  };
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG', 'GH_FORCE_TTY']) delete env[name];
  const run = (args: string[]) => exec(binary, args, { cwd: homedir(), env, timeout: 8000, maxBuffer: 64 * 1024 });

  async function account(): Promise<Account> {
    try {
      const { stdout } = await run(['api', '--hostname', HOST, 'user', '--jq', '.login']);
      const login = stdout.trim();
      if (!LOGIN_NAME.test(login)) throw new Error('Invalid GitHub account');
      return { installed: true, login };
    } catch (cause) {
      const { code, stderr } = cause as { code?: string | number; stderr?: string };
      if (code === 'ENOENT') return { installed: false };
      if (code === 4 || /gh auth login|HTTP 401/i.test(stderr ?? '')) return { installed: true };
      throw cause;
    }
  }

  const pending = (current: Attempt) => current.status.state !== 'success' && current.status.state !== 'failed';
  const view = (current: Attempt) => ({ id: current.id, ...current.status });
  function clear(current: Attempt) {
    attempt = undefined;
    clearInterval(current.timer);
    if (current.child.exitCode === null && current.child.signalCode === null) current.child.kill('SIGKILL');
  }
  function finish(current: Attempt, status: DeviceStatus) {
    if (attempt !== current) return;
    current.status = status;
  }
  app.get('/api/github/account', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    try { return await account(); }
    catch { return reply.code(503).send({ error: 'Не удалось проверить подключение к GitHub' }); }
  });
  app.post('/api/github/login', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (stopped || mutating) return reply.code(409).send({ error: 'Подключение GitHub уже меняется' });
    const owner = options.owner(req);
    if (attempt && pending(attempt)) {
      if (attempt.owner === owner) return view(attempt);
      return reply.code(409).send({ error: 'Вход в GitHub уже открыт в другом сеансе' });
    }
    mutating = true;
    try {
      const active = await account();
      if (!active.installed) return reply.code(503).send({ error: 'Установите GitHub CLI (gh) на сервере' });
      if (active.login) return reply.code(409).send({ error: 'GitHub уже подключён' });
      if (stopped || !options.isAlive(owner)) return reply.code(401).send({ error: 'Вход в AI-web завершён' });
      if (attempt) clear(attempt);

      const child = spawn(binary, ['auth', 'login', '--hostname', HOST, '--git-protocol', 'https', '--web'], {
        cwd: homedir(), env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const expiresAt = Date.now() + 15 * 60_000;
      const current: Attempt = {
        id: randomUUID(), owner, child, status: { state: 'starting' },
        timer: setInterval(() => {
          if (attempt === current && (!options.isAlive(owner) || Date.now() >= expiresAt)) clear(current);
        }, 3000).unref(),
      };
      attempt = current;
      for (const stream of [child.stdout, child.stderr]) {
        let tail = '';
        stream.setEncoding('utf8').on('data', (chunk: string) => {
          if (attempt !== current || current.status.state !== 'starting') return;
          tail = (tail + stripVTControlCharacters(chunk)).slice(-512);
          const code = /one-time code:[ \t]+([A-Z\d]{4}-[A-Z\d]{4})(?![A-Z\d-])/i.exec(tail)?.[1];
          if (code) finish(current, { state: 'code', code: code.toUpperCase() });
        });
      }
      child.once('error', () => finish(current, { state: 'failed', error: 'Не удалось запустить вход в GitHub' }));
      child.once('close', (code) => {
        if (attempt !== current || !pending(current)) return;
        if (code !== 0) {
          finish(current, { state: 'failed', error: 'Вход в GitHub не завершился. Запустите его снова.' });
          return;
        }
        finish(current, { state: 'finishing' });
        void run(['auth', 'setup-git', '--hostname', HOST]).then(
          () => finish(current, { state: 'success' }),
          () => finish(current, { state: 'failed', error: 'Вход выполнен, но не удалось настроить Git по HTTPS.' }),
        );
      });
      return reply.code(202).send(view(current));
    } catch {
      return reply.code(503).send({ error: 'Не удалось запустить вход в GitHub' });
    } finally { mutating = false; }
  });
  app.get<{ Params: { id: string } }>('/api/github/login/:id', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (attempt?.owner !== options.owner(req) || attempt.id !== req.params.id) {
      return reply.code(404).send({ error: 'Сеанс входа в GitHub завершён' });
    }
    return view(attempt);
  });
  app.post<{ Params: { id: string } }>('/api/github/login/:id/cancel', async (req, reply) => {
    if (attempt?.owner !== options.owner(req) || attempt.id !== req.params.id) {
      return reply.code(404).send({ error: 'Сеанс входа в GitHub завершён' });
    }
    if (attempt.status.state === 'finishing') return reply.code(409).send({ error: 'GitHub уже подтвердил вход. Завершается настройка Git.' });
    clear(attempt);
    return { ok: true };
  });
  app.post('/api/github/logout', async (_req, reply) => {
    if (stopped || mutating || (attempt && pending(attempt))) return reply.code(409).send({ error: 'Дождитесь завершения входа в GitHub' });
    mutating = true;
    try {
      const { login } = await account();
      if (login) await run(['auth', 'logout', '--hostname', HOST, '--user', login]);
      if (attempt) clear(attempt);
      return { ok: true };
    } catch {
      return reply.code(503).send({ error: 'Не удалось отключить GitHub' });
    } finally { mutating = false; }
  });
  return () => {
    stopped = true;
    if (attempt) clear(attempt);
  };
}
