import { chmodSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** Keep node-pty's workers and native helpers next to its JS, outside app.asar. */
export function bundlePty(serverDir) {
  const fromServer = createRequire(
    new URL('../../server/package.json', import.meta.url),
  );
  const source = dirname(fromServer.resolve('node-pty/package.json'));
  const dest = join(serverDir, 'node_modules', 'node-pty');
  const platform = `${process.platform}-${process.arch}`;
  const native = [`prebuilds/${platform}`, 'build/Release', 'build/Debug'].find(
    (dir) => existsSync(join(source, dir, 'pty.node')),
  );
  if (!native) {
    throw new Error(
      `Missing node-pty binary for ${platform}. Run pnpm rebuild node-pty on the target system.`,
    );
  }
  mkdirSync(dest, { recursive: true });
  for (const path of ['package.json', 'LICENSE', 'lib', native]) {
    cpSync(join(source, path), join(dest, path), {
      recursive: true,
      filter: (file) => !/\.(?:pdb|map)$/i.test(file),
    });
  }
  // The package's macOS spawn helper must remain executable in extraResources.
  if (process.platform === 'darwin') {
    chmodSync(join(dest, native, 'spawn-helper'), 0o755);
  }
}
