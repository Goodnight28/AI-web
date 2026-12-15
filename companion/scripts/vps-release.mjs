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
const archive = process.env.AI_WEB_VPS_ARCHIVE
  ? path.resolve(process.env.AI_WEB_VPS_ARCHIVE)
  : path.join(root, 'companion/dist/service/assets/vps-release.tar.gz');
const run = promisify(execFile);

async function buildVersionMetadata() {
  if (process.env.AI_WEB_RELEASE_META_FILE) {
    const meta = JSON.parse(await fs.readFile(path.resolve(process.env.AI_WEB_RELEASE_META_FILE), 'utf8'));
    return {
      version: meta.version,
      commit: meta.commit ?? '',
      publishedAt: meta.publishedAt ?? new Date().toISOString(),
      summary: meta.summary ?? '',
      notes: meta.notes ?? '',
      history: Array.isArray(meta.history) ? meta.history : [],
    };
  }
  const companionPkg = JSON.parse(await fs.readFile(path.join(root, 'companion/package.json'), 'utf8'));
  return {
    version: companionPkg.version,
    commit: '',
    publishedAt: new Date().toISOString(),
    summary: '',
    notes: '',
    history: [],
  };
}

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
  await fs.copyFile(
    path.join(root, 'companion/assets/update-public.pem'),
    path.join(stage, 'server/update-public.pem'),
  );
  const versionMeta = await buildVersionMetadata();
  await fs.writeFile(
    path.join(stage, 'server/version.json'),
    JSON.stringify(versionMeta, null, 2) + '\n',
  );
  for (const file of [
    'bootstrap-vps.sh', 'update-vps.sh', 'mobile-access.sh', 'setup-root.sh', 'claude-web', 'claude-web.service',
    'claude-web-access', 'claude-web-allow-ip', 'claude-web-access.service',
    'claude-web-access.timer', 'claude-web-access.sudoers', 'authorize-computer.sh',
    'install-codex.sh', 'install-login-browser.sh', 'enable-login-browser-sandbox.sh',
    'install-gemini.sh', 'enable-gemini-sandbox.sh', 'install-whisper.sh', 'enable-whisper-priority.sh',
  ]) {
    await fs.copyFile(path.join(root, 'deploy', file), path.join(stage, 'deploy', file));
  }
  await fs.mkdir(path.dirname(archive), { recursive: true });
  const tarBin = process.platform === 'darwin' ? '/usr/bin/tar' : 'tar';
  const tarArgs = process.platform === 'darwin'
    ? ['--no-xattrs', '--no-acls', '--no-fflags', '-czf', archive, '-C', stage, 'deploy', 'server', 'web']
    : ['-czf', archive, '-C', stage, 'deploy', 'server', 'web'];
  await run(tarBin, tarArgs, {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
} finally {
  await fs.rm(stage, { recursive: true, force: true });
}
