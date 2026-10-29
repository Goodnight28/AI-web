import type { FastifyInstance } from 'fastify';

export const VISUALIZATION_INSTRUCTIONS = 'Claude Web supports inline interactive visualizations: when an interactive visual is useful, place a complete, self-contained HTML document in a fenced code block labeled html-visualization. Include any CSS and JavaScript inline; network access and external libraries are unavailable. Regular HTML examples should use the html code fence.';

export function visualizationConfig(config?: Record<string, unknown>): Record<string, unknown> {
  const existing = typeof config?.developer_instructions === 'string' ? config.developer_instructions : '';
  return { ...config, developer_instructions: [existing, VISUALIZATION_INSTRUCTIONS].filter(Boolean).join('\n\n') };
}

/** An opaque-origin sandbox receives the HTML in the URL fragment, never in a server request. */
export function registerVisualizationRoutes(app: FastifyInstance) {
  app.get('/api/visualization', async (_req, reply) => {
    reply.header('content-security-policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
    reply.header('x-frame-options', 'SAMEORIGIN');
    return reply.type('text/html; charset=utf-8').send('<!doctype html><meta charset="utf-8"><script>document.open();document.write(decodeURIComponent(location.hash.slice(1)));document.close()</script>');
  });
}
