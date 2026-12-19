import type { StateStoreService } from '../store/state-store.service';
import { isTerminalTaskStatus } from './task-status';
import type { WorktreeService } from './worktree.service';

/** Merged worktrees are kept this long after their merge for inspection and re-merge. */
export const MERGED_WORKTREE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_SWEEP_DELAY_MS = 30_000;

/**
 * Conservative background cleanup of worker worktrees. A worktree is removed (with its
 * `agent-office/*` branch) only when ALL of these hold:
 * - every task that ever ran in it is terminal,
 * - the newest of those tasks was merged more than `MERGED_WORKTREE_RETENTION_MS` ago,
 * - no changed file in it was modified after that merge (nothing unmerged left behind).
 * Each registered room also gets `git worktree prune` for directories deleted by hand.
 */
export class WorktreeJanitor {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<number>;

  constructor(
    private readonly stateStore: StateStoreService,
    private readonly worktreeService: WorktreeService,
    private readonly retentionMs = MERGED_WORKTREE_RETENTION_MS,
  ) {}

  start(): void {
    if (this.timer) return;
    const schedule = (delayMs: number) => {
      this.timer = setTimeout(() => {
        void this.sweep()
          .catch(() => 0)
          .finally(() => {
            if (this.timer) schedule(SWEEP_INTERVAL_MS);
          });
      }, delayMs);
      this.timer.unref?.();
    };
    schedule(FIRST_SWEEP_DELAY_MS);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Runs one sweep (concurrent callers share it) and resolves with the number of removed worktrees. */
  sweep(nowMs = Date.now()): Promise<number> {
    if (!this.running) {
      this.running = this.sweepOnce(nowMs).finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async sweepOnce(nowMs: number): Promise<number> {
    const rooms = this.stateStore.listRegisteredRooms();
    const folderByRoom = new Map(
      rooms.map((r) => [r.roomId, r.folderPath] as const),
    );
    for (const room of rooms) {
      await this.worktreeService
        .pruneWorktrees(room.folderPath)
        .catch(() => undefined);
    }

    const cutoffIso = new Date(nowMs - this.retentionMs).toISOString();
    const candidates = new Map<string, string>();
    for (const task of this.stateStore.listMergedWorktreeTasks(cutoffIso)) {
      const folder = folderByRoom.get(task.roomId);
      if (folder && task.worktreePath)
        candidates.set(task.worktreePath, folder);
    }

    let removed = 0;
    for (const [worktreePath, folder] of candidates) {
      const history = this.stateStore.listTasksByWorktreePath(worktreePath);
      const newest = history[0];
      if (!newest?.mergedAt || newest.mergedAt >= cutoffIso) continue;
      if (!history.every((t) => isTerminalTaskStatus(t.status))) continue;
      const mergedAtMs = Date.parse(newest.mergedAt);
      if (
        !(await this.worktreeService.isWorktreeUnchangedSince(
          worktreePath,
          mergedAtMs,
        ))
      ) {
        continue;
      }
      const res = await this.worktreeService
        .removeWorktree(folder, worktreePath, { branch: newest.worktreeBranch })
        .catch(() => ({ removed: false }));
      if (res.removed) removed += 1;
    }
    return removed;
  }
}
