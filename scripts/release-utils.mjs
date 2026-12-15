import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import fs from 'node:fs';

export const DEFAULT_GITHUB_REPO = 'Goodnight28/AI-web';
export const MAX_HISTORY_ENTRIES = 20;

export function parseSemver(version) {
  const clean = String(version).trim().replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(clean)) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  return clean.split('.').map(Number);
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * Computes the next strictly increasing X.Y.Z release version.
 * - If baseVersion (e.g. from companion/package.json) is strictly greater than latestTagVersion, use baseVersion.
 * - Otherwise increment the patch of latestTagVersion so every push to main gets a unique, monotonic version.
 */
export function computeNextVersion(baseVersion, latestTagVersion = '') {
  const base = parseSemver(baseVersion);
  const baseStr = base.join('.');
  if (!latestTagVersion || !String(latestTagVersion).trim()) {
    return baseStr;
  }
  const latest = parseSemver(latestTagVersion);
  const latestStr = latest.join('.');
  if (compareSemver(baseStr, latestStr) > 0) {
    return baseStr;
  }
  return `${latest[0]}.${latest[1]}.${latest[2] + 1}`;
}

/**
 * Extracts optional manually authored release notes from RELEASE_NOTES.md.
 * Supports either `## v<version>` / `## <version>` or `## Unreleased` / `## Неопубликованное`.
 */
export function extractManualNotes(markdown, version) {
  if (!markdown || !markdown.trim()) return '';
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (current) sections.push(current);
      current = { title: heading[1].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  const cleanVersion = version ? String(version).replace(/^v/, '') : '';
  const match = sections.find((section) => {
    const normalized = section.title.replace(/^\[|\]$/g, '').trim();
    return (
      (cleanVersion && (normalized === cleanVersion || normalized === `v${cleanVersion}`)) ||
      /^unreleased$/i.test(normalized) ||
      /^неопубликованн/i.test(normalized)
    );
  });
  return match ? match.lines.join('\n').trim() : '';
}

const NOISE_SUBJECT = /^(?:Merge (?:remote-tracking )?branch ['"].*['"] into |Merge pull request #\d+ from |Release AI-web \d+\.\d+\.\d+\b|Bump version\b)/i;

/**
 * Parses `git log --format=%H%x1f%s%x1f%b%x1e` output into clean bullet points.
 */
export function parseGitCommits(rawLog) {
  if (!rawLog || !rawLog.trim()) return [];
  const entries = rawLog.split('\x1e').map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const commits = [];
  for (const entry of entries) {
    const [sha = '', subjectRaw = '', bodyRaw = ''] = entry.split('\x1f');
    const subject = subjectRaw.trim();
    if (!subject) continue;

    // For PR merge commits, prefer the PR title from the body if present.
    let title = subject;
    const prMatch = /^Merge pull request #(\d+) from .+$/.exec(subject);
    if (prMatch) {
      const prTitle = bodyRaw
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean);
      if (!prTitle) continue;
      title = `${prTitle} (#${prMatch[1]})`;
    } else if (NOISE_SUBJECT.test(subject)) {
      continue;
    }

    const dedupeKey = title.toLowerCase().replace(/\s*\(#\d+\)$/, '');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    commits.push({ sha: sha.slice(0, 7), title });
  }
  return commits;
}

/**
 * Generates clean Markdown release notes and a single-line summary.
 */
export function buildReleaseNotes({ version, manualNotes = '', commits = [], commit = '' }) {
  const manual = manualNotes.trim();
  const parts = [];
  if (manual) {
    parts.push(manual);
  }
  if (commits.length > 0) {
    const bullets = commits.map((item) => `- ${item.title}`).join('\n');
    if (manual) {
      parts.push(`### Изменения\n\n${bullets}`);
    } else {
      parts.push(bullets);
    }
  }
  if (!parts.length) {
    parts.push(`- Техническое обновление AI-web ${version}${commit ? ` (${commit.slice(0, 7)})` : ''}`);
  }
  const notes = parts.join('\n\n').trim();
  const firstLine = notes
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#'));
  const summary = (firstLine || `Обновление AI-web ${version}`)
    .replace(/^[-*•]\s+/, '')
    .slice(0, 140);
  return { summary, notes };
}

export function mergeReleaseHistory(prevHistory, entry, maxEntries = MAX_HISTORY_ENTRIES) {
  const existing = Array.isArray(prevHistory) ? prevHistory : [];
  const filtered = existing.filter(
    (item) => item && typeof item.version === 'string' && item.version !== entry.version,
  );
  return [entry, ...filtered].slice(0, maxEntries);
}

export function loadOptionalPrivateKey(envValue, publicKeyPem) {
  if (!envValue || !envValue.trim()) return null;
  const trimmed = envValue.trim();
  const pem = trimmed.includes('-----BEGIN') ? trimmed : fs.readFileSync(trimmed, 'utf8');
  const key = createPrivateKey(pem);
  if (publicKeyPem) {
    const derived = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString().trim();
    if (derived !== publicKeyPem.trim()) {
      throw new Error('The private update signing key does not match the embedded public key');
    }
  }
  return key;
}

export function signUpdateRelease(release, privateKey) {
  return sign(null, Buffer.from(JSON.stringify(release)), privateKey).toString('base64');
}

export function verifyUpdateSignature(release, signature, publicKeyPem) {
  return verify(
    null,
    Buffer.from(JSON.stringify(release)),
    createPublicKey(publicKeyPem),
    Buffer.from(signature, 'base64'),
  );
}
