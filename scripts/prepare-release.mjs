#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildReleaseNotes,
  computeNextVersion,
  extractManualNotes,
  mergeReleaseHistory,
  parseGitCommits,
} from './release-utils.mjs';

const root = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

const pkg = JSON.parse(await fs.readFile(path.join(root, 'companion/package.json'), 'utf8'));
const latestTag = arg('latest-tag', process.env.LATEST_RELEASE_TAG || '');
const prevCommitArg = arg('prev-commit', process.env.PREV_RELEASE_COMMIT || '');
const overrideVersion = arg('version', process.env.RELEASE_VERSION || '');
const prevManifestPath = arg('prev-manifest', process.env.PREV_MANIFEST_PATH || '');
const outDir = path.resolve(arg('out-dir', path.join(root, 'dist/release')));

const version = overrideVersion ? overrideVersion.replace(/^v/, '') : computeNextVersion(pkg.version, latestTag);
const tag = `v${version}`;
const commit = git(['rev-parse', 'HEAD']) || 'unknown';
const shortCommit = commit.slice(0, 7);
const publishedAt = new Date().toISOString();

let prevRef = '';
if (latestTag && git(['rev-parse', '--verify', `refs/tags/${latestTag}`])) {
  prevRef = latestTag;
} else if (prevCommitArg && git(['cat-file', '-e', `${prevCommitArg}^{commit}`]) !== null && git(['rev-parse', '--verify', `${prevCommitArg}^{commit}`])) {
  prevRef = prevCommitArg;
}

const range = prevRef ? `${prevRef}..HEAD` : '-n 15';
const rawLog = range.startsWith('-n ')
  ? git(['log', '-n', '15', '--format=%H%x1f%s%x1f%b%x1e'])
  : git(['log', range, '--format=%H%x1f%s%x1f%b%x1e']);

let manualMarkdown = '';
for (const candidate of ['RELEASE_NOTES.md', 'CHANGELOG.md']) {
  try {
    manualMarkdown = await fs.readFile(path.join(root, candidate), 'utf8');
    if (manualMarkdown.trim()) break;
  } catch {
    // optional
  }
}

const manualNotes = extractManualNotes(manualMarkdown, version);
const commits = parseGitCommits(rawLog);
const { summary, notes } = buildReleaseNotes({ version, manualNotes, commits, commit: shortCommit });

let prevHistory = [];
if (prevManifestPath) {
  try {
    const prev = JSON.parse(await fs.readFile(prevManifestPath, 'utf8'));
    const inner = prev.release ?? prev;
    if (Array.isArray(inner.history)) prevHistory = inner.history;
  } catch {
    // ignore missing or malformed previous manifest
  }
}

const historyEntry = { version, commit: shortCommit, publishedAt, summary, notes };
const history = mergeReleaseHistory(prevHistory, historyEntry);

const meta = {
  version,
  tag,
  commit: shortCommit,
  fullCommit: commit,
  publishedAt,
  summary,
  notes,
  history,
};

await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(path.join(outDir, 'release-meta.json'), JSON.stringify(meta, null, 2) + '\n');
await fs.writeFile(path.join(outDir, 'release-notes.md'), notes + '\n');

if (process.env.GITHUB_OUTPUT) {
  const lines = [
    `version=${version}`,
    `tag=${tag}`,
    `commit=${shortCommit}`,
    `published_at=${publishedAt}`,
  ];
  await fs.appendFile(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
}

console.log(JSON.stringify({ version, tag, commit: shortCommit, summary, outDir }));
