#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_GITHUB_REPO,
  loadOptionalPrivateKey,
  signUpdateRelease,
} from './release-utils.mjs';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const metaFile = path.resolve(arg('meta', path.join(root, 'dist/release/release-meta.json')));
const outDir = path.resolve(arg('out-dir', path.dirname(metaFile)));
const repo = arg('repo', process.env.GITHUB_REPOSITORY || DEFAULT_GITHUB_REPO);
const meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
const archivePath = path.join(outDir, 'vps-release.tar.gz');

await fs.mkdir(outDir, { recursive: true });
await run(process.execPath, [path.join(root, 'companion/scripts/vps-release.mjs')], {
  cwd: root,
  env: {
    ...process.env,
    AI_WEB_VPS_ARCHIVE: archivePath,
    AI_WEB_RELEASE_META_FILE: metaFile,
  },
  maxBuffer: 20 * 1024 * 1024,
});

const payload = await fs.readFile(archivePath);
const sha256 = createHash('sha256').update(payload).digest('hex');
const baseUrl = arg(
  'base-url',
  process.env.AI_WEB_RELEASE_BASE_URL || `https://github.com/${repo}/releases/download/${meta.tag}`,
).replace(/\/+$/, '');

const release = {
  version: meta.version,
  commit: meta.commit,
  publishedAt: meta.publishedAt,
  platform: 'linux',
  arch: 'x64',
  url: `${baseUrl}/vps-release.tar.gz`,
  sha256,
  size: payload.length,
  summary: meta.summary,
  notes: meta.notes,
  history: meta.history,
};

const publicKey = await fs.readFile(path.join(root, 'companion/assets/update-public.pem'), 'utf8');
const privateKey = loadOptionalPrivateKey(process.env.AI_WEB_UPDATE_PRIVATE_KEY, publicKey);
const manifest = privateKey
  ? { release, signature: signUpdateRelease(release, privateKey) }
  : { release };

const manifestPath = path.join(outDir, 'vps-update.json');
await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
await fs.copyFile(path.join(root, 'deploy/update-vps.sh'), path.join(outDir, 'update-vps.sh'));
await fs.chmod(path.join(outDir, 'update-vps.sh'), 0o755);

console.log(JSON.stringify({
  version: release.version,
  archive: archivePath,
  manifest: manifestPath,
  size: release.size,
  sha256: release.sha256,
  signed: Boolean(privateKey),
}));
