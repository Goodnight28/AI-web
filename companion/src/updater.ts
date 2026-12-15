import { runtime } from './runtime.ts';
import https from 'node:https';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_GITHUB_UPDATE_FEED,
  GITHUB_RELEASES_API,
  INSTALL_SCRIPT,
  isAllowedUpdateRedirect,
  newer,
  verifyRelease,
  type UpdateRelease,
  type UpdateState,
  type WhatsNewNotice,
} from './update-core.ts';

const exec = promisify(execFile);
const MAX_REDIRECTS = 5;

async function transfer(
  url: string,
  maximum: number,
  site: string,
  write: (chunk: Buffer) => Promise<void>,
  redirectsLeft = MAX_REDIRECTS,
): Promise<void> {
  let redirectTarget = '';
  await new Promise<void>((resolve, reject) => {
    const request = https.get(url, { headers: { 'User-Agent': 'AI-web/' + runtime.version } }, async (response) => {
      try {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (redirectsLeft <= 0) throw new Error('Слишком много перенаправлений сервера обновлений');
          const next = new URL(response.headers.location, url).href;
          if (!isAllowedUpdateRedirect(next, site)) {
            throw new Error('Сервер обновлений перенаправил на неразрешённый адрес');
          }
          redirectTarget = next;
          resolve();
          return;
        }
        if (status !== 200) throw new Error('Сервер обновлений вернул HTTP ' + status);
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > maximum) throw new Error('Пакет превышает ожидаемый размер');
          await write(chunk);
        }
        resolve();
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.setTimeout(30000, () => request.destroy(new Error('Сервер обновлений не отвечает')));
    request.on('error', reject);
  });
  if (redirectTarget) {
    await transfer(redirectTarget, maximum, site, write, redirectsLeft - 1);
  }
}

async function fetchJson(url: string, maximum: number, site: string): Promise<unknown> {
  const chunks: Buffer[] = [];
  await transfer(url, maximum, site, async (chunk) => {
    chunks.push(chunk);
  });
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function resolveGitHubMacFeed(site: string): Promise<unknown> {
  const primary = process.env.AI_WEB_UPDATE_URL || DEFAULT_GITHUB_UPDATE_FEED;
  try {
    return await fetchJson(primary, 256 * 1024, site);
  } catch (err) {
    // If latest release is a VPS-only release whose macOS asset is still building, look at recent releases.
    if (primary !== DEFAULT_GITHUB_UPDATE_FEED || !(err instanceof Error) || !err.message.includes('HTTP 404')) {
      throw err;
    }
    const releases = (await fetchJson(GITHUB_RELEASES_API, 512 * 1024, site)) as Array<{
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    }>;
    if (Array.isArray(releases)) {
      for (const rel of releases) {
        const asset = rel.assets?.find((a) => a.name === 'ai-web-mac-arm64-update.json' && typeof a.browser_download_url === 'string');
        if (asset?.browser_download_url) {
          return await fetchJson(asset.browser_download_url, 256 * 1024, site);
        }
      }
    }
    throw err;
  }
}

export class AppUpdater {
  state: UpdateState = { state: 'idle' };
  private readonly getSite: () => string;
  private readonly directory: string;
  private readonly changed: () => void;
  private readonly active: () => boolean;
  private readonly quit: () => void;
  private release?: UpdateRelease;
  private prepared?: { app: string; directory: string };
  private busy = false;
  private publicKey = '';

  constructor(
    getSite: () => string,
    directory: string,
    changed: () => void,
    active: () => boolean,
    quit: () => void,
  ) {
    this.getSite = getSite;
    this.directory = directory;
    this.changed = changed;
    this.active = active;
    this.quit = quit;
    void this.loadWhatsNew();
  }

  private whatsNewFile() {
    return path.join(this.directory, 'updates', 'whats-new.json');
  }

  private async loadWhatsNew() {
    try {
      const raw = JSON.parse(await fs.readFile(this.whatsNewFile(), 'utf8')) as WhatsNewNotice;
      if (raw && raw.version === runtime.version && !raw.seen && typeof raw.notes === 'string') {
        this.state = { ...this.state, whatsNew: raw };
        this.changed();
      }
    } catch {
      // no pending notice
    }
  }

  async dismissWhatsNew() {
    if (!this.state.whatsNew) return;
    const next: WhatsNewNotice = { ...this.state.whatsNew, seen: true };
    try {
      await fs.mkdir(path.dirname(this.whatsNewFile()), { recursive: true, mode: 0o700 });
      await fs.writeFile(this.whatsNewFile(), JSON.stringify(next, null, 2), { mode: 0o600 });
    } catch {
      // ignore disk errors
    }
    this.set({ ...this.state, whatsNew: null });
  }

  private set(value: UpdateState) {
    this.state = { ...value, whatsNew: 'whatsNew' in value ? value.whatsNew : this.state.whatsNew };
    this.changed();
  }

  async check(options: { autoDownload?: boolean } = {}) {
    if (this.busy || this.state.state === 'ready') return;
    const site = this.getSite();
    this.busy = true;
    this.set({ ...this.state, state: 'checking', error: undefined });
    try {
      this.publicKey = await fs.readFile(path.join(import.meta.dirname, 'assets/update-public.pem'), 'utf8');
      let release: UpdateRelease;
      try {
        const raw = await resolveGitHubMacFeed(site);
        release = verifyRelease(raw, this.publicKey, site, { githubFeed: true });
      } catch (githubError) {
        if (!site) throw githubError;
        const raw = await fetchJson(site + '/downloads/ai-web-mac-arm64-update.json', 256 * 1024, site);
        release = verifyRelease(raw, this.publicKey, site);
      }
      this.release = release;
      const hasNewer = newer(release.version, runtime.version);
      this.set({
        state: hasNewer ? 'available' : 'current',
        version: release.version,
        summary: release.summary,
        notes: release.notes,
        history: release.history,
        checkedAt: Date.now(),
      });
      this.busy = false;
      if (hasNewer && options.autoDownload && runtime.packaged) {
        await this.download();
      }
    } catch (error) {
      this.set({ ...this.state, state: 'error', error: (error as Error).message, checkedAt: Date.now() });
    } finally {
      this.busy = false;
    }
  }

  async download() {
    if (this.busy || !this.release || !['available', 'error'].includes(this.state.state)) return;
    if (!runtime.packaged) throw new Error('Обновления устанавливаются в собранное приложение');
    const release = this.release;
    const site = this.getSite();
    this.busy = true;
    let directory = '';
    this.set({
      state: 'downloading',
      version: release.version,
      summary: release.summary,
      notes: release.notes,
      history: release.history,
      progress: 0,
    });
    try {
      if (!newer(release.version, runtime.version)) throw new Error('Эта версия уже установлена');
      const updates = path.join(this.directory, 'updates');
      await fs.mkdir(updates, { recursive: true, mode: 0o700 });
      directory = await fs.mkdtemp(path.join(updates, 'staging-'));
      const archive = path.join(directory, 'update.zip');
      const hash = createHash('sha256');
      let size = 0;
      let percent = -1;
      const file = await fs.open(archive, 'wx', 0o600);
      try {
        await transfer(release.url, release.size, site, async (chunk) => {
          size += chunk.length;
          hash.update(chunk);
          await file.writeFile(chunk);
          const next = Math.floor((size / release.size) * 100);
          if (next !== percent) {
            percent = next;
            this.set({
              state: 'downloading',
              version: release.version,
              summary: release.summary,
              notes: release.notes,
              history: release.history,
              progress: next,
            });
          }
        });
      } finally {
        await file.close();
      }
      if (size !== release.size || hash.digest('hex') !== release.sha256) {
        throw new Error('Контрольная сумма обновления не совпадает');
      }
      const extracted = path.join(directory, 'package');
      await fs.mkdir(extracted);
      await exec('/usr/bin/ditto', ['-x', '-k', archive, extracted]);
      const staged = path.join(extracted, 'AI-web.app');
      if (!(await fs.lstat(staged)).isDirectory() || (await fs.lstat(staged)).isSymbolicLink()) {
        throw new Error('Некорректный пакет приложения');
      }
      const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(staged, 'Contents/Info.plist')]);
      const info = JSON.parse(stdout);
      if (
        info.CFBundleIdentifier !== release.bundleId ||
        info.CFBundleShortVersionString !== release.version ||
        info.CFBundleExecutable !== 'AI-web'
      ) {
        throw new Error('Версия или идентификатор пакета не совпадает');
      }
      await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged]);
      this.prepared = { app: staged, directory };
      this.set({
        state: 'ready',
        version: release.version,
        summary: release.summary,
        notes: release.notes,
        history: release.history,
        progress: 100,
      });
    } catch (error) {
      if (directory) await fs.rm(directory, { recursive: true, force: true });
      this.set({
        state: 'error',
        version: release.version,
        summary: release.summary,
        notes: release.notes,
        history: release.history,
        error: (error as Error).message,
      });
    } finally {
      this.busy = false;
    }
  }

  async install() {
    if (this.busy || !this.prepared || this.state.state !== 'ready') return;
    if (this.active()) {
      throw new Error('На Mac выполняются команды или инструменты. Дождитесь их завершения и повторите обновление.');
    }
    const target = path.resolve(runtime.exe, '../../..');
    if (target.startsWith('/Volumes/')) {
      throw new Error('Сначала перенесите AI-web из образа в Программы и запустите оттуда');
    }
    await fs.access(path.dirname(target), constants.W_OK);
    const backup = path.join(path.dirname(target), '.' + path.basename(target) + '.previous');
    try {
      const { stdout } = await exec('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(backup, 'Contents/Info.plist')]);
      if (stdout.trim() !== 'com.aiweb.connect') throw new Error('Неизвестное приложение в папке резервной копии');
    } catch (error: any) {
      if (await fs.stat(backup).then(() => true, () => false)) throw error;
    }
    const token = randomUUID();
    const receipt = path.join(this.directory, 'updates', 'installed-' + token);
    const script = path.join(this.prepared.directory, 'install.sh');
    await fs.writeFile(script, INSTALL_SCRIPT, { mode: 0o700 });
    await fs.copyFile(path.join(this.directory, 'settings.json'), path.join(this.directory, 'updates', 'settings-before-update.json'));
    await fs.chmod(path.join(this.directory, 'updates', 'settings-before-update.json'), 0o600);
    if (this.release?.notes) {
      const notice: WhatsNewNotice = {
        version: this.release.version,
        summary: this.release.summary,
        notes: this.release.notes,
        seen: false,
      };
      await fs.writeFile(this.whatsNewFile(), JSON.stringify(notice, null, 2), { mode: 0o600 });
    }
    // Recheck after disk work, immediately before disconnecting the transport.
    if (this.active()) throw new Error('Началась локальная операция. Повторите обновление после её завершения.');
    const child = spawn(
      '/bin/sh',
      [script, String(runtime.pid), target, this.prepared.app, backup, backup + '.older-' + token, receipt, token, this.directory, 'AI-web'],
      {
        detached: true,
        stdio: 'ignore',
        env: { HOME: runtime.home, PATH: '/usr/bin:/bin', SHELL: process.env.SHELL ?? '/bin/zsh', TMPDIR: runtime.temp },
      },
    );
    child.unref();
    this.set({ state: 'installing', version: this.release?.version });
    this.quit();
  }
}
