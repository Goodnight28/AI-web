import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import compress from '@fastify/compress';
import serveStatic from '@fastify/static';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { gunzipSync } from 'node:zlib';
import { registerDesktopDownloads } from './desktop-downloads.ts';

test('installer downloads preserve bytes and ranges through gzip-capable proxies', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-web-downloads-'));
  const downloads = path.join(directory, 'downloads'); await fs.mkdir(downloads);
  const binary = Buffer.concat([Buffer.from([0x78, 0x01]), Buffer.alloc(8192, 0x61)]);
  await fs.writeFile(path.join(downloads, 'AI-web-Connect-mac-arm64.dmg'), binary);
  const app = Fastify();
  await app.register(compress, { threshold: 2048 });
  await app.register(serveStatic, { root: directory, index: false });
  registerDesktopDownloads(app, downloads);
  const text = JSON.stringify({ value: 'sample '.repeat(1000) });
  app.get('/api/sample', (_request, reply) => reply.type('application/json').send(text));
  try {
    for (const encoding of ['gzip', 'br', 'identity']) {
      const response = await app.inject({ url: '/downloads/AI-web-Connect-mac-arm64.dmg', headers: { 'accept-encoding': encoding } });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['content-encoding'], undefined);
      assert.equal(Number(response.headers['content-length']), binary.length);
      assert.deepEqual(response.rawPayload, binary);
    }
    const range = await app.inject({ url: '/downloads/AI-web-Connect-mac-arm64.dmg', headers: { range: 'bytes=2-17', 'accept-encoding': 'gzip' } });
    assert.equal(range.statusCode, 206); assert.deepEqual(range.rawPayload, binary.subarray(2, 18));
    assert.equal(range.headers['content-encoding'], undefined);
    const blocked = await app.inject('/downloads/%2Fetc%2Fpasswd'); assert.equal(blocked.statusCode, 404);
    const response = await app.inject({ url: '/api/sample', headers: { 'accept-encoding': 'gzip' } });
    assert.equal(response.headers['content-encoding'], 'gzip');
    assert.equal(gunzipSync(response.rawPayload).toString(), text);
  } finally { await app.close(); await fs.rm(directory, { recursive: true, force: true }); }
});
