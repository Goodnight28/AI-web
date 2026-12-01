import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const version = '22.23.0',
  filename = `node-v${version}-darwin-arm64.tar.gz`,
  sha256 = 'e0f383a215dd3093de6d2c74f87056dc2306a2e09ad494cbffdba28f89046f56';
if (process.platform !== 'darwin' || process.arch !== 'arm64')
  throw new Error('Сборка сейчас поддерживает Mac с Apple Silicon');
const destination = path.resolve('dist/runtime');
await fs.mkdir(destination, { recursive: true });
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-web-node-'));
try {
  const cache = path.resolve('release/.runtime', filename);
  await fs.mkdir(path.dirname(cache), { recursive: true });
  const cached = await fs.readFile(cache).catch(() => null);
  const valid =
    cached && createHash('sha256').update(cached).digest('hex') === sha256;
  const archive = path.join(temporary, filename);
  if (valid) await fs.writeFile(archive, cached);
  else {
    const file = await fs.open(archive, 'wx'),
      hash = createHash('sha256');
    let size = 0;
    try {
      await new Promise((resolve, reject) => {
        const request = https.get(
          `https://nodejs.org/dist/v${version}/${filename}`,
          async (response) => {
            try {
              if (response.statusCode !== 200)
                throw new Error('Node download HTTP ' + response.statusCode);
              for await (const chunk of response) {
                size += chunk.length;
                if (size > 100 * 1024 * 1024)
                  throw new Error('Node archive too large');
                hash.update(chunk);
                await file.writeFile(chunk);
              }
              resolve();
            } catch (error) {
              response.destroy();
              reject(error);
            }
          },
        );
        request.setTimeout(30000, () =>
          request.destroy(new Error('Node download timed out')),
        );
        request.on('error', reject);
      });
    } finally {
      await file.close();
    }
    if (hash.digest('hex') !== sha256)
      throw new Error('Official Node archive checksum mismatch');
    await fs.copyFile(archive, cache + '.tmp');
    await fs.rename(cache + '.tmp', cache);
  }
  await run('/usr/bin/tar', [
    '-xzf',
    archive,
    '-C',
    temporary,
    `node-v${version}-darwin-arm64/bin/node`,
    `node-v${version}-darwin-arm64/LICENSE`,
  ]);
  const root = path.join(temporary, `node-v${version}-darwin-arm64`);
  await fs.copyFile(
    path.join(root, 'bin/node'),
    path.join(destination, 'node'),
  );
  await fs.chmod(path.join(destination, 'node'), 0o755);
  await fs.copyFile(
    path.join(root, 'LICENSE'),
    path.join(destination, 'LICENSE'),
  );
  console.log(`Bundled official Node ${version} (SHA256 verified)`);
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
