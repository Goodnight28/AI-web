import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { spawn, type IPty } from '@lydell/node-pty';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LoginBrowserError } from '../login-browser.ts';
import { browserRouteError } from '../login-browser-routes.ts';
import { geminiAccount } from './account.ts';
import { acpTimeout, connectGemini, geminiEnvironment } from './transport.ts';

type View = { id: string; state: 'starting' | 'code' | 'verifying' | 'success' | 'failed'; url?: string; error?: string };
type Attempt = { owner: string; view: View; terminal: IPty; timer: NodeJS.Timeout };

export function registerGeminiAccount(app: FastifyInstance, options: {
  binary(): string;
  owner(req: FastifyRequest): string;
  isAlive(owner: string): boolean;
  loginInProgress(): boolean;
  closeRunners(): void;
}) {
  let attempt: Attempt | undefined;
  const isLoggingIn = () => !!attempt && !['success', 'failed'].includes(attempt.view.state);
  function stop() {
    const current = attempt;
    attempt = undefined;
    if (!current) return;
    clearInterval(current.timer);
    if (current.view.state !== 'success' && current.view.state !== 'failed') current.terminal.kill('SIGKILL');
  }
  function owned(req: FastifyRequest) {
    const id = (req.params as { id: string }).id;
    if (attempt?.owner !== options.owner(req) || attempt.view.id !== id) throw new LoginBrowserError(404, 'Вход Gemini не найден');
    return attempt;
  }
  app.get('/api/gemini/account', async () => geminiAccount(options.binary(), true));
  app.post('/api/gemini/login', async (req, reply) => {
    if (options.loginInProgress()) return reply.code(409).send({ error: 'Сначала завершите вход Gemini в браузере VPS' });
    const owner = options.owner(req);
    const binary = options.binary();
    if (!fs.existsSync(binary)) return reply.code(503).send({ error: 'Antigravity CLI не установлен на сервере' });
    if (attempt && options.isAlive(attempt.owner)) {
      if (attempt.owner !== owner && attempt.view.state !== 'success' && attempt.view.state !== 'failed') return reply.code(409).send({ error: 'Вход Gemini уже открыт в другом сеансе' });
      if (attempt.owner === owner && attempt.view.state !== 'success' && attempt.view.state !== 'failed') return attempt.view;
    }
    stop();
    try {
      const terminal = spawn(binary, ['acp', '--login'], { cwd: os.homedir(), env: geminiEnvironment(), name: 'dumb', cols: 200, rows: 24 });
      const view: View = { id: randomUUID(), state: 'starting' };
      const expires = Date.now() + 10 * 60_000;
      const current: Attempt = { owner, terminal, view, timer: setInterval(() => {
        if (attempt === current && (Date.now() >= expires || !options.isAlive(owner))) stop();
      }, 5000).unref() };
      attempt = current;
      let output = '';
      terminal.onData((chunk) => {
        if (attempt !== current || view.state !== 'starting') return;
        output = (output + stripVTControlCharacters(chunk)).slice(-16000);
        const candidate = output.match(/https:\/\/accounts\.google\.com\/[^\s]+(?=\s)/)?.[0];
        if (!candidate) return;
        try {
          const url = new URL(candidate);
          if (url.origin !== 'https://accounts.google.com' || !url.pathname.startsWith('/o/oauth2/')) return;
          view.url = url.href;
          view.state = 'code';
          output = '';
        } catch { /* Wait for an intact Google URL. */ }
      });
      terminal.onExit(({ exitCode }) => {
        if (attempt !== current) return;
        delete view.url;
        if (exitCode === 0) {
          view.state = 'success';
          options.closeRunners();
          void geminiAccount(binary, true);
        } else {
          view.state = 'failed';
          view.error = 'Antigravity не завершил вход. Попробуйте начать заново.';
        }
      });
      return view;
    } catch { return reply.code(503).send({ error: 'Не удалось запустить вход Antigravity' }); }
  });
  app.get('/api/gemini/login/:id', async (req, reply) => {
    try { return owned(req).view; } catch (error) { return browserRouteError(reply, error); }
  });
  app.post('/api/gemini/login/:id/code', async (req, reply) => {
    try {
      const current = owned(req);
      if (current.view.state !== 'code') throw new LoginBrowserError(409, 'Код уже отправлен или вход завершён');
      const raw = (req.body as { code?: unknown } | undefined)?.code;
      const code = typeof raw === 'string' ? raw.trim() : '';
      if (!/^[\x21-\x7e]{1,4096}$/.test(code)) throw new LoginBrowserError(400, 'Вставьте код или адрес страницы, который выдал Google');
      current.view.state = 'verifying';
      delete current.view.url;
      current.terminal.write(code + '\r');
      return { ok: true };
    } catch (error) { return browserRouteError(reply, error); }
  });
  app.post('/api/gemini/login/:id/cancel', async (req, reply) => {
    try { owned(req); stop(); return { ok: true }; } catch (error) { return browserRouteError(reply, error); }
  });
  app.post('/api/gemini/logout', async (_req, reply) => {
    if (isLoggingIn() || options.loginInProgress()) return reply.code(409).send({ error: 'Дождитесь завершения входа Gemini' });
    const connection = connectGemini(options.binary(), os.homedir());
    try {
      await connection.initialize();
      await connection.agent.request('logout', {}, acpTimeout(8000));
      options.closeRunners();
      await geminiAccount(options.binary(), true);
      return { ok: true };
    } catch { return reply.code(503).send({ error: 'Не удалось выйти из Gemini' }); }
    finally { connection.close(); }
  });
  return Object.assign(stop, { isLoggingIn });
}
