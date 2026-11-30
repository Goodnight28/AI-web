import { build } from 'esbuild';
import fs from 'node:fs/promises';
await fs.rm('dist', { recursive: true, force: true });
await fs.mkdir('dist', { recursive: true });
await import('./scripts/icons.mjs');
await import('./scripts/native.mjs');
await fs.copyFile('assets/update-public.pem','dist/assets/update-public.pem');
await Promise.all([
  build({ entryPoints: ['src/main.ts'], outfile: 'dist/main.js', bundle: true, platform: 'node', format: 'esm', external: ['electron'], banner: { js: "import { createRequire as __connectBundleRequire } from 'node:module';const require = __connectBundleRequire(import.meta.url);" } }),
  build({ entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'] }),
  build({ entryPoints: ['ui/boot.ts'], outfile: 'dist/boot.js', bundle: true, platform: 'browser', format: 'iife', minify: true }),
  build({ entryPoints: ['ui/App.tsx'], outfile: 'dist/ui.js', bundle: true, platform: 'browser', format: 'iife', minify: true }),
]);
await fs.copyFile('ui/index.html', 'dist/index.html');
