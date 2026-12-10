import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
if (process.platform === 'darwin') {
  const project = path.resolve(import.meta.dirname, '..');
  const headers = path.resolve(process.execPath, '../../include/node');
  await fs.access(path.join(headers, 'node_api.h'));
  await fs.mkdir(path.join(project, 'dist/assets'), { recursive: true });
  await run('/usr/bin/xcrun', ['clang++', '-std=c++17', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8', '-arch', process.arch === 'arm64' ? 'arm64' : 'x86_64', '-mmacosx-version-min=12.0', '-I', headers, '-weak_framework','ScreenCaptureKit','-framework','ImageIO','-framework', 'Cocoa', '-framework', 'ApplicationServices', path.join(project, 'native/mac-control.mm'), '-o', path.join(project, 'dist/assets/mac-control.node')], { maxBuffer: 1024 * 1024 });
}
