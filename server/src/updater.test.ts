import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_CONFIG, type Config } from './config.ts';
import type { UpdatesState } from './state.ts';
import {
  ServerUpdater,
  collectReleasesBetween,
  formatTelegramUpdateHtml,
  isAllowedDownloadRedirect,
  isNewerVersion,
  validateTarPaths,
  verifyVpsManifest,
  type VpsRelease,
} from './updater.ts';
import {
  buildReleaseNotes,
  computeNextVersion,
  extractManualNotes,
  mergeReleaseHistory,
  parseGitCommits,
} from '../../scripts/release-utils.mjs';

const keys = generateKeyPairSync('ed25519');
const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function signRelease(release: VpsRelease) {
  return {
    release,
    signature: sign(null, Buffer.from(JSON.stringify(release)), keys.privateKey).toString('base64'),
  };
}

test('version comparison and next release version computation are strictly monotonic', () => {
  assert.equal(isNewerVersion('2.2.2', '2.2.1'), true);
  assert.equal(isNewerVersion('2.10.0', '2.9.9'), true);
  assert.equal(isNewerVersion('2.2.1', '2.2.1'), false);
  assert.equal(isNewerVersion('2.2.0', '2.2.1'), false);

  assert.equal(computeNextVersion('2.2.1', ''), '2.2.1');
  assert.equal(computeNextVersion('2.2.1', 'v2.2.1'), '2.2.2');
  assert.equal(computeNextVersion('2.2.1', 'v2.2.5'), '2.2.6');
  assert.equal(computeNextVersion('2.3.0', 'v2.2.5'), '2.3.0');
});

test('release notes parser merges manual notes, PR merge titles, and direct commits cleanly', () => {
  const manual = extractManualNotes(
    `# Release Notes\n\n## v2.2.2\nДобавлены автообновления VPS и Mac.\n\n## v2.2.1\nСтарый релиз.`,
    '2.2.2',
  );
  assert.equal(manual, 'Добавлены автообновления VPS и Mac.');

  const rawLog = [
    `aaaaaaa\x1fMerge pull request #25 from Goodnight28/feat/auto-updates\x1fАвтообновления AI-web\x1e`,
    `bbbbbbb\x1fMerge branch 'main' into feat/foo\x1f\x1e`,
    `ccccccc\x1fFix voice input crash on iOS\x1f\x1e`,
    `ddddddd\x1fFix voice input crash on iOS\x1f\x1e`,
  ].join('');
  const commits = parseGitCommits(rawLog);
  assert.deepEqual(commits.map((c) => c.title), [
    'Автообновления AI-web (#25)',
    'Fix voice input crash on iOS',
  ]);

  const { summary, notes } = buildReleaseNotes({ version: '2.2.2', manualNotes: manual, commits });
  assert.equal(summary, 'Добавлены автообновления VPS и Mac.');
  assert.match(notes, /Автообновления AI-web \(#25\)/);
  assert.match(notes, /Fix voice input crash on iOS/);

  const history = mergeReleaseHistory(
    [{ version: '2.2.1', summary: 'old', notes: '- old' }],
    { version: '2.2.2', summary, notes },
  );
  assert.deepEqual(history.map((h) => h.version), ['2.2.2', '2.2.1']);
});

test('manifest verification enforces signatures, pinned GitHub URLs, and platform bounds', () => {
  const officialFeed = 'https://github.com/Goodnight28/AI-web/releases/latest/download/vps-update.json';
  const officialRelease: VpsRelease = {
    version: '2.2.2',
    platform: 'linux',
    arch: 'x64',
    url: 'https://github.com/Goodnight28/AI-web/releases/download/v2.2.2/vps-release.tar.gz',
    sha256: 'a'.repeat(64),
    size: 4096,
    summary: 'Auto updates',
    notes: '- Auto updates',
  };

  // Signed official manifest passes
  assert.equal(verifyVpsManifest(signRelease(officialRelease), publicKeyPem, officialFeed).version, '2.2.2');
  // Unsigned official manifest from pinned GitHub repo also passes
  assert.equal(verifyVpsManifest({ release: officialRelease }, publicKeyPem, officialFeed).version, '2.2.2');
  // Tampered signature is ALWAYS rejected even on GitHub feed
  const tampered = signRelease(officialRelease);
  tampered.release = { ...officialRelease, version: '2.2.3' };
  assert.throws(() => verifyVpsManifest(tampered, publicKeyPem, officialFeed), /Подпись/);

  // Wrong archive host on official GitHub feed is rejected
  assert.throws(
    () => verifyVpsManifest({ release: { ...officialRelease, url: 'https://evil.example/vps-release.tar.gz' } }, publicKeyPem, officialFeed),
    /официальному релизу/,
  );

  // Unsigned third-party HTTPS feed is rejected
  const customFeed = 'https://updates.example.com/vps-update.json';
  const customRelease: VpsRelease = { ...officialRelease, url: 'https://updates.example.com/vps-release.tar.gz' };
  assert.throws(() => verifyVpsManifest({ release: customRelease }, publicKeyPem, customFeed), /подпись/);
  // Signed third-party HTTPS feed passes
  assert.equal(verifyVpsManifest(signRelease(customRelease), publicKeyPem, customFeed).version, '2.2.2');

  // Redirect allowlist blocks untrusted origins and non-HTTPS
  assert.equal(isAllowedDownloadRedirect('https://objects.githubusercontent.com/file', officialFeed), true);
  assert.equal(isAllowedDownloadRedirect('http://objects.githubusercontent.com/file', officialFeed), false);
  assert.equal(isAllowedDownloadRedirect('https://evil.example/file', officialFeed), false);
});

test('tar path validator rejects path traversal and absolute paths', () => {
  validateTarPaths('server/src/index.ts\nweb/dist/index.html\ndeploy/claude-web\n');
  assert.throws(() => validateTarPaths('../etc/passwd\n'), /выход за пределы/);
  assert.throws(() => validateTarPaths('/etc/passwd\n'), /Недопустимый путь/);
});

test('collectReleasesBetween and Telegram HTML formatter include all skipped versions safely', () => {
  const history = [
    { version: '2.2.4', summary: 'Four', notes: '- Feature <4> & more' },
    { version: '2.2.3', summary: 'Three', notes: '- Feature 3' },
    { version: '2.2.2', summary: 'Two', notes: '- Feature 2' },
    { version: '2.2.1', summary: 'One', notes: '- Feature 1' },
  ];
  const between = collectReleasesBetween(history, '2.2.1', '2.2.4', history[0]);
  assert.deepEqual(between.map((r) => r.version), ['2.2.4', '2.2.3', '2.2.2']);
  const html = formatTelegramUpdateHtml('2.2.4', between);
  assert.match(html, /AI-web обновлён до v2\.2\.4/);
  assert.match(html, /Feature &lt;4&gt; &amp; more/);
  assert.match(html, /Feature 2/);
  assert.doesNotMatch(html, /Feature 1/);
});

test('ServerUpdater stages, waits for idle, swaps atomically, notifies Telegram on next boot, and guards git checkouts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-web-updater-test-'));
  const appDir = path.join(tmp, 'app');
  const dataDir = path.join(tmp, 'data');
  const homeDir = path.join(tmp, 'home');
  const pkgStage = path.join(tmp, 'pkg-stage');
  const archiveFile = path.join(tmp, 'vps-release.tar.gz');

  try {
    // Prepare current v2.2.1 installation (no .git -> managed install)
    fs.mkdirSync(path.join(appDir, 'server', 'src'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'server', 'node_modules', 'dummy'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'web', 'dist', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'server', 'src', 'index.ts'), 'export const v = "2.2.1";\n');
    fs.writeFileSync(path.join(appDir, 'server', 'package.json'), '{"name":"s","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(appDir, 'server', 'package-lock.json'), '{"lockfileVersion":3,"same":true}\n');
    fs.writeFileSync(path.join(appDir, 'server', 'node_modules', 'dummy', 'index.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(appDir, 'server', 'version.json'), JSON.stringify({ version: '2.2.1', summary: 'Old', notes: '- Old' }));
    fs.writeFileSync(path.join(appDir, 'server', 'update-public.pem'), publicKeyPem);
    fs.writeFileSync(path.join(appDir, 'web', 'dist', 'index.html'), '<html>old</html>');
    fs.writeFileSync(path.join(appDir, 'web', 'dist', 'downloads', 'keep.txt'), 'keep-me');
    fs.writeFileSync(path.join(appDir, 'deploy', 'claude-web'), '#!/bin/sh\necho old\n', { mode: 0o755 });

    // Build staged v2.2.2 tarball with same package-lock.json (so node_modules is reused offline)
    fs.mkdirSync(path.join(pkgStage, 'server', 'src'), { recursive: true });
    fs.mkdirSync(path.join(pkgStage, 'web', 'dist'), { recursive: true });
    fs.mkdirSync(path.join(pkgStage, 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(pkgStage, 'server', 'src', 'index.ts'), 'export const v = "2.2.2";\n');
    fs.writeFileSync(path.join(pkgStage, 'server', 'package.json'), '{"name":"s","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(pkgStage, 'server', 'package-lock.json'), '{"lockfileVersion":3,"same":true}\n');
    fs.writeFileSync(path.join(pkgStage, 'server', 'update-public.pem'), publicKeyPem);
    fs.writeFileSync(
      path.join(pkgStage, 'server', 'version.json'),
      JSON.stringify({ version: '2.2.2', commit: 'abc1234', summary: 'Автообновления', notes: '- Автообновления и Что нового' }),
    );
    fs.writeFileSync(path.join(pkgStage, 'web', 'dist', 'index.html'), '<html>new-2.2.2</html>');
    fs.writeFileSync(path.join(pkgStage, 'deploy', 'claude-web'), '#!/bin/sh\necho new\n', { mode: 0o755 });
    execFileSync('tar', ['-czf', archiveFile, '-C', pkgStage, 'deploy', 'server', 'web']);

    const archiveBuf = fs.readFileSync(archiveFile);
    const archiveSha = createHash('sha256').update(archiveBuf).digest('hex');

    let serverPort = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/vps-update.json') {
        const release: VpsRelease = {
          version: '2.2.2',
          commit: 'abc1234',
          publishedAt: '2026-12-15T13:00:00Z',
          platform: 'linux',
          arch: 'x64',
          url: `http://127.0.0.1:${serverPort}/vps-release.tar.gz`,
          sha256: archiveSha,
          size: archiveBuf.length,
          summary: 'Автообновления',
          notes: '- Автообновления и Что нового',
          history: [
            { version: '2.2.2', commit: 'abc1234', publishedAt: '2026-12-15T13:00:00Z', summary: 'Автообновления', notes: '- Автообновления и Что нового' },
          ],
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(signRelease(release)));
        return;
      }
      if (req.url === '/vps-release.tar.gz') {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(archiveBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    serverPort = (srv.address() as { port: number }).port;

    try {
      let persisted: UpdatesState | undefined;
      let busyNow = true;
      let restartRequested = false;
      const phases: string[] = [];
      const telegramMessages: string[] = [];
      const cfg: Config = {
        ...DEFAULT_CONFIG,
        updates: {
          autoUpdate: true,
          feedUrl: `http://127.0.0.1:${serverPort}/vps-update.json`,
          checkIntervalMinutes: 15,
          allowGitCheckoutUpdate: false,
        },
      };

      const updater = new ServerUpdater({
        appDir,
        dataDir,
        homeDir,
        getConfig: () => cfg,
        saveAutoUpdate: (enabled) => { cfg.updates.autoUpdate = enabled; },
        getState: () => persisted,
        setState: (next) => { persisted = next; },
        isBusy: () => busyNow,
        onStatusChange: (status) => { phases.push(status.phase); },
        onNotifyTelegram: async (html) => { telegramMessages.push(html); },
        onRequestRestart: () => { restartRequested = true; },
        idleCheckIntervalMs: 10,
        idleRequiredChecks: 2,
        initialCheckDelayMs: 60_000,
      });

      // Check triggers automatic download + staging, then pauses in waiting_idle while busyNow=true
      const afterCheck = await updater.check();
      assert.equal(afterCheck.phase, 'waiting_idle');
      assert.equal(restartRequested, false);
      assert.equal(fs.readFileSync(path.join(appDir, 'web', 'dist', 'index.html'), 'utf8'), '<html>old</html>');

      // Once chat finishes (busyNow = false), swap completes and restart is requested
      busyNow = false;
      for (let i = 0; i < 50 && !restartRequested; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      updater.stop();

      assert.equal(restartRequested, true);
      assert.ok(phases.includes('waiting_idle'));
      assert.ok(phases.includes('restarting'));
      assert.equal(fs.readFileSync(path.join(appDir, 'web', 'dist', 'index.html'), 'utf8'), '<html>new-2.2.2</html>');
      assert.equal(fs.readFileSync(path.join(appDir, 'web', 'dist', 'downloads', 'keep.txt'), 'utf8'), 'keep-me');
      assert.equal(fs.existsSync(path.join(appDir, 'server', 'node_modules', 'dummy', 'index.js')), true);
      assert.equal(persisted?.installedVersion, '2.2.2');
      assert.equal(persisted?.verified, false);
      assert.equal(persisted?.pendingWhatsNew?.toVersion, '2.2.2');
      assert.equal(persisted?.pendingWhatsNew?.seen, false);

      // Simulate reboot into v2.2.2: onBoot marks verified and sends Telegram release notes ONCE
      const booted = new ServerUpdater({
        appDir,
        dataDir,
        homeDir,
        getConfig: () => cfg,
        saveAutoUpdate: (enabled) => { cfg.updates.autoUpdate = enabled; },
        getState: () => persisted,
        setState: (next) => { persisted = next; },
        isBusy: () => false,
        onStatusChange: () => {},
        onNotifyTelegram: async (html) => { telegramMessages.push(html); },
        onRequestRestart: () => {},
        initialCheckDelayMs: 60_000,
      });
      booted.start();
      booted.stop();

      assert.equal(booted.currentVersion, '2.2.2');
      assert.equal(persisted?.verified, true);
      assert.equal(telegramMessages.length, 1);
      assert.match(telegramMessages[0], /AI-web обновлён до v2\.2\.2/);
      assert.match(telegramMessages[0], /Автообновления и Что нового/);

      // Second boot does NOT duplicate the Telegram notification
      const bootedAgain = new ServerUpdater({
        appDir,
        dataDir,
        homeDir,
        getConfig: () => cfg,
        saveAutoUpdate: () => {},
        getState: () => persisted,
        setState: (next) => { persisted = next; },
        isBusy: () => false,
        onStatusChange: () => {},
        onNotifyTelegram: async (html) => { telegramMessages.push(html); },
        onRequestRestart: () => {},
        initialCheckDelayMs: 60_000,
      });
      bootedAgain.start();
      bootedAgain.stop();
      assert.equal(telegramMessages.length, 1);

      // Dismissing "What's new" hides pendingWhatsNew while preserving history
      const afterSeen = bootedAgain.markWhatsNewSeen();
      assert.equal(afterSeen.pendingWhatsNew, null);
      assert.equal(afterSeen.history[0]?.version, '2.2.2');

      // Git checkout safety guard: presence of .git sets managedInstall=false
      fs.mkdirSync(path.join(appDir, '.git'));
      assert.equal(bootedAgain.managedInstall, false);
    } finally {
      srv.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
