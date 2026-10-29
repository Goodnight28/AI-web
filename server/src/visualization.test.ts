import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import * as visualization from './visualization.ts';

test('visualization page isolates script and does not relax network or ancestor restrictions', async (t) => {
  const app = Fastify();
  visualization.registerVisualizationRoutes(app);
  t.after(() => app.close());
  const response = await app.inject('/api/visualization');
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['x-frame-options'], 'SAMEORIGIN');
  const policy = String(response.headers['content-security-policy']);
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /connect-src 'none'/);
  assert.match(policy, /frame-ancestors 'self'/);
  assert.match(policy, /script-src 'unsafe-inline'/);
});

test('visualization instructions add to, rather than replace, existing thread instructions', () => {
  const visualizationConfig = (visualization as any).visualizationConfig;
  assert.equal(typeof visualizationConfig, 'function');
  const config = visualizationConfig({ developer_instructions: 'Existing rule', 'mcp_servers.test': { command: 'test' } });
  assert.match(config.developer_instructions as string, /^Existing rule\n\n/);
  assert.match(config.developer_instructions as string, /html-visualization/);
  assert.deepEqual(config['mcp_servers.test'], { command: 'test' });
  assert.match(visualizationConfig().developer_instructions as string, /html-visualization/);
});
