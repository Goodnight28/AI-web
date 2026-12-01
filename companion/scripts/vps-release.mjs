import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const web = path.join(root, 'web');
const webRequire = createRequire(path.join(web, 'package.json'));
const { build } = await import(pathToFileURL(webRequire.resolve('vite')).href);
const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-web-vps-release-'));
const archive = path.join(root, 'companion/dist/service/assets/vps-release.tar.gz');
const run = promisify(execFile);

try {
  // Build from the same checkout as the Mac app. Never include a developer's settings,
  // dependencies, or previously published desktop installers in the VPS payload.
  await fs.mkdir(path.join(stage, 'server'));
  await fs.mkdir(path.join(stage, 'deploy'));
  const publicDir = path.join(stage, 'public');
  await fs.mkdir(publicDir);
  for (const asset of ['manifest.webmanifest', 'favicon.svg', 'icon-192.png', 'icon-512.png',
    'icon-maskable-512.png', 'apple-touch-icon.png', 'third-party-notices.txt']) {
    await fs.copyFile(path.join(web, 'public', asset), path.join(publicDir, asset));
  }
  await build({ root: web, publicDir, logLevel: 'warn', build: { outDir: path.join(stage, 'web/dist'), emptyOutDir: true } });

  await fs.cp(path.join(root, 'server/src'), path.join(stage, 'server/src'), {
    recursive: true,
    async filter(file) {
      const st = await fs.lstat(file);
      if (st.isDirectory()) return path.basename(file) !== 'fixtures';
      return st.isFile() && file.endsWith('.ts') && !file.endsWith('.test.ts');
    },
  });
  for (const file of ['package.json', 'package-lock.json', 'whisper_worker.py']) {
    await fs.copyFile(path.join(root, 'server', file), path.join(stage, 'server', file));
  }
  for (const file of [
    'bootstrap-vps.sh', 'setup-root.sh', 'claude-web', 'claude-web.service',
    'claude-web-access', 'claude-web-allow-ip', 'claude-web-access.service',
    'claude-web-access.timer', 'claude-web-access.sudoers', 'authorize-computer.sh',
    'install-codex.sh', 'install-login-browser.sh', 'enable-login-browser-sandbox.sh',
    'install-gemini.sh', 'enable-gemini-sandbox.sh', 'install-whisper.sh', 'enable-whisper-priority.sh',
  ]) {
    await fs.copyFile(path.join(root, 'deploy', file), path.join(stage, 'deploy', file));
  }
  await fs.mkdir(path.dirname(archive), { recursive: true });
  await run('/usr/bin/tar', ['--no-xattrs', '--no-acls', '--no-fflags', '-czf', archive, '-C', stage, 'deploy', 'server', 'web'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
} finally {
  await fs.rm(stage, { recursive: true, force: true });
}
