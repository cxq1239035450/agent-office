// Integration fixtures must never launch an installed model client or contact a remote service.
// This file runs only in the isolated Node test process and its ephemeral server.
const { basename, join } = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const { Socket } = require('node:net');
const cp = require('node:child_process');

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const input = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof input === 'object' ? input.host : args[1];
  if (!['127.0.0.1', 'localhost', '::1'].includes(host))
    throw Error('Integration fixture only permits loopback');
  return connect.apply(this, args);
};

process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = join(__dirname, 'isolated.gitconfig');
process.env.GIT_TERMINAL_PROMPT = '0';
const testChildren = new Set();
for (const name of [
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
]) {
  const original = cp[name];
  cp[name] = function (file, ...args) {
    const [argv, opts] = args;
    const stoppingTestChild =
      process.platform === 'win32' &&
      name === 'spawn' &&
      file === join(process.env.SystemRoot, 'System32', 'taskkill.exe') &&
      Array.isArray(argv) &&
      testChildren.has(argv[1]) &&
      argv.join(' ') === '/PID ' + argv[1] + ' /T /F';
    const npmFixture =
      name === 'spawn' &&
      basename(file) === 'npm' &&
      opts?.cwd?.includes('agent-office-acceptance-') &&
      opts.shell === false &&
      ['ci', 'run'].includes(argv?.[0]);
    if (
      !stoppingTestChild &&
      !npmFixture &&
      file !== process.execPath &&
      !/^(git|where)(\.exe)?$/i.test(basename(file))
    ) {
      throw Error(
        'External executable blocked in integration test: ' + basename(file),
      );
    }
    const result = original.call(this, file, ...args);
    if (
      name === 'spawn' &&
      file === process.execPath &&
      result.pid &&
      opts?.cwd?.includes('agent-office-acceptance-')
    ) {
      const pid = String(result.pid);
      testChildren.add(pid);
      result.once('exit', () => testChildren.delete(pid));
    }
    return result;
  };
  // The project Git fixture provides a callback-aware wrapper for promisify.
  if (name === 'execFile') {
    cp[name][require('node:util').promisify.custom] = (file, args, options) =>
      new Promise((resolve, reject) =>
        cp.execFile(file, args, options, (error, stdout, stderr) =>
          error
            ? reject(Object.assign(error, { stdout, stderr }))
            : resolve({ stdout, stderr }),
        ),
      );
  }
}
syncBuiltinESMExports();
