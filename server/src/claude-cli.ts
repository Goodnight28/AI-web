import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const resolve = createRequire(import.meta.url).resolve;

function executable(file: string) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); }
  catch { return false; }
}

function bundledClaude() {
  const { platform, arch } = process;
  const report = platform === 'linux' ? process.report.getReport() as { header?: { glibcVersionRuntime?: string } } : undefined;
  const suffix = report && !report.header?.glibcVersionRuntime ? '-musl' : '';
  try {
    const pkg = resolve(`@anthropic-ai/claude-agent-sdk-${platform}-${arch}${suffix}/package.json`);
    const binary = path.join(path.dirname(pkg), platform === 'win32' ? 'claude.exe' : 'claude');
    return executable(binary) ? binary : undefined;
  } catch { return undefined; }
}

const bundled = bundledClaude();

/** Use the same bundled CLI as the SDK when there is no standalone installation. */
export function claudeExecutable(configuredPath: string) {
  return executable(configuredPath) ? configuredPath : bundled;
}
