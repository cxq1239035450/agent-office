// Trust only each disposable test repository for that subprocess; never change global Git config.
const cp = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');
const originalSync = cp.execFileSync,
  originalAsync = cp.execFile;
function argsFor(file, args, options) {
  if (!/^git(?:\.exe)?$/i.test(path.basename(file)) || !options?.cwd)
    return args;
  const real = require('node:fs').realpathSync;
  const rel = path.relative(real(os.tmpdir()), real(options.cwd));
  if (
    path.isAbsolute(rel) ||
    rel.startsWith('..') ||
    !rel.startsWith('agent-office-')
  )
    return args;
  return [
    '-c',
    'safe.directory=' + path.resolve(options.cwd).replaceAll('\\', '/'),
    ...args,
  ];
}
cp.execFileSync = function (file, args, options) {
  return originalSync(file, argsFor(file, args, options), options);
};
cp.execFile = function (file, args, options, cb) {
  return originalAsync(file, argsFor(file, args, options), options, cb);
};
cp.execFile[promisify.custom] = (file, args, options) =>
  new Promise((resolve, reject) =>
    cp.execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else resolve({ stdout, stderr });
    }),
  );
require('node:module').syncBuiltinESMExports();
