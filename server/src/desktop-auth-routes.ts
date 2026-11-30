import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { COOKIE_NAME, type AuthService } from './auth.ts';
import { DesktopAuth, DesktopAuthError } from './desktop-auth.ts';

export const DESKTOP_PUBLIC_ROUTES = ['/api/auth/desktop/start', '/api/auth/desktop/poll', '/api/auth/desktop/cancel'];
export function desktopAuthRoutes(app: FastifyInstance, auth: Pick<AuthService, 'configured' | 'getLock' | 'desktopSession'>) {
  const grants = new DesktopAuth();
  const body = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const handle = (run: (req: FastifyRequest, reply: FastifyReply) => unknown) => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      if (!auth.configured) throw new DesktopAuthError(503, 'Авторизация на сервере не настроена');
      if (auth.getLock()) throw new DesktopAuthError(423, 'Вход заблокирован на сервере');
      return run(req, reply);
    } catch (error) {
      if (!(error instanceof DesktopAuthError)) throw error;
      return reply.code(error.status).send({ error: error.message });
    }
  };
  app.post('/api/auth/desktop/start', handle((req) => {
    const b = body(req.body);
    return grants.start(req.ip, b.challenge, b.name);
  }));
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  app.get('/api/auth/desktop/:id', handle((req) => grants.info(id(req))));
  app.post('/api/auth/desktop/:id/approve', handle((req) => {
    grants.approve(id(req), body(req.body).code, req.webSession!.hash);
    return { ok: true };
  }));
  app.post('/api/auth/desktop/:id/deny', handle((req) => {
    grants.deny(id(req)); return { ok: true };
  }));
  app.post('/api/auth/desktop/poll', handle((req, reply) => {
    const b = body(req.body);
    const result = grants.poll(String(b.id ?? ''), b.verifier, source => auth.desktopSession(source, req.ip, String(req.headers['user-agent'] || '')));
    if (result.state === 'pending') return result;
    reply.header('set-cookie', `${COOKIE_NAME}=${result.token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${result.maxAgeSec}`);
    return { state: 'complete' }; // No token in the browser, callback URL or renderer.
  }));
  app.post('/api/auth/desktop/cancel', handle((req) => {
    const b = body(req.body); grants.cancel(String(b.id ?? ''), b.verifier); return { ok: true };
  }));
}
