import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildElectronMain } from './build-electron.mjs';
import { bundlePty } from './bundle-pty.mjs';
import { bundleServer, nodeBundleOptions } from './bundle-server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '..');
const repoRoot = resolve(desktopRoot, '..', '..');
const bundleDir = resolve(desktopRoot, 'app-bundle');

console.log('[1/4] Building shared, server, orchestrator-mcp, and web...');
execSync(
  'pnpm --filter @agent-office/shared --filter @agent-office/server --filter @agent-office/orchestrator-mcp --filter @agent-office/web build',
  { cwd: repoRoot, stdio: 'inherit' },
);

console.log('[2/4] Building Electron main & preload...');
await buildElectronMain();

console.log('[3/4] Bundling standalone server & orchestrator-mcp...');
rmSync(bundleDir, { recursive: true, force: true });
mkdirSync(resolve(bundleDir, 'server'), { recursive: true });
mkdirSync(resolve(bundleDir, 'orchestrator-mcp'), { recursive: true });

await Promise.all([
  build({
    ...nodeBundleOptions,
    entryPoints: [
      resolve(
        repoRoot,
        'apps',
        'server',
        'dist',
        'terminal',
        'terminal-host.js',
      ),
    ],
    outfile: resolve(bundleDir, 'server', 'terminal-host.cjs'),
    external: ['node-pty'],
  }),
  bundleServer(resolve(bundleDir, 'server')),
  build({
    ...nodeBundleOptions,
    entryPoints: [
      resolve(repoRoot, 'packages', 'orchestrator-mcp', 'dist', 'index.js'),
    ],
    outfile: resolve(bundleDir, 'orchestrator-mcp', 'index.cjs'),
  }),
]);

bundlePty(resolve(bundleDir, 'server'));
console.log('[4/4] Copying web assets...');
cpSync(resolve(repoRoot, 'apps', 'web', 'dist'), resolve(bundleDir, 'web'), {
  recursive: true,
});

console.log('Desktop bundle ready at apps/desktop/app-bundle/');
