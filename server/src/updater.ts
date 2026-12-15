import { createHash, createPublicKey, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR, DEFAULT_UPDATE_FEED_URL, type Config } from './config.ts';
import type { PendingWhatsNew, ReleaseNoteEntry, UpdatesState } from './state.ts';
import { escapeHtml } from './telegram.ts';

const execFileAsync = promisify(execFile);

const OFFICIAL_GITHUB_REPO = 'Goodnight28/AI-web';
const OFFICIAL_RELEASE_PREFIX = `https://github.com/${OFFICIAL_GITHUB_REPO}/releases/`;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_ARCHIVE_BYTES = 250 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_HISTORY_ENTRIES = 20;

export interface VpsRelease {
  version: string;
  commit?: string;
  publishedAt?: string;
  platform: 'linux';
  arch: 'x64';
  url: string;
  sha256: string;
  size: number;
  summary?: string;
  notes?: string;
  history?: ReleaseNoteEntry[];
}

export interface SignedVpsManifest {
  release: VpsRelease;
  signature?: string;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'current'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'waiting_idle'
  | 'restarting'
  | 'error';

export interface UpdateStatus {
  currentVersion: string;
  commit?: string;
  publishedAt?: string;
  autoUpdate: boolean;
  managedInstall: boolean;
  phase: UpdatePhase;
  availableVersion?: string;
  availableSummary?: string;
  availableNotes?: string;
  progress?: number;
  error?: string;
  checkedAt?: number;
  installedAt?: number;
  pendingWhatsNew: PendingWhatsNew | null;
  history: ReleaseNoteEntry[];
}

export interface InstalledVersionMeta {
  version: string;
  commit?: string;
  publishedAt?: string;
  summary?: string;
  notes?: string;
  history?: ReleaseNoteEntry[];
}

export function parseVersion(version: string): [number, number, number] {
  const clean = version.trim().replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(clean)) {
    throw new Error(`Некорректная версия: ${version}`);
  }
  const [major, minor, patch] = clean.split('.').map(Number);
  return [major, minor, patch];
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
}

export function isOfficialGitHubReleaseUrl(urlStr: string): boolean {
  try {
    const url = new URL(urlStr);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return false;
    return url.href.startsWith(OFFICIAL_RELEASE_PREFIX);
  } catch {
    return false;
  }
}

export function isAllowedDownloadRedirect(targetUrl: string, feedUrl: string): boolean {
  try {
    const target = new URL(targetUrl);
    const feed = new URL(feedUrl);
    if (target.username || target.password) return false;
    if (isLoopbackHttp(feed) && isLoopbackHttp(target) && target.origin === feed.origin) return true;
    if (target.protocol !== 'https:') return false;
    if (target.origin === feed.origin) return true;
    if (
      target.hostname === 'github.com' ||
      target.hostname === 'objects.githubusercontent.com' ||
      target.hostname === 'release-assets.githubusercontent.com' ||
      target.hostname.endsWith('.githubusercontent.com')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeHistoryEntry(raw: unknown): ReleaseNoteEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.version !== 'string') return null;
  try {
    parseVersion(item.version);
  } catch {
    return null;
  }
  const notes = typeof item.notes === 'string' ? item.notes.trim() : '';
  const summary =
    typeof item.summary === 'string' && item.summary.trim()
      ? item.summary.trim()
      : notes.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'))?.replace(/^[-*•]\s+/, '').slice(0, 140) ||
        `Обновление AI-web ${item.version}`;
  return {
    version: item.version.replace(/^v/, ''),
    ...(typeof item.commit === 'string' && item.commit ? { commit: item.commit } : {}),
    ...(typeof item.publishedAt === 'string' && item.publishedAt ? { publishedAt: item.publishedAt } : {}),
    summary,
    notes: notes || `- Обновление AI-web ${item.version}`,
  };
}

export function mergeHistory(incoming: ReleaseNoteEntry[], existing: ReleaseNoteEntry[]): ReleaseNoteEntry[] {
  const map = new Map<string, ReleaseNoteEntry>();
  for (const item of [...incoming, ...existing]) {
    if (!item?.version || map.has(item.version)) continue;
    map.set(item.version, item);
  }
  return [...map.values()]
    .sort((a, b) => {
      try {
        if (isNewerVersion(a.version, b.version)) return -1;
        if (isNewerVersion(b.version, a.version)) return 1;
        return 0;
      } catch {
        return 0;
      }
    })
    .slice(0, MAX_HISTORY_ENTRIES);
}

export function collectReleasesBetween(
  history: ReleaseNoteEntry[],
  fromVersion: string | undefined,
  toVersion: string,
  fallbackEntry: ReleaseNoteEntry,
): ReleaseNoteEntry[] {
  const matching = history.filter((item) => {
    try {
      const notAfterTarget = item.version === toVersion || isNewerVersion(toVersion, item.version);
      const afterPrevious = !fromVersion || isNewerVersion(item.version, fromVersion);
      return notAfterTarget && afterPrevious;
    } catch {
      return false;
    }
  });
  return matching.length ? matching : [fallbackEntry];
}

export function verifyVpsManifest(
  raw: unknown,
  publicKeyPem: string,
  feedUrl: string,
): VpsRelease {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Некорректный формат манифеста обновлений');
  }
  const container = raw as Partial<SignedVpsManifest> & Partial<VpsRelease>;
  const release = (container.release && typeof container.release === 'object' ? container.release : container) as VpsRelease;
  const signature = typeof container.signature === 'string' ? container.signature : undefined;

  if (!release || typeof release !== 'object') {
    throw new Error('В манифесте отсутствуют данные релиза');
  }
  parseVersion(String(release.version ?? ''));

  const feed = new URL(feedUrl);
  const officialFeed = isOfficialGitHubReleaseUrl(feedUrl);
  const loopbackTestFeed = isLoopbackHttp(feed);

  if (signature !== undefined) {
    if (!publicKeyPem) {
      throw new Error('Не найден публичный ключ проверки подписи обновления');
    }
    const ok = verify(
      null,
      Buffer.from(JSON.stringify(release)),
      createPublicKey(publicKeyPem),
      Buffer.from(signature, 'base64'),
    );
    if (!ok) {
      throw new Error('Подпись обновления не прошла проверку');
    }
  } else if (!officialFeed && !loopbackTestFeed) {
    throw new Error('Для стороннего сервера обновлений требуется цифровая подпись');
  }

  if (release.platform !== 'linux' || release.arch !== 'x64') {
    throw new Error('Пакет обновления предназначен для другой платформы');
  }
  if (typeof release.url !== 'string' || !release.url) {
    throw new Error('В манифесте не указан адрес архива');
  }
  const archiveUrl = new URL(release.url);
  if (archiveUrl.username || archiveUrl.password) {
    throw new Error('Некорректный адрес архива обновления');
  }
  if (officialFeed) {
    const expectedPrefix = `${OFFICIAL_RELEASE_PREFIX}download/v${release.version}/`;
    if (!archiveUrl.href.startsWith(expectedPrefix) || !archiveUrl.pathname.endsWith('.tar.gz') || archiveUrl.search || archiveUrl.hash) {
      throw new Error('Адрес архива не соответствует официальному релизу GitHub');
    }
  } else if (!loopbackTestFeed) {
    if (archiveUrl.protocol !== 'https:' || archiveUrl.origin !== feed.origin || !archiveUrl.pathname.endsWith('.tar.gz')) {
      throw new Error('Адрес архива не совпадает с сервером обновлений');
    }
  } else if (archiveUrl.origin !== feed.origin) {
    throw new Error('Адрес архива не совпадает с тестовым сервером обновлений');
  }

  if (typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(release.sha256)) {
    throw new Error('Некорректная контрольная сумма SHA-256 в манифесте');
  }
  if (!Number.isSafeInteger(release.size) || release.size < 1 || release.size > MAX_ARCHIVE_BYTES) {
    throw new Error('Некорректный размер архива обновления');
  }

  const history = Array.isArray(release.history)
    ? release.history.map(normalizeHistoryEntry).filter((item): item is ReleaseNoteEntry => item !== null)
    : [];

  return {
    version: release.version.replace(/^v/, ''),
    commit: typeof release.commit === 'string' ? release.commit : undefined,
    publishedAt: typeof release.publishedAt === 'string' ? release.publishedAt : undefined,
    platform: 'linux',
    arch: 'x64',
    url: release.url,
    sha256: release.sha256,
    size: release.size,
    summary: typeof release.summary === 'string' ? release.summary : undefined,
    notes: typeof release.notes === 'string' ? release.notes : undefined,
    history,
  };
}

export function validateTarPaths(listing: string): void {
  const entries = listing
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!entries.length) throw new Error('Архив обновления пуст');
  for (const entry of entries) {
    if (entry.startsWith('/') || entry.includes('\0')) {
      throw new Error(`Недопустимый путь в архиве: ${entry}`);
    }
    const parts = entry.split('/');
    if (parts.includes('..')) {
      throw new Error(`Обнаружен выход за пределы каталога в архиве: ${entry}`);
    }
  }
}

export function formatTelegramUpdateHtml(version: string, releases: ReleaseNoteEntry[]): string {
  const lines: string[] = [`✨ <b>AI-web обновлён до v${escapeHtml(version)}</b>`];
  const bullets: string[] = [];
  for (const rel of releases) {
    for (const rawLine of rel.notes.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const clean = line.replace(/^[-*•]\s+/, '').trim();
      if (clean) bullets.push(`• ${escapeHtml(clean)}`);
    }
  }
  if (bullets.length) {
    lines.push('');
    lines.push('<b>Что нового:</b>');
    let totalLen = lines.join('\n').length;
    for (const bullet of bullets.slice(0, 12)) {
      if (totalLen + bullet.length + 1 > 1400) {
        lines.push('• …');
        break;
      }
      lines.push(bullet);
      totalLen += bullet.length + 1;
    }
  }
  lines.push('');
  lines.push('Откройте веб-интерфейс, чтобы посмотреть подробности в разделе «Что нового».');
  return lines.join('\n');
}

export function readInstalledVersionMeta(appDir: string): InstalledVersionMeta {
  const versionFile = path.join(appDir, 'server', 'version.json');
  try {
    const raw = JSON.parse(fs.readFileSync(versionFile, 'utf8')) as Partial<InstalledVersionMeta>;
    if (typeof raw.version === 'string') {
      parseVersion(raw.version);
      return {
        version: raw.version.replace(/^v/, ''),
        commit: typeof raw.commit === 'string' ? raw.commit : undefined,
        publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : undefined,
        summary: typeof raw.summary === 'string' ? raw.summary : undefined,
        notes: typeof raw.notes === 'string' ? raw.notes : undefined,
        history: Array.isArray(raw.history)
          ? raw.history.map(normalizeHistoryEntry).filter((item): item is ReleaseNoteEntry => item !== null)
          : [],
      };
    }
  } catch {
    // fallback below
  }
  for (const candidate of [path.join(appDir, 'companion', 'package.json'), path.join(appDir, 'server', 'package.json')]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: string };
      if (typeof pkg.version === 'string') {
        parseVersion(pkg.version);
        return { version: pkg.version.replace(/^v/, '') };
      }
    } catch {
      // continue
    }
  }
  return { version: '0.0.0' };
}

function readPublicKey(appDir: string): string {
  for (const candidate of [
    path.join(appDir, 'server', 'update-public.pem'),
    path.join(appDir, 'companion', 'assets', 'update-public.pem'),
  ]) {
    try {
      const pem = fs.readFileSync(candidate, 'utf8').trim();
      if (pem) return pem;
    } catch {
      // try next
    }
  }
  return '';
}

function moveDirSync(from: string, to: string) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function fetchFollowingRedirects(
  url: string,
  feedUrl: string,
  timeoutMs: number,
  userAgent: string,
  fetchImpl: typeof fetch,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (hop > 0 && !isAllowedDownloadRedirect(current, feedUrl)) {
      throw new Error(`Перенаправление на неразрешённый адрес: ${new URL(current).origin}`);
    }
    const res = await fetchImpl(current, {
      redirect: 'manual',
      headers: { 'User-Agent': userAgent },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new Error(`Сервер обновлений вернул HTTP ${res.status} без Location`);
      current = new URL(location, current).href;
      continue;
    }
    if (!res.ok) {
      throw new Error(`Сервер обновлений вернул HTTP ${res.status}`);
    }
    return res;
  }
  throw new Error('Слишком много перенаправлений при загрузке обновления');
}

export interface ServerUpdaterDeps {
  appDir?: string;
  dataDir?: string;
  homeDir?: string;
  nodeBin?: string;
  npmBin?: string;
  getConfig: () => Config;
  saveAutoUpdate: (enabled: boolean) => void;
  getState: () => UpdatesState | undefined;
  setState: (next: UpdatesState, immediate?: boolean) => void;
  isBusy: () => boolean;
  onStatusChange: (status: UpdateStatus) => void;
  onNotifyTelegram: (html: string) => Promise<void>;
  onRequestRestart: () => void;
  fetchImpl?: typeof fetch;
  idleCheckIntervalMs?: number;
  idleRequiredChecks?: number;
  initialCheckDelayMs?: number;
}

export class ServerUpdater {
  private readonly deps: ServerUpdaterDeps;
  private readonly appDir: string;
  private readonly dataDir: string;
  private readonly homeDir: string;
  private readonly nodeBin: string;
  private readonly npmBin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly idleCheckIntervalMs: number;
  private readonly idleRequiredChecks: number;
  private readonly initialCheckDelayMs: number;
  private readonly installed: InstalledVersionMeta;
  private readonly publicKeyPem: string;

  private phase: UpdatePhase = 'idle';
  private available?: VpsRelease;
  private progress?: number;
  private error?: string;
  private checkedAt?: number;
  private busy = false;
  private stopped = false;
  private bootTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private stagedDir = '';
  private stagedVersion = '';

  constructor(deps: ServerUpdaterDeps) {
    this.deps = deps;
    this.appDir = deps.appDir ?? path.resolve(import.meta.dirname, '..', '..');
    this.dataDir = deps.dataDir ?? DATA_DIR;
    this.homeDir = deps.homeDir ?? os.homedir();
    this.nodeBin = deps.nodeBin ?? process.execPath;
    this.npmBin = deps.npmBin ?? path.join(path.dirname(this.nodeBin), 'npm');
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.idleCheckIntervalMs = deps.idleCheckIntervalMs ?? 1000;
    this.idleRequiredChecks = deps.idleRequiredChecks ?? 3;
    this.initialCheckDelayMs = deps.initialCheckDelayMs ?? 30_000;
    this.installed = readInstalledVersionMeta(this.appDir);
    this.publicKeyPem = readPublicKey(this.appDir);
  }

  get currentVersion(): string {
    return this.installed.version;
  }

  get managedInstall(): boolean {
    const cfg = this.deps.getConfig().updates;
    if (cfg.allowGitCheckoutUpdate) return true;
    return !fs.existsSync(path.join(this.appDir, '.git'));
  }

  private ensurePersistedState(): UpdatesState {
    const existing = this.deps.getState();
    const installedEntry: ReleaseNoteEntry | null =
      this.installed.version && this.installed.version !== '0.0.0'
        ? {
            version: this.installed.version,
            ...(this.installed.commit ? { commit: this.installed.commit } : {}),
            ...(this.installed.publishedAt ? { publishedAt: this.installed.publishedAt } : {}),
            summary: this.installed.summary || `AI-web ${this.installed.version}`,
            notes: this.installed.notes || `- Установлена версия AI-web ${this.installed.version}`,
          }
        : null;
    const incomingHistory = [
      ...(this.installed.history ?? []),
      ...(installedEntry ? [installedEntry] : []),
    ];
    const history = mergeHistory(incomingHistory, existing?.history ?? []);
    return {
      ...(existing ?? {}),
      history,
    };
  }

  status(): UpdateStatus {
    const persisted = this.ensurePersistedState();
    const cfg = this.deps.getConfig().updates;
    const pending =
      persisted.pendingWhatsNew && !persisted.pendingWhatsNew.seen
        ? persisted.pendingWhatsNew
        : null;
    return {
      currentVersion: this.installed.version,
      commit: this.installed.commit,
      publishedAt: this.installed.publishedAt,
      autoUpdate: cfg.autoUpdate,
      managedInstall: this.managedInstall,
      phase: this.phase,
      availableVersion: this.available?.version,
      availableSummary: this.available?.summary,
      availableNotes: this.available?.notes,
      progress: this.progress,
      error: this.error,
      checkedAt: this.checkedAt,
      installedAt: persisted.installedAt,
      pendingWhatsNew: pending,
      history: persisted.history,
    };
  }

  private emit() {
    this.deps.onStatusChange(this.status());
  }

  private setPhase(phase: UpdatePhase, patch: { progress?: number; error?: string; checkedAt?: number } = {}) {
    this.phase = phase;
    if ('progress' in patch) this.progress = patch.progress;
    if ('error' in patch) this.error = patch.error;
    if ('checkedAt' in patch) this.checkedAt = patch.checkedAt;
    this.emit();
  }

  start() {
    this.onBoot();
    this.schedulePolling();
  }

  stop() {
    this.stopped = true;
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private onBoot() {
    const persisted = this.ensurePersistedState();
    let changed = false;

    // Clean up any leftover staging dirs from previous runs
    const updatesDir = path.join(this.dataDir, 'updates');
    try {
      for (const entry of fs.readdirSync(updatesDir)) {
        if (entry.startsWith('staging-')) {
          fs.rmSync(path.join(updatesDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // ignore if dir doesn't exist yet
    }

    if (
      persisted.installedVersion &&
      persisted.installedVersion === this.installed.version &&
      !persisted.verified
    ) {
      persisted.verified = true;
      changed = true;
    }

    if (
      persisted.pendingWhatsNew &&
      !persisted.pendingWhatsNew.seen &&
      persisted.pendingWhatsNew.toVersion === this.installed.version &&
      persisted.telegramNotifiedVersion !== this.installed.version
    ) {
      persisted.telegramNotifiedVersion = this.installed.version;
      changed = true;
      const html = formatTelegramUpdateHtml(this.installed.version, persisted.pendingWhatsNew.releases);
      void this.deps.onNotifyTelegram(html).catch(() => {});
    }

    if (changed || !this.deps.getState()) {
      this.deps.setState(persisted, changed);
    }
  }

  private schedulePolling() {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    const intervalMinutes = Math.max(5, this.deps.getConfig().updates.checkIntervalMinutes || 15);
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      if (!this.stopped) void this.check({ autoApply: this.deps.getConfig().updates.autoUpdate });
    }, this.initialCheckDelayMs);
    this.bootTimer.unref();

    this.pollTimer = setInterval(() => {
      if (!this.stopped) void this.check({ autoApply: this.deps.getConfig().updates.autoUpdate });
    }, intervalMinutes * 60_000);
    this.pollTimer.unref();
  }

  setAutoUpdate(enabled: boolean): UpdateStatus {
    this.deps.saveAutoUpdate(enabled);
    this.emit();
    if (enabled && this.available && this.managedInstall && this.phase === 'available') {
      void this.install();
    }
    return this.status();
  }

  markWhatsNewSeen(): UpdateStatus {
    const persisted = this.ensurePersistedState();
    if (persisted.pendingWhatsNew && !persisted.pendingWhatsNew.seen) {
      persisted.pendingWhatsNew = { ...persisted.pendingWhatsNew, seen: true };
      this.deps.setState(persisted, true);
      this.emit();
    }
    return this.status();
  }

  async check(options: { autoApply?: boolean } = {}): Promise<UpdateStatus> {
    if (this.busy || this.phase === 'waiting_idle' || this.phase === 'restarting') {
      return this.status();
    }
    this.busy = true;
    this.error = undefined;
    this.setPhase('checking');

    try {
      const feedUrl = this.deps.getConfig().updates.feedUrl || DEFAULT_UPDATE_FEED_URL;
      const res = await fetchFollowingRedirects(
        feedUrl,
        feedUrl,
        20_000,
        `AI-web-server/${this.installed.version}`,
        this.fetchImpl,
      );
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_MANIFEST_BYTES) {
        throw new Error('Манифест обновления превышает допустимый размер');
      }
      const parsed = JSON.parse(buf.toString('utf8')) as unknown;
      const release = verifyVpsManifest(parsed, this.publicKeyPem, feedUrl);

      this.checkedAt = Date.now();
      const persisted = this.ensurePersistedState();
      if (release.history?.length) {
        persisted.history = mergeHistory(release.history, persisted.history);
        this.deps.setState(persisted, false);
      }

      if (isNewerVersion(release.version, this.installed.version)) {
        this.available = release;
        this.setPhase('available', { checkedAt: this.checkedAt, progress: undefined, error: undefined });
        const shouldAuto = options.autoApply ?? this.deps.getConfig().updates.autoUpdate;
        this.busy = false;
        if (shouldAuto && this.managedInstall) {
          return await this.install();
        }
        return this.status();
      } else {
        this.available = undefined;
        this.setPhase('current', { checkedAt: this.checkedAt, progress: undefined, error: undefined });
        return this.status();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setPhase('error', { error: message, checkedAt: Date.now() });
      return this.status();
    } finally {
      this.busy = false;
    }
  }

  async install(options: { immediate?: boolean } = {}): Promise<UpdateStatus> {
    if (this.phase === 'waiting_idle' && options.immediate && this.available && this.stagedDir) {
      if (this.idleTimer) {
        clearInterval(this.idleTimer);
        this.idleTimer = null;
      }
      await this.commitStagedSwap(this.available, this.stagedDir);
      return this.status();
    }
    if (this.busy || this.phase === 'waiting_idle' || this.phase === 'restarting') {
      return this.status();
    }
    if (!this.managedInstall) {
      this.setPhase('error', {
        error: 'Сервер запущен из Git-репозитория. Обновите через git pull или установите релизную сборку.',
      });
      return this.status();
    }
    const release = this.available;
    if (!release || !isNewerVersion(release.version, this.installed.version)) {
      return this.status();
    }

    this.busy = true;
    this.error = undefined;
    let stagingDir = '';

    try {
      const feedUrl = this.deps.getConfig().updates.feedUrl || DEFAULT_UPDATE_FEED_URL;
      const updatesDir = path.join(this.dataDir, 'updates');
      fs.mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
      stagingDir = fs.mkdtempSync(path.join(updatesDir, `staging-${release.version}-`));

      this.setPhase('downloading', { progress: 0 });
      const archivePath = path.join(stagingDir, 'vps-release.tar.gz');
      const res = await fetchFollowingRedirects(
        release.url,
        feedUrl,
        180_000,
        `AI-web-server/${this.installed.version}`,
        this.fetchImpl,
      );

      const hash = createHash('sha256');
      let received = 0;
      let lastPercent = 0;
      const out = fs.createWriteStream(archivePath, { mode: 0o600 });
      try {
        if (!res.body) throw new Error('Пустой ответ при скачивании обновления');
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          const buf = Buffer.from(chunk);
          received += buf.length;
          if (received > release.size) {
            throw new Error('Размер скачанного архива превышает заявленный в манифесте');
          }
          hash.update(buf);
          await new Promise<void>((resolve, reject) => {
            out.write(buf, (err) => (err ? reject(err) : resolve()));
          });
          const pct = Math.min(100, Math.floor((received / release.size) * 100));
          if (pct !== lastPercent) {
            lastPercent = pct;
            this.setPhase('downloading', { progress: pct });
          }
        }
      } finally {
        await new Promise<void>((resolve) => out.end(resolve));
      }

      if (received !== release.size || hash.digest('hex') !== release.sha256) {
        throw new Error('Контрольная сумма скачанного обновления не совпадает');
      }

      this.setPhase('installing', { progress: 100 });
      const { stdout: tarList } = await execFileAsync('tar', ['-tzf', archivePath], { maxBuffer: 10 * 1024 * 1024 });
      validateTarPaths(tarList);

      const extractedDir = path.join(stagingDir, 'extracted');
      fs.mkdirSync(extractedDir, { recursive: true });
      await execFileAsync('tar', ['-xzf', archivePath, '-C', extractedDir], { maxBuffer: 10 * 1024 * 1024 });

      const stagedServer = path.join(extractedDir, 'server');
      const stagedWebDist = path.join(extractedDir, 'web', 'dist');
      const stagedDeploy = path.join(extractedDir, 'deploy');
      if (
        !fs.existsSync(path.join(stagedServer, 'src', 'index.ts')) ||
        !fs.existsSync(path.join(stagedWebDist, 'index.html'))
      ) {
        throw new Error('В пакете обновления отсутствуют необходимые файлы сервера или интерфейса');
      }

      // Preserve existing web/dist/downloads if present
      const currentDownloads = path.join(this.appDir, 'web', 'dist', 'downloads');
      if (fs.existsSync(currentDownloads)) {
        fs.cpSync(currentDownloads, path.join(stagedWebDist, 'downloads'), { recursive: true });
      }

      // Reuse node_modules when package-lock.json is unchanged; otherwise run npm ci --omit=dev
      const oldLock = path.join(this.appDir, 'server', 'package-lock.json');
      const newLock = path.join(stagedServer, 'package-lock.json');
      const currentNodeModules = path.join(this.appDir, 'server', 'node_modules');
      let reuseModules = false;
      if (fs.existsSync(oldLock) && fs.existsSync(newLock) && fs.existsSync(currentNodeModules)) {
        reuseModules = (await fileSha256(oldLock)) === (await fileSha256(newLock));
      }
      if (reuseModules) {
        fs.cpSync(currentNodeModules, path.join(stagedServer, 'node_modules'), { recursive: true });
      } else {
        await execFileAsync(
          this.npmBin,
          ['--prefix', stagedServer, 'ci', '--omit=dev', '--no-audit', '--no-fund'],
          {
            env: {
              ...process.env,
              PATH: `${path.dirname(this.nodeBin)}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            },
            maxBuffer: 20 * 1024 * 1024,
          },
        );
      }

      // Pre-flight syntax verification on staged server entry point
      await execFileAsync(this.nodeBin, ['--check', path.join(stagedServer, 'src', 'index.ts')], {
        maxBuffer: 4 * 1024 * 1024,
      });

      this.stagedDir = stagingDir;
      this.stagedVersion = release.version;
      this.busy = false;

      if (options.immediate || !this.deps.isBusy()) {
        await this.commitStagedSwap(release, stagingDir);
      } else {
        this.waitForIdleThenCommit(release, stagingDir);
      }
      return this.status();
    } catch (err) {
      if (stagingDir) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.setPhase('error', { error: message, progress: undefined });
      return this.status();
    } finally {
      this.busy = false;
    }
  }

  private waitForIdleThenCommit(release: VpsRelease, stagingDir: string) {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.setPhase('waiting_idle', { progress: 100 });
    let idleStreak = 0;
    this.idleTimer = setInterval(() => {
      if (this.stopped) {
        if (this.idleTimer) clearInterval(this.idleTimer);
        this.idleTimer = null;
        return;
      }
      idleStreak = this.deps.isBusy() ? 0 : idleStreak + 1;
      if (idleStreak >= this.idleRequiredChecks) {
        if (this.idleTimer) clearInterval(this.idleTimer);
        this.idleTimer = null;
        void this.commitStagedSwap(release, stagingDir);
      }
    }, this.idleCheckIntervalMs);
  }

  private async commitStagedSwap(release: VpsRelease, stagingDir: string): Promise<void> {
    if (this.phase === 'restarting') return;
    const extractedDir = path.join(stagingDir, 'extracted');
    const stagedServer = path.join(extractedDir, 'server');
    const stagedWebDist = path.join(extractedDir, 'web', 'dist');
    const stagedDeploy = path.join(extractedDir, 'deploy');

    const backupRoot = path.join(this.dataDir, 'updates', 'backups');
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    const backupDir = path.join(backupRoot, `backup-${this.installed.version}-${Date.now()}`);
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

    const liveServer = path.join(this.appDir, 'server');
    const liveWebDir = path.join(this.appDir, 'web');
    const liveWebDist = path.join(liveWebDir, 'dist');
    const liveDeploy = path.join(this.appDir, 'deploy');

    const moved: Array<{ from: string; to: string }> = [];
    const moveTracked = (from: string, to: string) => {
      moveDirSync(from, to);
      moved.push({ from, to });
    };

    try {
      fs.mkdirSync(liveWebDir, { recursive: true });
      if (fs.existsSync(liveServer)) moveTracked(liveServer, path.join(backupDir, 'server'));
      if (fs.existsSync(liveWebDist)) moveTracked(liveWebDist, path.join(backupDir, 'web-dist'));
      if (fs.existsSync(liveDeploy)) moveTracked(liveDeploy, path.join(backupDir, 'deploy'));

      moveTracked(stagedServer, liveServer);
      moveTracked(stagedWebDist, liveWebDist);
      if (fs.existsSync(stagedDeploy)) moveTracked(stagedDeploy, liveDeploy);

      // Update CLI shim if it exists
      const newCli = path.join(liveDeploy, 'claude-web');
      const userCli = path.join(this.homeDir, '.local', 'bin', 'claude-web');
      if (fs.existsSync(newCli) && fs.existsSync(path.dirname(userCli))) {
        try {
          fs.copyFileSync(newCli, userCli);
          fs.chmodSync(userCli, 0o755);
        } catch {
          // non-fatal if ~/.local/bin is managed externally
        }
      }

      // Keep only the latest backup directory to avoid growing disk usage
      try {
        for (const entry of fs.readdirSync(backupRoot)) {
          const full = path.join(backupRoot, entry);
          if (full !== backupDir) fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // non-fatal
      }

      const fallbackEntry: ReleaseNoteEntry = {
        version: release.version,
        ...(release.commit ? { commit: release.commit } : {}),
        ...(release.publishedAt ? { publishedAt: release.publishedAt } : {}),
        summary: release.summary || `Обновление AI-web ${release.version}`,
        notes: release.notes || `- Обновление AI-web ${release.version}`,
      };
      const persisted = this.ensurePersistedState();
      const mergedHistory = mergeHistory(
        [fallbackEntry, ...(release.history ?? [])],
        persisted.history,
      );
      const releasesForUser = collectReleasesBetween(
        mergedHistory,
        this.installed.version === '0.0.0' ? undefined : this.installed.version,
        release.version,
        fallbackEntry,
      );

      const now = Date.now();
      const nextState: UpdatesState = {
        ...persisted,
        previousVersion: this.installed.version,
        installedVersion: release.version,
        installedAt: now,
        backupDir,
        verified: false,
        pendingWhatsNew: {
          fromVersion: this.installed.version === '0.0.0' ? undefined : this.installed.version,
          toVersion: release.version,
          installedAt: now,
          seen: false,
          releases: releasesForUser,
        },
        history: mergedHistory,
      };
      this.deps.setState(nextState, true);

      // Clean staging wrapper dir (contents already moved)
      fs.rmSync(stagingDir, { recursive: true, force: true });
      this.stagedDir = '';
      this.stagedVersion = '';

      this.setPhase('restarting', { progress: 100 });
      this.deps.onRequestRestart();
    } catch (err) {
      // Roll back in reverse order so the running installation remains intact
      for (const step of [...moved].reverse()) {
        try {
          if (fs.existsSync(step.to)) moveDirSync(step.to, step.from);
        } catch (rbErr) {
          console.error('update rollback step failed:', rbErr);
        }
      }
      fs.rmSync(stagingDir, { recursive: true, force: true });
      this.stagedDir = '';
      this.stagedVersion = '';
      const message = err instanceof Error ? err.message : String(err);
      this.setPhase('error', { error: `Ошибка установки обновления (выполнен откат): ${message}`, progress: undefined });
    }
  }
}
