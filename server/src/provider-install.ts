import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { DATA_DIR } from './config.ts';

type InstallStatus = { state: 'idle' | 'installing' | 'installed' | 'failed'; error?: string };
const findVersion = promisify(execFile);
const DEPLOY_DIR = path.resolve(import.meta.dirname, '../../deploy');

interface ProviderInstall {
  name: 'Codex' | 'Gemini';
  binary: () => string;
  defaultPath: string;
  versionOutput?: string;
}

export function registerProviderInstallRoutes(app: FastifyInstance, { name, binary, defaultPath, versionOutput }: ProviderInstall) {
  const provider = name.toLowerCase();
  const endpoint = `/api/${provider}/install`;
  const script = path.join(DEPLOY_DIR, `install-${provider}.sh`);
  let child: ChildProcess | undefined;
  let failure: string | undefined;
  let stopped = false;

  function installed() {
    try { fs.accessSync(binary(), fs.constants.X_OK); return fs.statSync(binary()).isFile(); }
    catch { return false; }
  }

  function status(): InstallStatus {
    if (child) return { state: 'installing' };
    if (failure) return { state: 'failed', error: failure };
    return { state: installed() ? 'installed' : 'idle' };
  }

  function terminate(proc: ChildProcess, signal: NodeJS.Signals) {
    if (proc.pid === undefined) return;
    try { process.kill(-proc.pid, signal); } catch { /* Already exited. */ }
  }

  app.get(endpoint, async () => status());
  app.post(endpoint, async (_req, reply) => {
    if (child) return reply.code(202).send(status());
    if (installed()) { failure = undefined; return status(); }
    if (stopped || process.platform !== 'linux') return reply.code(503).send({ error: `Веб-установка ${name} доступна на Linux` });
    if (path.resolve(binary()) !== defaultPath) {
      return reply.code(409).send({ error: `В конфигурации указан отдельный путь ${name}. Веб-установка использует стандартный путь.` });
    }

    failure = undefined;
    const installer = child = spawn('/bin/bash', [script], {
      cwd: os.homedir(), env: { ...process.env, CLAUDE_WEB_DATA_DIR: DATA_DIR },
      detached: true, stdio: 'ignore',
    });
    const deadline = setTimeout(() => {
      failure = `Установка ${name} заняла слишком много времени. Попробуйте ещё раз.`;
      terminate(installer, 'SIGKILL');
    }, 4 * 60_000).unref();
    installer.once('error', () => {
      clearTimeout(deadline);
      child = undefined;
      failure = `Не удалось запустить установку ${name}.`;
    });
    installer.once('exit', (code) => {
      clearTimeout(deadline);
      void (async () => {
        try {
          if (code !== 0) throw new Error('Install failed');
          const { stdout } = await findVersion(binary(), ['--version'], { timeout: 5000 });
          if (!stdout.trim() || (versionOutput && stdout.trim() !== versionOutput)) throw new Error('Unexpected version');
        } catch { failure ??= `Не удалось установить ${name}. Попробуйте ещё раз.`; }
        finally { child = undefined; }
      })();
    });
    return reply.code(202).send(status());
  });

  return () => {
    stopped = true;
    const installing = child;
    if (installing && installing.exitCode === null) terminate(installing, 'SIGTERM');
  };
}
