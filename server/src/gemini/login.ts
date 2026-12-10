import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { geminiAccount } from './account.ts';
import { acpTimeout, connectGemini } from './transport.ts';

export function registerGeminiAccount(app: FastifyInstance, options: {
  binary(): string;
  loginInProgress(): boolean;
  closeRunners(): void;
}) {
  app.get('/api/gemini/account', async () => geminiAccount(options.binary(), true));
  app.post('/api/gemini/logout', async (_req, reply) => {
    if (options.loginInProgress()) return reply.code(409).send({ error: 'Дождитесь завершения входа Gemini' });
    const binary = options.binary();
    const connection = connectGemini(binary, os.homedir());
    try {
      await connection.initialize();
      await connection.agent.request('logout', {}, acpTimeout(8000));
      options.closeRunners();
      await geminiAccount(binary, true);
      return { ok: true };
    } catch { return reply.code(503).send({ error: 'Не удалось выйти из Gemini' }); }
    finally { connection.close(); }
  });
}
