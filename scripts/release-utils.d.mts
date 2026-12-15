import type { KeyObject } from 'node:crypto';

export const DEFAULT_GITHUB_REPO: string;
export const MAX_HISTORY_ENTRIES: number;

export interface ParsedCommit {
  sha: string;
  title: string;
}

export interface ReleaseHistoryEntry {
  version: string;
  commit?: string;
  publishedAt?: string;
  summary: string;
  notes: string;
}

export function parseSemver(version: string): [number, number, number];
export function compareSemver(a: string, b: string): number;
export function computeNextVersion(baseVersion: string, latestTagVersion?: string): string;
export function extractManualNotes(markdown: string, version?: string): string;
export function parseGitCommits(rawLog: string): ParsedCommit[];
export function buildReleaseNotes(options: {
  version: string;
  manualNotes?: string;
  commits?: ParsedCommit[];
  commit?: string;
}): { summary: string; notes: string };
export function mergeReleaseHistory(
  prevHistory: ReleaseHistoryEntry[] | unknown,
  entry: ReleaseHistoryEntry,
  maxEntries?: number,
): ReleaseHistoryEntry[];
export function loadOptionalPrivateKey(envValue?: string, publicKeyPem?: string): KeyObject | null;
export function signUpdateRelease(release: unknown, privateKey: KeyObject): string;
export function verifyUpdateSignature(release: unknown, signature: string, publicKeyPem: string): boolean;
