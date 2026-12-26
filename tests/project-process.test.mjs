import assert from 'node:assert/strict';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import test from 'node:test';
import { spawnProjectProcess } from '../apps/server/dist/runtime/project-process.js';

const windows = process.platform === 'win32';
const fromServer = createRequire(
  new URL('../apps/server/package.json', import.meta.url),
);

// The descendant inherits stdout. A leaked process keeps the pipe open even after
// the leader exits, so 'exit' alone would give a false positive.
function probe(t, exitOnReady = false) {
  const nested =
    'process.stdout.write(String(process.pid), () => { if (process.send) process.send("ready") });setTimeout(()=>{},15000)';
  const code = [
    "const { spawn } = require('node:child_process')",
    "const worker = spawn(process.execPath, ['-e', " +
      JSON.stringify(nested) +
      "], { windowsHide: true, stdio: ['ignore','inherit','inherit','ipc'] })",
    exitOnReady ? "worker.once('message', () => process.exit(0))" : '',
  ].join(';');
  const task = spawnProjectProcess(
    process.execPath,
    ['-e', code],
    tmpdir(),
    process.env,
  );
  const closed = once(task.child, 'close');
  const ready = once(task.child.stdout, 'data').then(([chunk]) =>
    Number(chunk.toString()),
  );
  t.after(async () => {
    if (task.child.exitCode === null && task.child.signalCode === null)
      task.stop();
    await closed;
  });
  return { ...task, closed, ready };
}

test(
  'stopping a check releases inherited pipes and leaves the other check running',
  { timeout: 10000 },
  async (t) => {
    const first = probe(t);
    const other = probe(t);
    const [firstPid, otherPid] = await Promise.all([first.ready, other.ready]);
    assert.ok(firstPid > 0 && otherPid > 0 && firstPid !== otherPid);
    first.stop();
    await first.closed;
    assert.equal(other.child.exitCode, null);
    assert.equal(other.child.signalCode, null);
    assert.doesNotThrow(() => process.kill(otherPid, 0));
    other.stop();
    await other.closed;
  },
);

test(
  'Windows check teardown closes descendants even when the runner exits first',
  {
    skip:
      !windows || !fromServer('@openclaw/proc-safe/windows-job').isSupported(),
    timeout: 10000,
  },
  async (t) => {
    const run = probe(t, true);
    const pid = await run.ready;
    assert.ok(pid > 0);
    const [code] = await run.closed;
    assert.equal(code, 0);
  },
);
