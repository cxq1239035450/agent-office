import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// NestJS derives module tokens and injector diagnostics from class names.
export const nodeBundleOptions = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  keepNames: true,
  legalComments: 'none',
  sourcemap: 'linked',
};

// The job API loads an architecture-specific Node-API binding at runtime.
// Keep the package and its binding outside app.asar, just like node-pty.
function bundleWindowsJobs(serverDir) {
  if (process.platform !== 'win32') return;
  const fromServer = createRequire(
    new URL('../../server/package.json', import.meta.url),
  );
  const manifest = fromServer.resolve('@openclaw/proc-safe/package.json');
  const binding = `@openclaw/proc-safe-win32-${process.arch}-msvc`;
  const nativeEntry = createRequire(manifest).resolve(binding);
  const copy = (name, source, entries) => {
    const dest = join(serverDir, 'node_modules', name);
    mkdirSync(dest, { recursive: true });
    for (const file of ['package.json', 'LICENSE', ...entries]) {
      cpSync(join(source, file), join(dest, file), { recursive: true });
    }
  };
  copy('@openclaw/proc-safe', dirname(manifest), ['dist']);
  copy(binding, dirname(nativeEntry), ['proc-safe-native.node']);
}

export async function bundleServer(serverDir) {
  bundleWindowsJobs(serverDir);
  await build({
    ...nodeBundleOptions,
    entryPoints: [
      fileURLToPath(new URL('../../server/dist/main.js', import.meta.url)),
    ],
    outfile: join(serverDir, 'main.cjs'),
    // Keep @nestjs/websockets/socket-module bundled. Without it Nest silently
    // skips both the office event gateway and the member terminal gateway.
    external: [
      '@nestjs/microservices',
      '@nestjs/microservices/*',
      '@nestjs/platform-socket.io', // The server explicitly uses WsAdapter.
      'bufferutil',
      'utf-8-validate',
      'node-pty',
      '@openclaw/proc-safe/*',
    ],
  });
}
