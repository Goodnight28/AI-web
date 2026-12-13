import { build } from 'esbuild';
import fs from 'node:fs/promises';
await fs.rm('dist', { recursive: true, force: true });
await fs.mkdir('dist/ui', { recursive: true });
await fs.mkdir('dist/service/assets', { recursive: true });
await import('./scripts/icons.mjs');
await import('./scripts/native.mjs');
await fs.copyFile(
  'assets/update-public.pem',
  'dist/service/assets/update-public.pem',
);
await fs.copyFile(
  'dist/assets/mac-control.node',
  'dist/service/assets/mac-control.node',
);
await Promise.all([
  build({
    entryPoints: ['src/main.ts'],
    outfile: 'dist/service/main.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    define: {
      'process.env.AI_WEB_DEFAULT_SITE': JSON.stringify(process.env.AI_WEB_DEFAULT_SITE ?? ''),
    },
    nodePaths: ['node_modules'],
    banner: {
      js: "import {createRequire as __connectRequire} from 'node:module';const require=__connectRequire(import.meta.url);",
    },
  }),
  build({
    entryPoints: ['ui/boot.ts'],
    outfile: 'dist/ui/boot.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    minify: true,
  }),
  build({
    entryPoints: ['ui/App.tsx'],
    outfile: 'dist/ui/ui.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    minify: true,
  }),
]);
await fs.copyFile('ui/index.html', 'dist/ui/index.html');
await import('./scripts/vps-release.mjs');
await import('./scripts/runtime.mjs');
