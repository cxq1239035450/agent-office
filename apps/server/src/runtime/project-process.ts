import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { WindowsJob } from '@openclaw/proc-safe/dist/windows-job';

type JobApi = typeof import('@openclaw/proc-safe/dist/windows-job');
const windows = process.platform === 'win32';

// Load the native binding before spawning. A cold import after spawn could miss
// children started by the package manager before it joins its private job.
function windowsJobApi(): JobApi | undefined {
  if (!windows) return;
  try {
    const api: JobApi = createRequire(__filename)(
      '@openclaw/proc-safe/windows-job',
    );
    if (api.isSupported()) return api;
  } catch {
    // Older installations and unsupported architectures retain the tree fallback.
  }
}

function attachJob(api: JobApi, child: ChildProcess): WindowsJob | undefined {
  if (!child.pid) return;
  let job: WindowsJob | undefined;
  try {
    const target = api.PinnedProcess.open(child.pid, { access: 'job-member' });
    if (!target) return;
    try {
      const identity = target.identity;
      if (identity.exited || identity.parentPid !== process.pid) return;
      job = api.WindowsJob.create({
        killOnJobClose: true,
        allowBreakaway: false,
      });
      job.assignProcess(target);
    } finally {
      target.close();
    }
    return job;
  } catch {
    job?.close();
    // A restrictive parent job can prevent nested jobs on Windows.
  }
}

function terminateTree(child: ChildProcess) {
  if (!child.pid) return;
  if (!windows) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  const killer = spawn(
    join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
    ['/PID', String(child.pid), '/T', '/F'],
    { windowsHide: true, stdio: 'ignore' },
  );
  killer.on('error', () => child.kill('SIGKILL'));
  killer.on('exit', (code) => {
    if (code) child.kill('SIGKILL');
  });
}

/** One verification command owns one process group, independent of peer checks and user terminals. */
export function spawnProjectProcess(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const api = windowsJobApi();
  const child = spawn(command, args, {
    cwd,
    env,
    windowsHide: true,
    detached: !windows,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let job = api && attachJob(api, child);
  if (job) {
    // Descendants can hold inherited pipes open. Release them on exit, before
    // waiting for 'close', even when the script itself exited normally.
    child.once('exit', () => {
      job?.close();
      job = undefined;
    });
  }
  return {
    child,
    stop() {
      if (job) {
        try {
          job.terminate(1);
          return;
        } catch {
          // Fall through if the OS rejected termination of the job.
        }
      }
      terminateTree(child);
    },
  };
}
