import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureIcons } from './generate-icon.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '..');
const outDir = resolve(desktopRoot, 'dist-electron');

export async function buildElectronMain() {
  ensureIcons();
  mkdirSync(outDir, { recursive: true });

  await Promise.all([
    build({
      entryPoints: [resolve(desktopRoot, 'src', 'main.ts')],
      outfile: resolve(outDir, 'main.cjs'),
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      external: ['electron'],
      sourcemap: false,
    }),
    build({
      entryPoints: [resolve(desktopRoot, 'src', 'preload.ts')],
      outfile: resolve(outDir, 'preload.cjs'),
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      external: ['electron'],
      sourcemap: false,
    }),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildElectronMain();
  console.log('Built Electron main & preload in apps/desktop/dist-electron/');
}
