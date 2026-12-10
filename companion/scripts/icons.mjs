import { Resvg } from '@resvg/resvg-js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const directory = path.resolve(import.meta.dirname, '../dist/assets');
const appSvg = await fs.readFile(new URL('../assets/connect.svg', import.meta.url), 'utf8');
const traySvg = await fs.readFile(new URL('../assets/tray.svg', import.meta.url), 'utf8');
const png = (svg, width) => new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng();
await fs.mkdir(directory, { recursive: true });
await Promise.all([
  fs.writeFile(path.join(directory, 'appIcon.png'), png(appSvg, 1024)),
  fs.writeFile(path.join(directory, 'trayTemplate.png'), png(traySvg, 18)),
  fs.writeFile(path.join(directory, 'trayTemplate@2x.png'), png(traySvg, 36)),
]);
if (process.platform === 'darwin') {
  const iconset = path.join(directory, 'Connect.iconset');
  await fs.mkdir(iconset, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    await fs.writeFile(path.join(iconset, `icon_${size}x${size}.png`), png(appSvg, size));
    await fs.writeFile(path.join(iconset, `icon_${size}x${size}@2x.png`), png(appSvg, size * 2));
  }
  await run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', path.join(directory, 'Connect.icns')]);
  await fs.rm(iconset, { recursive: true });
}
