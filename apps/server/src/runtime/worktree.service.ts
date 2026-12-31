import { BadRequestException, Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentProfile,
  RoomConfig,
  WorktreeDiffFile,
  WorktreeDiffResult,
  WorktreeMergeResult,
} from '@agent-office/shared';
import {
  assertPathInsideRoot,
  atomicWriteFile,
  readBoundedTextFile,
  resolveGitBinary,
  withFileLock,
} from '../common/fs-safety';
import { ConfigSyncService } from '../sync/config-sync.service';

const execFileAsync = promisify(execFile);
const gitBin = () => resolveGitBinary();
const WT_META_FILENAME = '.agent-office-wt.json';
const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude';
/** `.worktreeinclude` is meant for local env files, not for dependency folders. */
const INCLUDE_MAX_FILES = 200;
const INCLUDE_MAX_BYTES = 20 * 1024 * 1024;

/** Runs Git with NUL-separated paths on stdin. Exit code 1 means "no path matched". */
function gitWithPaths(
  args: string[],
  cwd: string,
  paths: string[],
): Promise<string[]> {
  return new Promise((resolvePaths, reject) => {
    const child = execFile(
      gitBin(),
      args,
      { cwd, timeout: 20_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error && error.code !== 1) reject(error);
        else resolvePaths(stdout.split('\0').filter(Boolean));
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(paths.join('\0'));
  });
}
/** Only branches created by `prepareWorkerWorkspace` may be deleted automatically. */
const MANAGED_BRANCH_PREFIX = 'agent-office/';
const UNTRACKED_PREVIEW_BYTES = 3000;
const isCommitId = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);

interface WorktreeMeta {
  baseCommit: string;
  /** Original main HEAD commit when upstream dependencies were synthesized into `baseCommit`. */
  mainHeadCommit?: string;
  /** Effective upstream task IDs whose passed worktree changes were committed into `baseCommit`. */
  integratedFrom?: string[];
  taskId: string;
  agentId: string;
  createdAt: string;
}

export interface UpstreamWorktreeSource {
  taskId: string;
  agentName: string;
  worktreePath: string;
}

interface ReviewFile {
  destPath: string;
  workerBuf: Buffer | null;
  mainBuf: Buffer | null;
}

const digest = (data: Buffer | null) =>
  data === null ? null : createHash('sha256').update(data).digest('hex');

const reviewInvalid = (): WorktreeMergeResult => ({
  merged: false,
  appliedFiles: [],
  message: '待合并版本或主目录已变化，无法沿用原复查结论，请重新复查。',
});

interface MergeBackupManifest {
  taskId: string;
  mergedAt: string;
  entries: Array<{
    relPath: string;
    existedBefore: boolean;
    backupFile?: string;
    afterHash?: string | null;
  }>;
}

export interface PreparedWorkspace {
  workingDir: string;
  worktreePath?: string;
  worktreeBranch?: string;
  baseCommit?: string;
  /** Effective upstream task IDs synthesized into this worktree's internal base commit. */
  integratedFrom?: string[];
  /** Non-fatal warning when automatic upstream synthesis conflicted and fell back to clean HEAD. */
  upstreamIntegrationWarning?: string;
  /** What `.worktreeinclude` brought into a fresh worktree, or why it could not. */
  includeNote?: string;
  isolated: boolean;
  nonIsolatedReason?: string;
}

/** Isolates worker edits and serializes reviewed merges and rollbacks per workspace. */
@Injectable()
export class WorktreeService {
  constructor(private readonly configSync: ConfigSyncService) {}

  async getHeadCommit(folderPath: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync(
        gitBin(),
        ['rev-parse', '--verify', 'HEAD'],
        {
          cwd: folderPath,
          timeout: 5000,
          windowsHide: true,
        },
      );
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async isGitRepoWithCommit(folderPath: string): Promise<boolean> {
    return Boolean(await this.getHeadCommit(folderPath));
  }

  /**
   * Allocates or reuses an isolated Git worktree for concurrent Worker execution.
   * - If the folder is NOT a Git repo with commits, returns `isolated: false` with an explicit reason
   *   (or throws if `strictGitRequired` is set).
   * - If the folder IS a Git repo and `git worktree add` fails, throws an explicit error instead of
   *   silently falling back to the main directory where concurrent workers could clobber files.
   */
  async prepareWorkerWorkspace(
    room: RoomConfig,
    agent: AgentProfile,
    taskId: string,
    reuseWorktree?: { path?: string; branch?: string },
    upstreamSources?: UpstreamWorktreeSource[],
  ): Promise<PreparedWorkspace> {
    const worktreesRoot = join(room.folderPath, '.agent-office', 'worktrees');

    if (reuseWorktree?.path && existsSync(reuseWorktree.path)) {
      try {
        const verifiedReuse = await assertPathInsideRoot(
          worktreesRoot,
          reuseWorktree.path,
        );
        await this.configSync.syncRoomToDir(
          room,
          verifiedReuse,
          true,
          agent.id,
        );
        const meta = await this.readWorktreeMeta(verifiedReuse);
        return {
          workingDir: verifiedReuse,
          worktreePath: verifiedReuse,
          worktreeBranch: reuseWorktree.branch,
          baseCommit: meta?.baseCommit,
          isolated: true,
        };
      } catch {
        // Invalid or outside worktreesRoot; allocate a fresh worktree below
      }
    }

    const headCommit = await this.getHeadCommit(room.folderPath);
    if (!headCommit) {
      return {
        workingDir: room.folderPath,
        isolated: false,
        nonIsolatedReason: '当前工作区尚未初始化 Git 提交，已在主目录串行执行',
      };
    }

    const safeAgent =
      agent.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'worker';
    const shortTask = taskId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    const branchName = `agent-office/${safeAgent}/${shortTask}`;
    await mkdir(worktreesRoot, { recursive: true });
    const canonicalRoot = await realpath(worktreesRoot).catch(
      () => worktreesRoot,
    );
    const worktreePath = join(canonicalRoot, `${safeAgent}-${shortTask}`);

    const gitLockKey = join(room.folderPath, '.agent-office', '.git-wt.lock');
    const baseCommit = await withFileLock(gitLockKey, async () => {
      const currentHead =
        (await this.getHeadCommit(room.folderPath)) ?? headCommit;
      await execFileAsync(
        gitBin(),
        ['worktree', 'add', '-B', branchName, worktreePath, currentHead],
        {
          cwd: room.folderPath,
          timeout: 15_000,
          windowsHide: true,
        },
      );
      return currentHead;
    }).catch((err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `无法创建隔离 Git Worktree（已阻止回退主目录以防多专员互相覆盖）：${reason}`,
      );
    });

    let effectiveBaseCommit = baseCommit;
    let integratedFrom: string[] | undefined;
    let upstreamIntegrationWarning: string | undefined;

    if (upstreamSources && upstreamSources.length > 0) {
      const synth = await this.synthesizeUpstreamIntoWorktree(
        room.folderPath,
        worktreePath,
        baseCommit,
        upstreamSources,
      );
      effectiveBaseCommit = synth.baseCommit;
      if (synth.integratedFrom.length > 0) {
        integratedFrom = synth.integratedFrom;
      }
      upstreamIntegrationWarning = synth.warning;
    }

    const meta: WorktreeMeta = {
      baseCommit: effectiveBaseCommit,
      ...(integratedFrom?.length
        ? { mainHeadCommit: baseCommit, integratedFrom }
        : {}),
      taskId,
      agentId: agent.id,
      createdAt: new Date().toISOString(),
    };
    await atomicWriteFile(
      join(worktreePath, WT_META_FILENAME),
      JSON.stringify(meta, null, 2),
    );
    await this.configSync.syncRoomToDir(room, worktreePath, true, agent.id);
    const includeNote = await this.copyIncludedFiles(
      room.folderPath,
      worktreePath,
    );

    return {
      workingDir: worktreePath,
      worktreePath,
      worktreeBranch: branchName,
      baseCommit: effectiveBaseCommit,
      ...(integratedFrom?.length ? { integratedFrom } : {}),
      ...(upstreamIntegrationWarning ? { upstreamIntegrationWarning } : {}),
      ...(includeNote ? { includeNote } : {}),
      isolated: true,
    };
  }

  /**
   * Copies local files named by the project's `.worktreeinclude` (gitignore syntax) into a fresh
   * worktree, such as `.env.local`. Only untracked files that Git also ignores qualify, so the
   * copy never shows up as a reviewable change. Links and `.agent-office/` are never copied.
   * A failure here must not block the task: the worker still gets a clean checkout.
   */
  private async copyIncludedFiles(
    roomFolder: string,
    worktreePath: string,
  ): Promise<string | undefined> {
    const listFile = join(roomFolder, WORKTREE_INCLUDE_FILENAME);
    if (!existsSync(listFile)) return undefined;
    try {
      const { stdout } = await execFileAsync(
        gitBin(),
        [
          'ls-files',
          '--others',
          '--ignored',
          `--exclude-from=${listFile}`,
          '-z',
        ],
        {
          cwd: roomFolder,
          timeout: 20_000,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      const matched = stdout
        .split('\0')
        .filter(
          (path) => path && !/^\.(?:agent-office|git)(?:\/|$)/.test(path),
        );
      if (!matched.length) return undefined;
      const ignored = await gitWithPaths(
        ['check-ignore', '-z', '--stdin'],
        roomFolder,
        matched,
      );
      let copied = 0;
      let bytes = 0;
      let skipped = 0;
      for (const rel of ignored) {
        const info = await lstat(join(roomFolder, rel)).catch(() => undefined);
        if (!info?.isFile()) continue;
        if (
          copied >= INCLUDE_MAX_FILES ||
          bytes + info.size > INCLUDE_MAX_BYTES
        ) {
          skipped++;
          continue;
        }
        const source = await assertPathInsideRoot(roomFolder, rel);
        const dest = await assertPathInsideRoot(worktreePath, rel);
        if (existsSync(dest)) continue;
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(source, dest);
        copied++;
        bytes += info.size;
      }
      if (!copied && !skipped) return undefined;
      return (
        `已按 ${WORKTREE_INCLUDE_FILENAME} 带入 ${copied} 个本地文件` +
        (skipped
          ? `，另有 ${skipped} 个超出上限（${INCLUDE_MAX_FILES} 个或 ${INCLUDE_MAX_BYTES / 1024 / 1024} MB）未带入`
          : '')
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return `${WORKTREE_INCLUDE_FILENAME} 未生效：${reason.slice(0, 200)}`;
    }
  }

  /**
   * Applies independently passed, unmerged upstream worktree edits into a freshly created
   * downstream worktree and records them as an internal Git base commit. Downstream workers
   * (such as integration QA) can then run tests directly in-place while their own `diff`,
   * independent review, and `POST /merge` remain strictly scoped to the downstream edits.
   * On any conflict or error, resets the worktree cleanly back to `mainHeadCommit`.
   */
  private async synthesizeUpstreamIntoWorktree(
    roomFolderPath: string,
    worktreePath: string,
    mainHeadCommit: string,
    sources: UpstreamWorktreeSource[],
  ): Promise<{
    baseCommit: string;
    integratedFrom: string[];
    warning?: string;
  }> {
    const absRoom = await realpath(roomFolderPath);
    const resetClean = async () => {
      await execFileAsync(gitBin(), ['reset', '--hard', mainHeadCommit], {
        cwd: worktreePath,
        timeout: 10_000,
        windowsHide: true,
      }).catch(() => {});
      await execFileAsync(gitBin(), ['clean', '-fd'], {
        cwd: worktreePath,
        timeout: 10_000,
        windowsHide: true,
      }).catch(() => {});
    };

    try {
      // Planned state per relative path across all upstream sources (null = delete).
      const planned = new Map<string, { data: Buffer | null; owner: string }>();
      const appliedSourceIds: string[] = [];

      for (const source of sources) {
        if (!source.worktreePath || !existsSync(source.worktreePath)) continue;
        const files = await this.verifiedChanges(absRoom, source.worktreePath);
        if (!files.length) continue;
        const absUp = await realpath(source.worktreePath);
        for (const file of files) {
          const read = await this.readReviewFile(absUp, file.path);
          const nextData = file.status === 'D' ? null : read.data;
          const existing = planned.get(file.path);
          if (!existing) {
            planned.set(file.path, {
              data: nextData,
              owner: source.agentName,
            });
            continue;
          }
          // Identical bytes or both deleted: cleanly deduplicated.
          if (
            (existing.data === null && nextData === null) ||
            (existing.data !== null &&
              nextData !== null &&
              existing.data.equals(nextData))
          ) {
            continue;
          }
          // Both upstreams modified the same text file differently: try clean 3-way merge.
          if (existing.data !== null && nextData !== null) {
            const baseBuf =
              (await this.readGitBlobAtCommit(
                absRoom,
                mainHeadCommit,
                file.path,
                existing.data,
              )) ?? Buffer.alloc(0);
            const merged = await this.tryThreeWayMergeText(
              existing.data,
              baseBuf,
              nextData,
            );
            if (merged !== null) {
              planned.set(file.path, {
                data: merged,
                owner: `${existing.owner}+${source.agentName}`,
              });
              continue;
            }
          }
          await resetClean();
          return {
            baseCommit: mainHeadCommit,
            integratedFrom: [],
            warning: `上游 ${existing.owner} 与 ${source.agentName} 在 ${file.path} 存在冲突改动，已回退到主目录基线`,
          };
        }
        appliedSourceIds.push(source.taskId);
      }

      if (planned.size === 0 || appliedSourceIds.length === 0) {
        return { baseCommit: mainHeadCommit, integratedFrom: [] };
      }

      const appliedPaths: string[] = [];
      for (const [relPath, entry] of planned.entries()) {
        const dest = await assertPathInsideRoot(worktreePath, relPath);
        if (entry.data === null) {
          await rm(dest, { force: true });
        } else {
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, entry.data);
        }
        appliedPaths.push(relPath);
      }

      // Stage ONLY the verified upstream business paths (never synced configs or metadata).
      for (let i = 0; i < appliedPaths.length; i += 80) {
        const chunk = appliedPaths.slice(i, i + 80);
        await execFileAsync(gitBin(), ['add', '-A', '--', ...chunk], {
          cwd: worktreePath,
          timeout: 15_000,
          windowsHide: true,
        });
      }

      // Check if anything actually differs from mainHeadCommit (e.g. if main already has same bytes).
      const hasStaged = await execFileAsync(
        gitBin(),
        ['diff', '--cached', '--quiet'],
        { cwd: worktreePath, timeout: 5_000, windowsHide: true },
      ).then(
        () => false,
        () => true,
      );

      if (!hasStaged) {
        return {
          baseCommit: mainHeadCommit,
          integratedFrom: appliedSourceIds,
        };
      }

      await execFileAsync(
        gitBin(),
        [
          '-c',
          'user.name=Agent Office',
          '-c',
          'user.email=agent-office@local',
          'commit',
          '--no-verify',
          '--no-gpg-sign',
          '-m',
          `agent-office: integrate upstream (${appliedSourceIds.map((id) => id.slice(0, 8)).join(', ')})`,
        ],
        {
          cwd: worktreePath,
          timeout: 15_000,
          windowsHide: true,
        },
      );

      const integratedBase = await this.getHeadCommit(worktreePath);
      if (!integratedBase) {
        await resetClean();
        return {
          baseCommit: mainHeadCommit,
          integratedFrom: [],
          warning: '上游合成提交后无法读取工作树基线，已回退到主目录基线',
        };
      }

      return {
        baseCommit: integratedBase,
        integratedFrom: appliedSourceIds,
      };
    } catch (err) {
      await resetClean();
      return {
        baseCommit: mainHeadCommit,
        integratedFrom: [],
        warning: `自动合成上游工作树失败，已回退到主目录基线：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async readWorktreeMeta(
    worktreePath: string,
  ): Promise<WorktreeMeta | undefined> {
    try {
      const raw = await readFile(join(worktreePath, WT_META_FILENAME), 'utf-8');
      return JSON.parse(raw) as WorktreeMeta;
    } catch {
      return undefined;
    }
  }

  private isInternalSyncedPath(relPath: string): boolean {
    const path = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const norm = process.platform === 'win32' ? path.toLowerCase() : path;
    return (
      norm === (process.platform === 'win32' ? 'agents.md' : 'AGENTS.md') ||
      norm === WT_META_FILENAME ||
      norm.startsWith('.agents/') ||
      norm.startsWith('.codex/') ||
      norm === '.factory/mcp.json' ||
      norm.startsWith('.agent-office/')
    );
  }

  /**
   * Uses `baseCommit` + NUL-delimited (`-z`) git queries so:
   * 1) Changes ALREADY committed by the worker inside its worktree are still detected!
   * 2) Renames (delete + add) and non-ASCII / Chinese / space paths are parsed without escaping bugs.
   */
  async listChangedFiles(worktreePath?: string): Promise<WorktreeDiffFile[]> {
    if (!worktreePath || !existsSync(worktreePath)) return [];
    const meta = await this.readWorktreeMeta(worktreePath);
    const baseRef = isCommitId(meta?.baseCommit)
      ? meta.baseCommit
      : (await this.getHeadCommit(worktreePath)) || 'HEAD';
    return this.changedFiles(worktreePath, baseRef, false);
  }

  /** UI previews are best effort. An incomplete Git query can never authorize a merge. */
  private async changedFiles(
    worktreePath: string,
    baseRef: string,
    strict: boolean,
  ): Promise<WorktreeDiffFile[]> {
    const byPath = new Map<string, string>();

    try {
      // 1. Committed + staged + unstaged tracked changes relative to baseRef
      const { stdout: diffZ } = await execFileAsync(
        gitBin(),
        [
          'diff',
          '--name-status',
          '-z',
          '--no-ext-diff',
          '--no-renames',
          baseRef,
          '--',
        ],
        {
          cwd: worktreePath,
          timeout: 8000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
      );
      const tokens = diffZ.split('\0').filter((t) => t.length > 0);
      // Explicit delete + add pairs also prevent rename detection from hiding
      // changes to a path that happens to cross the managed-config boundary.
      for (let i = 0; i < tokens.length; i += 2) {
        const [status, path] = [tokens[i], tokens[i + 1]];
        if (!path || (strict && !/^[AMD]$/.test(status))) {
          throw new BadRequestException(
            '工作树包含未解决的冲突或不支持的变更类型',
          );
        }
        if (!this.isInternalSyncedPath(path)) byPath.set(path, status);
      }
    } catch (error) {
      if (strict) throw error;
    }

    try {
      // 2. Untracked newly created files
      const { stdout: untrackedZ } = await execFileAsync(
        gitBin(),
        ['ls-files', '--others', '--exclude-standard', '-z'],
        {
          cwd: worktreePath,
          timeout: 6000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
      );
      for (const relPath of untrackedZ.split('\0')) {
        if (!relPath || this.isInternalSyncedPath(relPath)) continue;
        if (byPath.get(relPath) === 'D') {
          // A staged deletion followed by an untracked replacement is an edit.
          byPath.set(relPath, 'M');
        } else if (!byPath.has(relPath)) {
          byPath.set(relPath, 'A');
        }
      }
    } catch (error) {
      if (strict) throw error;
    }

    return Array.from(byPath.entries()).map(([path, status]) => ({
      status,
      path,
    }));
  }

  /** Resume only the exact verified checkout. Never fall back to creating a new branch or the main folder. */
  async reopenWorkerWorkspace(
    room: RoomConfig,
    agent: AgentProfile,
    task: {
      worktreePath?: string;
      worktreeBranch?: string;
      integratedFrom?: string[];
    },
  ): Promise<PreparedWorkspace> {
    if (!task.worktreePath)
      throw new BadRequestException('中断任务的工作树不存在。');
    const { worker } = await this.reviewSource(
      room.folderPath,
      task.worktreePath,
    );
    if (task.worktreeBranch) {
      const { stdout } = await execFileAsync(
        gitBin(),
        ['branch', '--show-current'],
        { cwd: worker, timeout: 5000, windowsHide: true },
      );
      if (stdout.trim() !== task.worktreeBranch)
        throw new BadRequestException(
          '中断任务的工作树已切换分支，请先核对原分支。',
        );
    }
    await this.configSync.syncRoomToDir(room, worker, true, agent.id);
    return {
      isolated: true,
      workingDir: worker,
      worktreePath: worker,
      worktreeBranch: task.worktreeBranch,
      integratedFrom: task.integratedFrom,
    };
  }

  /** Refuse missing metadata, detached copies or nested directories that Git would resolve to a different root. */
  private async reviewSource(roomFolderPath: string, worktreePath: string) {
    const room = await realpath(roomFolderPath);
    const root = await assertPathInsideRoot(room, '.agent-office/worktrees');
    const worker = await assertPathInsideRoot(root, worktreePath);
    if (relative(root, dirname(worker))) {
      throw new BadRequestException('非法的隔离工作区路径');
    }
    const metaPath = await assertPathInsideRoot(worker, WT_META_FILENAME);
    const meta = await readFile(metaPath, 'utf8')
      .then((raw) => JSON.parse(raw) as WorktreeMeta)
      .catch(() => null);
    if (!isCommitId(meta?.baseCommit)) {
      throw new BadRequestException('工作树缺少有效的基线版本');
    }
    const gitRoot = async (cwd: string) => {
      const { stdout } = await execFileAsync(
        gitBin(),
        [
          'rev-parse',
          '--path-format=absolute',
          '--show-toplevel',
          '--git-common-dir',
        ],
        { cwd, timeout: 5000, windowsHide: true },
      );
      const [top, commonDir] = stdout.trimEnd().split(/\r?\n/);
      if (!top || !commonDir || relative(cwd, await realpath(top))) {
        throw new BadRequestException('复查目录不是有效的 Git 工作树根目录');
      }
      return realpath(commonDir);
    };
    // "git diff <commit>" can report an unresolved index entry as an ordinary modification.
    const [mainGit, workerGit, unmerged] = await Promise.all([
      gitRoot(room),
      gitRoot(worker),
      execFileAsync(gitBin(), ['ls-files', '--unmerged', '-z'], {
        cwd: worker,
        timeout: 5000,
        windowsHide: true,
      }),
    ]);
    if (relative(mainGit, workerGit))
      throw new BadRequestException('复查工作树与主目录不属于同一仓库');
    if (unmerged.stdout)
      throw new BadRequestException(
        '工作树包含未解决的 Git 冲突，请先解决冲突',
      );
    const files = await this.changedFiles(worker, meta.baseCommit, true);
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { room, worker, baseCommit: meta.baseCommit, files };
  }

  /** Unlike the preview, only a successful complete scan can yield "no changes". */
  async describeBaseline(roomFolderPath: string, worktreePath: string) {
    const { room, worker, baseCommit } = await this.reviewSource(
      roomFolderPath,
      worktreePath,
    );
    const meta = await this.readWorktreeMeta(worker);
    const { stdout } = await execFileAsync(
      gitBin(),
      [
        '--no-optional-locks',
        'status',
        '--porcelain',
        '--untracked-files=normal',
        '--',
        '.',
        ':(exclude).agent-office',
        ':(exclude).agents',
        ':(exclude).codex',
        ':(exclude).factory',
      ],
      {
        cwd: room,
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const head = await this.getHeadCommit(room);
    const compareHead = meta?.mainHeadCommit ?? baseCommit;
    const integratedNote = meta?.integratedFrom?.length
      ? `（已自动集成 ${meta.integratedFrom.length} 项上游通过复查的改动）`
      : '';
    return (
      '工作树基线 ' +
      baseCommit.slice(0, 12) +
      integratedNote +
      (head !== compareHead ? '，主目录 HEAD 已变化' : '') +
      (stdout.trim() ? '，主目录有未提交内容，工作树未自动包含这些修改' : '') +
      '。仅验证当前工作树。'
    );
  }

  async verifiedChanges(
    roomFolderPath: string,
    worktreePath: string,
  ): Promise<WorktreeDiffFile[]> {
    return (await this.reviewSource(roomFolderPath, worktreePath)).files;
  }

  /** A followed link could change the destination or make two reviewed names refer to one file. */
  private async readReviewFile(root: string, path: string) {
    const resolved = await assertPathInsideRoot(root, path);
    if (relative(resolve(root, path), resolved))
      throw new BadRequestException('复查不支持链接路径：' + path);
    const info = await lstat(resolved).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info && (!info.isFile() || info.nlink !== 1))
      throw new BadRequestException('复查仅支持普通文件：' + path);
    return {
      resolved,
      data: info ? await readFile(resolved) : null,
      executable: !!(info && info.mode & 0o111),
    };
  }

  /**
   * Bind the full binary inputs, not the truncated UI diff. The merge planner
   * consumes exactly the bytes hashed under the lock, never a later source read.
   */
  private async reviewSnapshot(
    roomFolderPath: string,
    worktreePath: string,
    retain: boolean,
  ) {
    const { room, worker, baseCommit, files } = await this.reviewSource(
      roomFolderPath,
      worktreePath,
    );
    if (!files.length)
      throw new BadRequestException('该工作树没有可复查的业务改动');
    const inputs = new Map<string, ReviewFile>();
    const hash = createHash('sha256').update(
      JSON.stringify(['office-review-v1', baseCommit]),
    );
    for (const { path, status } of files) {
      const [src, dest] = await Promise.all([
        this.readReviewFile(worker, path),
        this.readReviewFile(room, path),
      ]);
      if ((status === 'D') !== (src.data === null))
        throw new BadRequestException('工作树内容已改变：' + path);
      if (src.data && src.executable !== dest.executable) {
        throw new BadRequestException(
          '复查合并暂不支持修改文件执行权限：' + path,
        );
      }
      hash.update(
        JSON.stringify([
          path,
          status,
          digest(src.data),
          src.executable,
          digest(dest.data),
          dest.executable,
        ]),
      );
      if (retain)
        inputs.set(path, {
          destPath: dest.resolved,
          workerBuf: src.data,
          mainBuf: dest.data,
        });
    }
    return { fingerprint: hash.digest('hex'), files, baseCommit, inputs };
  }

  /** Stable SHA-256 of the candidate change set, Git baseline and affected main files. */
  async reviewFingerprint(
    roomFolderPath: string,
    worktreePath: string,
  ): Promise<string> {
    return (await this.reviewSnapshot(roomFolderPath, worktreePath, false))
      .fingerprint;
  }

  /** Use the same validated file list for hashing and inspection, without retaining file contents. */
  async reviewCandidate(roomFolderPath: string, worktreePath: string) {
    const { fingerprint, files } = await this.reviewSnapshot(
      roomFolderPath,
      worktreePath,
      false,
    );
    return { fingerprint, paths: files.map((file) => file.path) };
  }

  async summarizeWorktreeChanges(
    worktreePath?: string,
  ): Promise<string | undefined> {
    const files = await this.listChangedFiles(worktreePath);
    if (files.length === 0) return undefined;
    const formatted = files.map((f) => `${f.status} ${f.path}`);
    const preview = formatted.slice(0, 12).join(', ');
    return formatted.length > 12
      ? `变更文件 (${formatted.length}): ${preview} ...`
      : `变更文件 (${formatted.length}): ${preview}`;
  }

  /**
   * Compact best-effort `git diff --stat` relative to the worktree's `baseCommit` (plus untracked
   * file hints), bounded for upstream handoff briefs without loading full patches.
   */
  async getWorktreeDiffStat(
    worktreePath?: string,
    maxLines = 14,
  ): Promise<string | undefined> {
    if (!worktreePath || !existsSync(worktreePath)) return undefined;
    try {
      const meta = await this.readWorktreeMeta(worktreePath);
      const baseRef = isCommitId(meta?.baseCommit) ? meta.baseCommit : 'HEAD';
      const lines: string[] = [];
      try {
        const { stdout } = await execFileAsync(
          gitBin(),
          [
            'diff',
            '--stat=80',
            '--no-ext-diff',
            baseRef,
            '--',
            '.',
            ':(exclude)AGENTS.md',
            `:(exclude)${WT_META_FILENAME}`,
            ':(exclude).agents',
            ':(exclude).codex',
            ':(exclude).factory/mcp.json',
            ':(exclude).agent-office',
          ],
          {
            cwd: worktreePath,
            timeout: 5000,
            maxBuffer: 512 * 1024,
            windowsHide: true,
          },
        );
        for (const raw of stdout.split(/\r?\n/)) {
          const trimmed = raw.trimEnd();
          if (trimmed.trim()) lines.push(trimmed);
        }
      } catch {
        // Ignore git diff failures and fall back to untracked list below
      }
      const files = await this.listChangedFiles(worktreePath);
      const untracked = files.filter(
        (f) =>
          f.status === 'A' &&
          !lines.some((line) => line.includes(f.path.replace(/\\/g, '/'))),
      );
      for (const f of untracked.slice(0, 6)) {
        lines.push(` ${f.path} | (new untracked file)`);
      }
      if (!lines.length) return undefined;
      if (lines.length <= maxLines) return lines.join('\n');
      return [
        ...lines.slice(0, maxLines - 1),
        ` ... (+${lines.length - (maxLines - 1)} lines)`,
      ].join('\n');
    } catch {
      return undefined;
    }
  }

  /**
   * Explicitly discards a worker worktree: removes the directory and deletes its
   * `agent-office/*` branch (resolved from the worktree's HEAD when not passed in), so discarded
   * work does not accumulate as orphan branches. Branches outside that prefix are never deleted.
   * A string third argument is shorthand for `{ branch }`.
   */
  async removeWorktree(
    roomFolderPath: string,
    worktreePath: string,
    optsOrBranch: { deleteBranch?: boolean; branch?: string } | string = {},
  ): Promise<{ removed: boolean; branchDeleted?: boolean }> {
    const opts =
      typeof optsOrBranch === 'string'
        ? { branch: optsOrBranch }
        : optsOrBranch;
    const absRoom = resolve(roomFolderPath);
    const worktreesRoot = join(absRoom, '.agent-office', 'worktrees');
    let absWt: string;
    try {
      absWt = await assertPathInsideRoot(worktreesRoot, worktreePath);
    } catch {
      return { removed: false };
    }
    const deleteBranch = opts.deleteBranch !== false;
    const branch = deleteBranch
      ? (opts.branch ?? (await this.readWorktreeBranch(absWt)))
      : undefined;
    try {
      await execFileAsync(gitBin(), ['worktree', 'remove', '--force', absWt], {
        cwd: absRoom,
        timeout: 10_000,
        windowsHide: true,
      });
    } catch {
      await rm(absWt, { recursive: true, force: true }).catch(() => {});
      await execFileAsync(gitBin(), ['worktree', 'prune'], {
        cwd: absRoom,
        timeout: 5_000,
        windowsHide: true,
      }).catch(() => {});
    }
    if (!branch || !branch.startsWith(MANAGED_BRANCH_PREFIX)) {
      return { removed: true, branchDeleted: false };
    }
    try {
      await execFileAsync(gitBin(), ['branch', '-D', '--', branch], {
        cwd: absRoom,
        timeout: 10_000,
        windowsHide: true,
      });
      return { removed: true, branchDeleted: true };
    } catch {
      return { removed: true, branchDeleted: false };
    }
  }

  private async readWorktreeBranch(
    worktreePath: string,
  ): Promise<string | undefined> {
    if (!existsSync(worktreePath)) return undefined;
    try {
      const { stdout } = await execFileAsync(
        gitBin(),
        ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        { cwd: worktreePath, timeout: 5000, windowsHide: true },
      );
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Drops git's administrative records for worktree directories that no longer exist. */
  async pruneWorktrees(roomFolderPath: string): Promise<void> {
    if (!(await this.isGitRepoWithCommit(roomFolderPath))) return;
    await execFileAsync(gitBin(), ['worktree', 'prune'], {
      cwd: resolve(roomFolderPath),
      timeout: 10_000,
      windowsHide: true,
    }).catch(() => undefined);
  }

  /**
   * True when no changed file in the worktree was modified after `sinceMs` (e.g. the merge time),
   * i.e. the worktree holds nothing beyond what was already merged. Unknown state returns false.
   */
  async isWorktreeUnchangedSince(
    worktreePath: string,
    sinceMs: number,
  ): Promise<boolean> {
    if (!existsSync(worktreePath) || !Number.isFinite(sinceMs)) return false;
    try {
      for (const file of await this.listChangedFiles(worktreePath)) {
        const abs = await assertPathInsideRoot(worktreePath, file.path);
        if (!existsSync(abs)) continue;
        if ((await stat(abs)).mtimeMs > sinceMs + 1000) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async getWorktreeDiff(
    taskId: string,
    worktreePath?: string,
    worktreeBranch?: string,
  ): Promise<WorktreeDiffResult> {
    if (!worktreePath || !existsSync(worktreePath)) {
      return {
        taskId,
        worktreePath,
        worktreeBranch,
        files: [],
        diffText: '当前任务未使用独立 Git 分支或分支目录已被清理。',
      };
    }

    const files = await this.listChangedFiles(worktreePath);
    if (files.length === 0) {
      return {
        taskId,
        worktreePath,
        worktreeBranch,
        files: [],
        diffText: '该分支暂无业务代码改动。',
      };
    }

    const meta = await this.readWorktreeMeta(worktreePath);
    const baseRef = isCommitId(meta?.baseCommit) ? meta.baseCommit : 'HEAD';

    let diffChunks: string;
    try {
      const { stdout } = await execFileAsync(
        gitBin(),
        [
          'diff',
          '--no-ext-diff',
          baseRef,
          '--',
          '.',
          ':(exclude)AGENTS.md',
          `:(exclude)${WT_META_FILENAME}`,
          ':(exclude).agents',
          ':(exclude).codex',
          ':(exclude).factory/mcp.json',
          ':(exclude).agent-office',
        ],
        {
          cwd: worktreePath,
          timeout: 8000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
      );
      diffChunks = stdout.trim();
    } catch {
      diffChunks = '';
    }

    // Append preview for untracked newly created files not yet committed
    const untrackedSnippets: string[] = [];
    for (const item of files.filter((f) => f.status === 'A').slice(0, 8)) {
      if (diffChunks.includes(`b/${item.path.replace(/\\/g, '/')}`)) {
        continue;
      }
      try {
        const abs = await assertPathInsideRoot(worktreePath, item.path);
        const preview = await readBoundedTextFile(abs, UNTRACKED_PREVIEW_BYTES);
        if (preview.content.includes('\u0000')) {
          untrackedSnippets.push(`+++ 新建二进制或不可读文件: ${item.path}`);
          continue;
        }
        untrackedSnippets.push(
          `+++ 新建文件: ${item.path}\n${preview.content}`,
        );
      } catch {
        untrackedSnippets.push(`+++ 新建二进制或不可读文件: ${item.path}`);
      }
    }

    const fullDiff = [diffChunks, ...untrackedSnippets]
      .filter(Boolean)
      .join('\n\n');
    return {
      taskId,
      worktreePath,
      worktreeBranch,
      files,
      diffText:
        fullDiff.length > 48_000
          ? `${fullDiff.slice(0, 48_000)}\n\n...(Diff 超过 48KB 已截断)`
          : fullDiff || '检测到变更文件，但无可展示文本差异。',
    };
  }

  private async readGitBlobAtCommit(
    repoDir: string,
    commitSha: string | undefined,
    relPath: string,
    mainBuf?: Buffer | null,
  ): Promise<Buffer | null> {
    if (!isCommitId(commitSha)) return null;
    const gitRel = relPath.replace(/\\/g, '/');
    // A clean Windows checkout can contain CRLF even if the Git blob has LF.
    // Ask Git to apply the configured checkout rules only for CRLF text.
    const format =
      mainBuf?.includes('\r\n') && !mainBuf.includes(0) ? '--filters' : 'blob';
    try {
      const { stdout } = await execFileAsync(
        gitBin(),
        ['cat-file', format, `${commitSha}:${gitRel}`],
        {
          cwd: repoDir,
          encoding: 'buffer',
          maxBuffer: 10 * 1024 * 1024,
          timeout: 5000,
          windowsHide: true,
        },
      );
      return stdout;
    } catch {
      return null;
    }
  }

  private async tryThreeWayMergeText(
    mainBuf: Buffer,
    baseBuf: Buffer,
    workerBuf: Buffer,
  ): Promise<Buffer | null> {
    // Skip binary buffers containing NUL bytes
    if (mainBuf.includes(0) || baseBuf.includes(0) || workerBuf.includes(0)) {
      return null;
    }
    const scratchDir = join(tmpdir(), `ao-merge-${randomUUID().slice(0, 8)}`);
    await mkdir(scratchDir, { recursive: true });
    const mainTmp = join(scratchDir, 'main');
    const baseTmp = join(scratchDir, 'base');
    const workerTmp = join(scratchDir, 'worker');
    try {
      await Promise.all([
        writeFile(mainTmp, mainBuf),
        writeFile(baseTmp, baseBuf),
        writeFile(workerTmp, workerBuf),
      ]);
      const { stdout } = await execFileAsync(
        gitBin(),
        ['merge-file', '-p', mainTmp, baseTmp, workerTmp],
        {
          encoding: 'buffer',
          maxBuffer: 10 * 1024 * 1024,
          timeout: 5000,
          windowsHide: true,
        },
      );
      return stdout;
    } catch {
      // Non-zero exit code indicates overlapping merge conflicts
      return null;
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Conflict-aware, atomic-rollback merge from an isolated worker worktree onto the main workspace:
   * 1) Compares main workspace files against the worktree's `baseCommit` before touching any file.
   * 2) Automatically performs 3-way `git merge-file` if both main and worker edited different regions;
   *    rejects merged bytes differing from the reviewed candidate if a fingerprint is supplied.
   * 3) Snapshots every touched main file into `.agent-office/backups/merges/<taskId>/` so partial
   *    I/O errors auto-rollback and users can manually undo a merge at any time. A repeated merge of
   *    the same task first archives the previous snapshot under `history/<timestamp>/` instead of
   *    deleting it; the top-level snapshot is always the latest merge.
   */
  async applyWorktreeChangesToMain(
    roomFolderPath: string,
    worktreePath?: string,
    taskId = 'manual',
    expectedFingerprint?: string,
  ): Promise<WorktreeMergeResult> {
    if (!worktreePath || !existsSync(worktreePath)) {
      return {
        merged: false,
        appliedFiles: [],
        message: '未找到可用的隔离工作区目录',
      };
    }

    const absRoom = await realpath(roomFolderPath);
    const worktreesRoot = join(absRoom, '.agent-office', 'worktrees');
    let absWt: string;
    try {
      absWt = await assertPathInsideRoot(worktreesRoot, worktreePath);
    } catch {
      return {
        merged: false,
        appliedFiles: [],
        message: '非法的隔离工作区路径',
      };
    }

    const mergeLockKey = join(absRoom, '.agent-office', '.merge.lock');
    return withFileLock(mergeLockKey, async () => {
      const reviewed =
        expectedFingerprint !== undefined
          ? await this.reviewSnapshot(absRoom, absWt, true).catch(() => null)
          : undefined;
      if (reviewed === null || reviewed?.fingerprint !== expectedFingerprint)
        return reviewInvalid();
      const files = reviewed?.files ?? (await this.listChangedFiles(absWt));
      if (files.length === 0) {
        return {
          merged: false,
          appliedFiles: [],
          message: '该分支没有需要合并的业务文件改动',
        };
      }

      const baseCommit =
        reviewed?.baseCommit ??
        (await this.readWorktreeMeta(absWt))?.baseCommit;

      type PlannedOp =
        | {
            kind: 'write';
            relPath: string;
            destPath: string;
            data: Buffer;
            label: string;
          }
        | { kind: 'delete'; relPath: string; destPath: string; label: string };

      const plannedOps: PlannedOp[] = [];
      const conflicts: string[] = [];

      for (const item of files) {
        const input = reviewed?.inputs.get(item.path);
        if (reviewed && !input) return reviewInvalid();
        const destPath =
          input?.destPath ?? (await assertPathInsideRoot(absRoom, item.path));

        const baseBuf = await this.readGitBlobAtCommit(
          absRoom,
          baseCommit,
          item.path,
          input?.mainBuf,
        );
        // In reviewed mode a failed baseline lookup must never masquerade as an added file.
        if (reviewed && (baseBuf === null) !== (item.status === 'A'))
          return reviewInvalid();
        const mainBuf = input
          ? input.mainBuf
          : existsSync(destPath)
            ? await readFile(destPath)
            : null;
        const mainExists = mainBuf !== null;
        const workerBuf = input
          ? input.workerBuf
          : item.status === 'D'
            ? null
            : await readFile(await assertPathInsideRoot(absWt, item.path));
        const workerExists = workerBuf !== null;

        const mainUnchangedSinceBase =
          baseCommit !== undefined
            ? (baseBuf === null && mainBuf === null) ||
              (baseBuf !== null && mainBuf !== null && baseBuf.equals(mainBuf))
            : false;

        if (!workerExists) {
          // Worker deleted file
          if (!mainExists) continue;
          if (mainUnchangedSinceBase || baseCommit === undefined) {
            plannedOps.push({
              kind: 'delete',
              relPath: item.path,
              destPath,
              label: `D ${item.path}`,
            });
          } else {
            conflicts.push(`${item.path} (专员删除 vs 主目录已修改)`);
          }
          continue;
        }

        // Worker created or modified file
        if (mainBuf && mainBuf.equals(workerBuf!)) {
          continue; // Already identical
        }

        if (!mainExists && baseBuf !== null) {
          conflicts.push(item.path + ' (main deleted, worker modified)');
          continue;
        }
        if (!mainExists || mainUnchangedSinceBase) {
          plannedOps.push({
            kind: 'write',
            relPath: item.path,
            destPath,
            data: workerBuf!,
            label: `${!mainExists ? 'A' : 'M'} ${item.path}`,
          });
          continue;
        }

        // Both main and worker modified (or created) differently -> attempt 3-way merge
        const mergedBuf = await this.tryThreeWayMergeText(
          mainBuf!,
          baseBuf ?? Buffer.alloc(0),
          workerBuf!,
        );
        if (mergedBuf !== null && reviewed && !mergedBuf.equals(workerBuf!)) {
          return {
            merged: false,
            appliedFiles: [],
            conflicts: [item.path],
            message:
              '自动合并会改变已复查的内容，请先将主目录改动同步到工作树并重新复查：' +
              item.path,
          };
        }
        if (mergedBuf !== null) {
          plannedOps.push({
            kind: 'write',
            relPath: item.path,
            destPath,
            data: mergedBuf,
            label: `3M ${item.path}`,
          });
        } else {
          conflicts.push(item.path);
        }
      }

      if (conflicts.length > 0) {
        return {
          merged: false,
          appliedFiles: [],
          conflicts,
          message: `检测到冲突文件（主目录与专员同时修改了同一区域）：${conflicts.join(', ')}。已中止合并以保护主目录代码。`,
        };
      }

      // Refuse stale additions/deletions and byte changes while Git planned
      // the merge, including a plan that initially needed no writes.
      if (
        reviewed &&
        (await this.reviewFingerprint(absRoom, absWt).catch(() => null)) !==
          expectedFingerprint
      ) {
        return reviewInvalid();
      }

      if (plannedOps.length === 0) {
        return {
          merged: true,
          appliedFiles: [],
          message: '主目录已包含该分支全部相同改动，无需重复写入',
        };
      }

      // Create rollback snapshot before applying any file operations
      const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '') || 'manual';
      const backupPath = this.mergeBackupDir(absRoom, safeTask);
      const backupDir = await assertPathInsideRoot(absRoom, backupPath);
      if (relative(backupPath, backupDir))
        throw new BadRequestException('备份目录不支持链接路径');
      await this.archiveLatestMergeBackup(backupDir);
      await mkdir(join(backupDir, 'files'), { recursive: true });

      const manifest: MergeBackupManifest = {
        taskId: safeTask,
        mergedAt: new Date().toISOString(),
        entries: [],
      };

      for (let idx = 0; idx < plannedOps.length; idx += 1) {
        const op = plannedOps[idx];
        const input = reviewed?.inputs.get(op.relPath);
        const existedBefore = input
          ? input.mainBuf !== null
          : existsSync(op.destPath);
        let backupFile: string | undefined;
        if (existedBefore) {
          backupFile = `file-${idx}.bak`;
          const target = join(backupDir, 'files', backupFile);
          if (input?.mainBuf) await writeFile(target, input.mainBuf);
          else await copyFile(op.destPath, target);
        }
        manifest.entries.push({
          relPath: op.relPath,
          existedBefore,
          backupFile,
          afterHash: op.kind === 'write' ? digest(op.data) : null,
        });
      }
      await atomicWriteFile(
        join(backupDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2),
      );

      // Apply all operations; auto-rollback from manifest if any write fails midway.
      let started = 0;
      try {
        for (const op of plannedOps) {
          const input = reviewed?.inputs.get(op.relPath);
          if (input) {
            const main = await this.readReviewFile(absRoom, op.relPath);
            if (digest(main.data) !== digest(input.mainBuf)) {
              throw new Error(
                '合并期间主目录文件被修改，请重新复查：' + op.relPath,
              );
            }
          }
          started++;
          if (op.kind === 'delete') {
            await rm(op.destPath, { force: true });
          } else {
            await mkdir(dirname(op.destPath), { recursive: true });
            await writeFile(op.destPath, op.data);
          }
        }
      } catch (err) {
        await this.restoreFromManifest(absRoom, backupDir, {
          ...manifest,
          entries: manifest.entries.slice(0, started),
        }).catch(() => {});
        await this.dropLatestMergeBackup(backupDir).catch(() => {});
        throw new BadRequestException(
          `合并写入中断，已自动回滚全部文件：${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const appliedFiles = plannedOps.map((o) => o.label);
      return {
        merged: true,
        appliedFiles,
        canRollback: true,
        message: `已安全合并 ${appliedFiles.length} 个变更文件到主目录（已自动备份原文件，支持一键回滚）`,
      };
    });
  }

  private mergeBackupDir(absRoom: string, safeTask: string): string {
    return join(absRoom, '.agent-office', 'backups', 'merges', safeTask);
  }

  /** Moves the current top-level snapshot (if any) into `history/<mergedAt>-<rand>/`. */
  private async archiveLatestMergeBackup(backupDir: string): Promise<void> {
    const manifestPath = join(backupDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      // A stray files/ directory without manifest cannot be rolled back; discard it.
      await rm(join(backupDir, 'files'), {
        recursive: true,
        force: true,
      }).catch(() => {});
      return;
    }
    let mergedAt = new Date().toISOString();
    try {
      const parsed = JSON.parse(
        await readFile(manifestPath, 'utf-8'),
      ) as Partial<MergeBackupManifest>;
      if (typeof parsed.mergedAt === 'string') mergedAt = parsed.mergedAt;
    } catch {
      // Keep the archive even if the manifest is unreadable
    }
    const stamp = `${mergedAt.replace(/[^0-9TZ]/g, '')}-${randomUUID().slice(0, 8)}`;
    const archiveDir = join(backupDir, 'history', stamp);
    await mkdir(archiveDir, { recursive: true });
    if (existsSync(join(backupDir, 'files'))) {
      await rename(join(backupDir, 'files'), join(archiveDir, 'files'));
    }
    await rename(manifestPath, join(archiveDir, 'manifest.json'));
  }

  /**
   * Removes the top-level snapshot and promotes the newest archived one, so after undoing merge N
   * the snapshot of merge N-1 becomes rollback-able again. Removes the task dir once empty.
   */
  private async dropLatestMergeBackup(backupDir: string): Promise<void> {
    await rm(join(backupDir, 'manifest.json'), { force: true });
    await rm(join(backupDir, 'files'), { recursive: true, force: true });
    const historyDir = join(backupDir, 'history');
    const archived = existsSync(historyDir)
      ? (await readdir(historyDir, { withFileTypes: true }))
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
      : [];
    const newest = archived.pop();
    if (newest) {
      const src = join(historyDir, newest);
      if (existsSync(join(src, 'files'))) {
        await rename(join(src, 'files'), join(backupDir, 'files'));
      }
      if (existsSync(join(src, 'manifest.json'))) {
        await rename(
          join(src, 'manifest.json'),
          join(backupDir, 'manifest.json'),
        );
      }
      await rm(src, { recursive: true, force: true });
    }
    if (archived.length === 0) {
      await rm(historyDir, { recursive: true, force: true });
      if (!newest) await rm(backupDir, { recursive: true, force: true });
    }
  }

  private async restoreFromManifest(
    absRoom: string,
    backupDir: string,
    manifest: MergeBackupManifest,
  ): Promise<string[]> {
    const restored: string[] = [];
    for (const entry of manifest.entries) {
      const destPath = await assertPathInsideRoot(absRoom, entry.relPath);
      if (entry.existedBefore && entry.backupFile) {
        await mkdir(dirname(destPath), { recursive: true });
        await copyFile(join(backupDir, 'files', entry.backupFile), destPath);
        restored.push(`恢复 ${entry.relPath}`);
      } else if (!entry.existedBefore) {
        await rm(destPath, { force: true });
        restored.push(`移除新增 ${entry.relPath}`);
      }
    }
    return restored;
  }

  async rollbackWorktreeMerge(
    roomFolderPath: string,
    taskId: string,
  ): Promise<{
    rolledBack: boolean;
    restoredFiles: string[];
    message: string;
  }> {
    const absRoom = resolve(roomFolderPath);
    const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '') || 'manual';
    const backupDir = this.mergeBackupDir(absRoom, safeTask);
    const manifestPath = join(backupDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      return {
        rolledBack: false,
        restoredFiles: [],
        message: '未找到该任务的合并备份快照',
      };
    }

    const mergeLockKey = join(absRoom, '.agent-office', '.merge.lock');
    return withFileLock(mergeLockKey, async () => {
      const raw = await readFile(manifestPath, 'utf-8');
      const manifest = JSON.parse(raw) as MergeBackupManifest;
      // Validate every destination before restoring any file. Legacy backups fail closed.
      for (const entry of manifest.entries) {
        const dest = await assertPathInsideRoot(absRoom, entry.relPath);
        const actual = existsSync(dest)
          ? createHash('sha256')
              .update(await readFile(dest))
              .digest('hex')
          : null;
        if (entry.afterHash === undefined || actual !== entry.afterHash) {
          return {
            rolledBack: false,
            restoredFiles: [],
            message:
              'Rollback conflict: ' + entry.relPath + ' changed after merge',
          };
        }
      }
      const restoredFiles = await this.restoreFromManifest(
        absRoom,
        backupDir,
        manifest,
      );
      await this.dropLatestMergeBackup(backupDir).catch(() => {});
      return {
        rolledBack: true,
        restoredFiles,
        message: `已回滚 ${restoredFiles.length} 个文件至合并前状态`,
      };
    });
  }
}
