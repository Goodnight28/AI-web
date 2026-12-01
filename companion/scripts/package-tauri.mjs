import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile),
  options = {
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin:' + process.env.PATH,
    },
  };
process.chdir(path.resolve(import.meta.dirname, '..'));
await import('../build.mjs');
await import('./runtime.mjs');
await run(
  path.resolve('node_modules/.bin/tauri'),
  ['build', '--bundles', 'app'],
  options,
);
const packaged = path.resolve(
    'src-tauri/target/release/bundle/macos/AI-web.app',
  ),
  release = path.resolve('release/AI-web-darwin-arm64/AI-web.app');
await fs.mkdir(path.dirname(release), { recursive: true });
await fs.rm(release, { recursive: true, force: true });
await run('/usr/bin/ditto', [packaged, release], options);
await run(
  '/usr/bin/codesign',
  ['--force', '--deep', '--sign', '-', release],
  options,
);
await run(
  '/usr/bin/codesign',
  ['--verify', '--deep', '--strict', release],
  options,
);
console.log(release);
