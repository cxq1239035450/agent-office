/**
 * Per-run scratch space for isolated workers.
 *
 * CLI sandboxes only reliably allow writes inside the working directory, and
 * reviews only fingerprint business files. Keeping TEMP/TMP under the checkout's
 * `.agent-office/` folder makes temporary output writable, keeps it out of review
 * and merge, and lets the server (not the agent's policy-checked shell) delete it.
 */
import { mkdir, rm } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

const SCRATCH_PARENT = join('.agent-office', 'tmp');

function scratchRoot(workingDir: string): string {
  return join(workingDir, SCRATCH_PARENT);
}

/** Short names keep nested clones and caches under the Windows MAX_PATH budget. */
export async function prepareTaskScratch(
  workingDir: string,
  taskId: string,
): Promise<string> {
  const name = taskId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8);
  if (!name) throw new Error('无效的任务编号，无法创建临时目录');
  const dir = join(scratchRoot(workingDir), name);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Child processes such as Jest workers may still hold handles briefly, so retry and never throw. */
export async function removeTaskScratch(
  workingDir: string,
  dir: string | undefined,
): Promise<void> {
  if (!dir) return;
  const rel = relative(scratchRoot(workingDir), dir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
  await rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  }).catch(() => {});
}

export function scratchEnv(dir: string | undefined): Record<string, string> {
  return dir ? { TEMP: dir, TMP: dir, TMPDIR: dir } : {};
}

export function scratchNotice(dir: string): string {
  return [
    '[临时目录]',
    `本次运行的 TEMP、TMP 已指向 ${dir}。演练仓库、缓存、日志等临时产物只放在这里，不要写到系统临时目录或工作树的业务路径。`,
    '该目录不参与复查和合并，运行结束后由系统自动删除，不需要也不要自己递归删除。需要交付的文件必须放在工作树的业务路径里。',
  ].join('\n');
}
