import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadOptionalPrivateKey, signUpdateRelease } from '../../scripts/release-utils.mjs';

const run = promisify(execFile);
const project = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const { version } = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
const application = path.join(project, 'release/AI-web-darwin-arm64/AI-web.app');
const publicKey = await fs.readFile(path.join(project, 'assets/update-public.pem'), 'utf8');

const baseUrlArg = arg('base-url', process.env.AI_WEB_RELEASE_BASE_URL || '');
const outDirArg = arg('out-dir', process.env.AI_WEB_RELEASE_OUT_DIR || '');
const metaPath = arg('meta', process.env.AI_WEB_RELEASE_META_FILE || '');
const githubMode = Boolean(baseUrlArg);

const defaultKeyFile = path.join(os.homedir(), 'Library/Application Support/AI-web Connect/release-signing-key.pem');
const envKey = process.env.AI_WEB_UPDATE_PRIVATE_KEY || (!githubMode ? defaultKeyFile : '');
const key = loadOptionalPrivateKey(envKey, publicKey);
if (!githubMode && !key) {
  throw new Error('Set AI_WEB_UPDATE_PRIVATE_KEY to sign the update feed');
}

await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', application]);
const { stdout } = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(application, 'Contents/Info.plist')]);
const info = JSON.parse(stdout);
if (info.CFBundleIdentifier !== 'com.aiweb.connect' || info.CFBundleShortVersionString !== version) {
  throw new Error('Package the correct app version first');
}

const downloads = outDirArg ? path.resolve(outDirArg) : path.resolve(project, '../web/public/downloads');
await fs.mkdir(downloads, { recursive: true });
const filename = `AI-web-${version}-mac-arm64.zip`;
const archive = path.join(downloads, filename);
const temporary = archive + '.next';
await run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', application, temporary]);
await fs.rename(temporary, archive);
const payload = await fs.readFile(archive);

let url;
if (baseUrlArg) {
  url = `${baseUrlArg.replace(/\/+$/, '')}/${filename}`;
} else {
  if (!process.env.AI_WEB_RELEASE_ORIGIN) {
    throw new Error('Set AI_WEB_RELEASE_ORIGIN (or --base-url) to the https address of the update server');
  }
  const origin = new URL(process.env.AI_WEB_RELEASE_ORIGIN).origin;
  url = `${origin}/downloads/${filename}`;
}

let meta = null;
if (metaPath) {
  meta = JSON.parse(await fs.readFile(path.resolve(metaPath), 'utf8'));
}

const release = {
  version,
  platform: 'darwin',
  arch: 'arm64',
  bundleId: 'com.aiweb.connect',
  url,
  sha256: createHash('sha256').update(payload).digest('hex'),
  size: payload.length,
  ...(meta?.commit ? { commit: meta.commit } : {}),
  ...(meta?.publishedAt ? { publishedAt: meta.publishedAt } : {}),
  ...(meta?.summary ? { summary: meta.summary } : {}),
  ...(meta?.notes ? { notes: meta.notes } : {}),
  ...(Array.isArray(meta?.history) ? { history: meta.history } : {}),
};

const feedPayload = key
  ? { release, signature: signUpdateRelease(release, key) }
  : { release };

const feed = path.join(downloads, 'ai-web-mac-arm64-update.json');
await fs.writeFile(feed + '.next', JSON.stringify(feedPayload, null, 2) + '\n');
await fs.rename(feed + '.next', feed);
console.log(JSON.stringify({ feed, archive, version, size: release.size, sha256: release.sha256, signed: Boolean(key) }));
