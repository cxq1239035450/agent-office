import { execSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildElectronMain } from './build-electron.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '..');
const repoRoot = resolve(desktopRoot, '..', '..');
const require = createRequire(import.meta.url);

async function isUp(url) {
  try {
    const res = await fetch(url);
    return res.ok;
  } catch {
    return false;
  }
}

function killProcessTree(proc) {
  if (!proc || !proc.pid || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

console.log('[desktop:dev] Building shared, server, and Electron main...');
execSync(
  'pnpm --filter @agent-office/shared --filter @agent-office/server build',
  {
    cwd: repoRoot,
    stdio: 'inherit',
  },
);
await buildElectronMain();

const children = [];

if (!(await isUp('http://127.0.0.1:5173'))) {
  console.log('[desktop:dev] Starting Vite dev server on 127.0.0.1:5173...');
  const viteProc = spawn('pnpm', ['--filter', '@agent-office/web', 'dev'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  children.push(viteProc);
}

const electronBin = require('electron');
console.log('[desktop:dev] Launching Electron desktop window...');
const electronProc = spawn(electronBin, ['.'], {
  cwd: desktopRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    AGENT_OFFICE_DEV_URL: 'http://127.0.0.1:5173',
  },
});

let cleanedUp = false;
const cleanup = (includeElectron = false) => {
  if (cleanedUp) return;
  cleanedUp = true;
  if (includeElectron) {
    killProcessTree(electronProc);
  }
  for (const proc of children) {
    killProcessTree(proc);
  }
};

electronProc.on('exit', (code) => {
  cleanup(false);
  process.exit(code ?? 0);
});

process.on('SIGINT', () => {
  cleanup(true);
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanup(true);
  process.exit(0);
});
process.on('exit', () => {
  cleanup(true);
});
