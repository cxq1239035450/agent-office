import { randomUUID } from 'node:crypto';
import type {
  RoomConfig,
  TaskRecord,
  WorktreeMergeResult,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { StateStoreService } from '../store/state-store.service';
import { isTerminalTaskStatus } from './task-status';
import type { WorktreeService } from './worktree.service';

/**
 * Applies / undoes a finished task's worktree changes on the room folder and keeps the task's
 * `mergedAt` + summary marker in sync. Merging is refused while the task can still write to its
 * worktree, so a merge never captures a half-written change set.
 */
export class WorktreeMergeFacade {
  constructor(
    private readonly gateway: OfficeGateway,
    private readonly stateStore: StateStoreService,
    private readonly worktreeService: WorktreeService,
  ) {}

  async merge(
    room: RoomConfig,
    task: TaskRecord,
    expectedFingerprint?: string,
  ): Promise<WorktreeMergeResult> {
    if (!isTerminalTaskStatus(task.status)) {
      return {
        merged: false,
        appliedFiles: [],
        message: `任务仍在执行中（${task.status}），请等待任务结束后再合并`,
      };
    }
    const res = await this.worktreeService.applyWorktreeChangesToMain(
      room.folderPath,
      task.worktreePath,
      task.id,
      expectedFingerprint,
    );
    if (res.merged && res.appliedFiles.length > 0) {
      const mergedAt = new Date().toISOString();
      const nextSummary = [
        task.summary,
        `[已合并至主目录: ${res.appliedFiles.slice(0, 6).join(', ')}]`,
      ]
        .filter(Boolean)
        .join('\n');
      this.stateStore.updateTask(task.id, { mergedAt, summary: nextSummary });
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: mergedAt,
        roomId: room.id,
        agentId: task.agentId,
        provider: task.provider,
        taskId: task.id,
        status: 'idle',
        bubbleText: `已合并 ${res.appliedFiles.length} 个改动文件至主目录`,
      });
    }
    return res;
  }

  async rollback(
    room: RoomConfig,
    task: TaskRecord,
  ): Promise<{
    rolledBack: boolean;
    restoredFiles: string[];
    message: string;
  }> {
    const res = await this.worktreeService.rollbackWorktreeMerge(
      room.folderPath,
      task.id,
    );
    if (res.rolledBack) {
      const cleanedSummary = (task.summary ?? '')
        .replace(/\n?\[已合并至主目录:[^\]]*\]/g, '')
        .trim();
      this.stateStore.updateTask(task.id, {
        mergedAt: undefined,
        review: task.review && {
          ...task.review,
          status: 'stale',
          decisionBy: 'user',
          updatedAt: new Date().toISOString(),
          issues: ['该合并已回滚，如需重新合并请先复查。'],
        },
        summary: cleanedSummary || task.summary,
      });
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: task.agentId,
        provider: task.provider,
        taskId: task.id,
        status: 'idle',
        bubbleText: res.message,
      });
    }
    return res;
  }
}
