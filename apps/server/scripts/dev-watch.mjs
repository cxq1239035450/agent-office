import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(__dirname, '..');
const repoRoot = resolve(serverRoot, '..', '..');
const sharedRoot = resolve(repoRoot, 'packages', 'shared');
const tscCli = resolve(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

function getLatestMtimeMs(dir) {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, getLatestMtimeMs(fullPath));
    } else {
      latest = Math.max(latest, statSync(fullPath).mtimeMs);
    }
  }
  return latest;
}

// 0. Ensure @agent-office/shared dist is up-to-date when running server dev standalone
const sharedDts = resolve(sharedRoot, 'dist', 'index.d.ts');
const sharedSrcDir = resolve(sharedRoot, 'src');
if (
  existsSync(sharedSrcDir) &&
  (!existsSync(sharedDts) ||
    getLatestMtimeMs(sharedSrcDir) > statSync(sharedDts).mtimeMs)
) {
  execFileSync(process.execPath, [tscCli, '-p', 'tsconfig.json'], {
    cwd: sharedRoot,
    stdio: 'inherit',
  });
}

// 1. Initial compile with full NestJS emitDecoratorMetadata
execFileSync(process.execPath, [tscCli, '-p', 'tsconfig.json'], {
  cwd: serverRoot,
  stdio: 'inherit',
});

// 2. Continuous tsc --watch alongside Node --watch-path=dist
const tscWatch = spawn(
  process.execPath,
  [tscCli, '-p', 'tsconfig.json', '--watch', '--preserveWatchOutput'],
  { cwd: serverRoot, stdio: 'inherit' },
);

const serverProc = spawn(
  process.execPath,
  ['--watch-path=dist', 'dist/main.js'],
  { cwd: serverRoot, stdio: 'inherit' },
);

const killTree = (child) => {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      // child.kill() only ends the direct child on Windows, leaving `node --watch`'s server
      // process (and its port) behind; taskkill /T walks the whole process tree.
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill();
    }
  } catch {}
};

const shutdown = () => {
  killTree(tscWatch);
  killTree(serverProc);
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
serverProc.on('exit', (code) => {
  killTree(tscWatch);
  process.exit(code ?? 0);
});
