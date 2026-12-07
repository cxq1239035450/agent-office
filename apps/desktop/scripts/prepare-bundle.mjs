import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildElectronMain } from './build-electron.mjs';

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
    entryPoints: [resolve(repoRoot, 'apps', 'server', 'dist', 'main.js')],
    outfile: resolve(bundleDir, 'server', 'main.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    // Optional NestJS / ws dynamic peer dependencies that are safely try/caught at runtime
    external: [
      '@nestjs/microservices',
      '@nestjs/microservices/*',
      '@nestjs/websockets/socket-module',
      'class-transformer',
      'class-validator',
      'bufferutil',
      'utf-8-validate',
    ],
  }),
  build({
    entryPoints: [
      resolve(repoRoot, 'packages', 'orchestrator-mcp', 'dist', 'index.js'),
    ],
    outfile: resolve(bundleDir, 'orchestrator-mcp', 'index.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
  }),
]);

console.log('[4/4] Copying web assets...');
cpSync(
  resolve(repoRoot, 'apps', 'web', 'dist'),
  resolve(bundleDir, 'web'),
  { recursive: true },
);

console.log('Desktop bundle ready at apps/desktop/app-bundle/');
