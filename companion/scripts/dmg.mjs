import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const run = promisify(execFile);
if (process.platform !== 'darwin') throw new Error('DMG must be built on macOS');
const project = path.resolve(import.meta.dirname, '..');
const { version, productName } = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
const app = path.join(project, `release/${productName}-darwin-arm64/${productName}.app`);
const { stdout: plist } = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Contents/Info.plist')]);
const info = JSON.parse(plist);
if (info.CFBundleIdentifier !== 'com.aiweb.connect' || info.CFBundleShortVersionString !== version) throw new Error('Run npm run package first: the app version does not match package.json');
const { stdout: architectures } = await run('/usr/bin/lipo', ['-archs', path.join(app, 'Contents/MacOS', info.CFBundleExecutable)]);
if (architectures.trim() !== 'arm64') throw new Error('This release requires an arm64 app');
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'aiwc-dmg-'));
const downloads = path.resolve(project, '../web/public/downloads');
const filename = 'AI-web-Connect-mac-arm64.dmg';
const output = path.join(project, `release/AI-web-Connect-${version}-mac-arm64.dmg`);
try {
  const staging = path.join(temporary, 'image');
  await fs.mkdir(staging);
  const stagedApp = path.join(staging, productName+'.app');
  await run('/usr/bin/ditto', [app, stagedApp]);
  // Seal the completed distributable copy so macOS
  // sees a valid local signature rather than a damaged upstream signature.
  // This is an ad-hoc signature, not Developer ID signing or notarization.
  await run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', stagedApp]);
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedApp]);
  await fs.symlink('/Applications', path.join(staging, 'Applications'));
  await fs.writeFile(path.join(staging, 'Установка.txt'), `AI-web ${version}\n\n0. Если запущен прежний AI-web Connect, завершите его через меню значка → Выйти.\n1. Перетащите AI-web в Applications (Программы).\n2. Откройте AI-web из Программ.\n3. Выберите установку на чистый VPS или введите адрес готового AI-web. После входа откройте Настройки → Аккаунты и подключите выбранный сервис.\n\nПервый запуск\nЭта сборка пока не подписана Developer ID и не нотарифицирована Apple.\nЕсли macOS заблокировала запуск, откройте Системные настройки →\nКонфиденциальность и безопасность → Всё равно открыть.\nИнструкция Apple: https://support.apple.com/102445\n\nДля работы не нужно устанавливать Node.js, Electron или локальный Codex.\nДля запуска команд и MCP используются обычные права пользователя Mac.\n`);
  await run('/usr/bin/hdiutil', ['create', '-volname', productName, '-srcfolder', staging, '-ov', '-format', 'UDZO', output], { maxBuffer: 1024 * 1024 });
  await run('/usr/bin/hdiutil', ['verify', output]);
  const size = (await fs.stat(output)).size;
  const sha256 = createHash('sha256').update(await fs.readFile(output)).digest('hex');
  const metadata = { version, platform: 'darwin', arch: 'arm64', minimumSystemVersion: info.LSMinimumSystemVersion, filename, size, sha256, signing: 'ad-hoc', notarized: false };
  if (!process.argv.includes('--local')) {
    await fs.mkdir(downloads, { recursive: true });
    await fs.copyFile(output, path.join(downloads, filename + '.tmp'));
    await fs.rename(path.join(downloads, filename + '.tmp'), path.join(downloads, filename));
    const metadataFile = path.join(downloads, 'connect-mac-arm64.json');
    await fs.writeFile(metadataFile + '.tmp', JSON.stringify(metadata, null, 2) + '\n');
    await fs.rename(metadataFile + '.tmp', metadataFile);
    await fs.writeFile(path.join(downloads, filename + '.sha256'), `${sha256}  ${filename}\n`);
  }
  console.log(JSON.stringify({ output, ...metadata }, null, 2));
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
