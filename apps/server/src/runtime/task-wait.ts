import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  RoomConfig,
  TaskRecord,
  WaitForTasksRequest,
  WaitForTasksResult,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { StateStoreService } from '../store/state-store.service';
import {
  listTeamAssignments,
  type FanInBarrierCoordinator,
} from './fan-in-barrier';
import {
  isTerminalTaskStatus,
  TERMINAL_SETTLEMENT,
  type TaskSettlement,
} from './task-status';
import { parseDeliveryReport } from './team-brief';
import type { WatchdogService } from './watchdog.service';

function formatWaitResult(
  records: TaskRecord[],
  timedOut: boolean,
  settlement: TaskSettlement,
): WaitForTasksResult {
  const tasks = records.map((original) => {
    const t = settlement.latest(original);
    const parsed = parseDeliveryReport(t.report ?? t.summary);
    return {
      id: original.id,
      effectiveTaskId: t.id,
      review: t.review,
      agentId: t.agentId,
      agentName: t.agentName,
      status: t.status,
      // The report already covers the summary; sending both only costs the lead tokens.
      ...(t.report ? { report: t.report } : { summary: t.summary }),
      ...(parsed?.conclusion ? { conclusion: parsed.conclusion } : {}),
      ...(t.changedFiles?.length ? { changedFiles: t.changedFiles } : {}),
      ...(t.integratedFrom?.length ? { integratedFrom: t.integratedFrom } : {}),
      ...(original.dependsOn?.length ? { dependsOn: original.dependsOn } : {}),
      ...(original.handoff ? { handoff: original.handoff } : {}),
      error: t.error,
      ...(t.engineFailure ? { engineFailure: t.engineFailure } : {}),
      worktreeBranch: t.worktreeBranch,
      ...(t.mergedAt ? { mergedAt: t.mergedAt } : {}),
      logPath: t.logPath,
      completedAt: t.completedAt,
    };
  });
  const pendingTaskIds = records
    .filter((t) => !settlement.settled(t))
    .map((t) => t.id);
  const completedCount = records.length - pendingTaskIds.length;
  return {
    allCompleted: completedCount === tasks.length,
    timedOut,
    total: tasks.length,
    completedCount,
    pendingCount: pendingTaskIds.length,
    tasks,
    pendingTaskIds,
  };
}

/**
 * Event-driven Fork-Join barrier behind `wait_for_tasks`. Waiters subscribe to store state changes
 * (no polling) and re-read their targets with one batched query per change. Active waits are
 * tracked so room teardown and shutdown can release them immediately.
 */
export class TaskWaitCoordinator {
  private readonly activeWaits = new Map<
    symbol,
    { roomId: string; release: () => void }
  >();

  constructor(
    private readonly gateway: OfficeGateway,
    private readonly stateStore: StateStoreService,
    private readonly watchdog: WatchdogService,
    private readonly barriers: FanInBarrierCoordinator,
    private readonly settlement: TaskSettlement = TERMINAL_SETTLEMENT,
  ) {}

  /** Releases every in-flight wait of a room; callers get the current (partial) result. */
  releaseRoom(roomId: string): void {
    for (const wait of Array.from(this.activeWaits.values())) {
      if (wait.roomId === roomId) wait.release();
    }
  }

  releaseAll(): void {
    for (const wait of Array.from(this.activeWaits.values())) wait.release();
  }

  async waitForTasks(
    room: RoomConfig,
    params: WaitForTasksRequest,
  ): Promise<WaitForTasksResult> {
    const lead = room.agents.find((a) => a.id === room.leadAgentId);
    const activeLeadTasks = this.stateStore
      .listRoomTasks(room.id, 25)
      .filter(
        (t) =>
          t.agentId === room.leadAgentId &&
          (t.status === 'running' || t.status === 'waiting_approval'),
      );
    // Guessing between concurrent lead turns would attach the wait to the wrong one.
    const resolvedWaiterTaskId =
      params.waiterTaskId &&
      this.stateStore.getTask(params.waiterTaskId)?.roomId === room.id
        ? params.waiterTaskId
        : activeLeadTasks.length === 1
          ? activeLeadTasks[0].id
          : undefined;
    const returnOnAny = params.returnWhen === 'any';
    // A specialist waiting for a colleague's answer must not move the lead's status bubble.
    const waiterOwner = resolvedWaiterTaskId
      ? this.stateStore.getTask(resolvedWaiterTaskId)?.agentId
      : undefined;
    const leadAgent =
      waiterOwner && waiterOwner !== room.leadAgentId ? undefined : lead;

    let targetIds: string[] = [];
    if (params.taskIds && params.taskIds.length > 0) {
      const deduped = Array.from(
        new Set(params.taskIds.map((id) => id.trim()).filter(Boolean)),
      );
      const found = new Map(
        this.stateStore.getTasksByIds(deduped).map((t) => [t.id, t] as const),
      );
      for (const id of deduped) {
        const task = found.get(id);
        if (task?.roomId !== room.id) {
          throw new NotFoundException(
            `Task ${id} not found in room ${room.id}`,
          );
        }
        if (id === resolvedWaiterTaskId && !isTerminalTaskStatus(task.status)) {
          throw new BadRequestException(
            '不能等待当前任务自身，请使用派单返回的专员任务 ID。',
          );
        }
      }
      targetIds = deduped;
    } else if (resolvedWaiterTaskId) {
      targetIds = listTeamAssignments(
        this.stateStore,
        room.id,
        resolvedWaiterTaskId,
      ).map((t) => t.id);
    }

    if (targetIds.length === 0)
      return formatWaitResult([], false, this.settlement);

    const readTargets = (): { targets: TaskRecord[]; waiter?: TaskRecord } => {
      // Work a target handed to a colleague is part of the same result, so the wait follows it.
      for (const id of [...targetIds])
        for (const child of this.stateStore.listChildTasks(room.id, id))
          if (child.peer?.kind === 'handoff' && !targetIds.includes(child.id))
            targetIds.push(child.id);
      const records = this.stateStore.getTasksByIds(
        resolvedWaiterTaskId ? [...targetIds, resolvedWaiterTaskId] : targetIds,
      );
      const byId = new Map(records.map((t) => [t.id, t] as const));
      return {
        targets: targetIds
          .map((id) => byId.get(id))
          .filter((t): t is TaskRecord => Boolean(t)),
        waiter: resolvedWaiterTaskId
          ? byId.get(resolvedWaiterTaskId)
          : undefined,
      };
    };

    const initial = readTargets();
    const seenTerminal = new Set<string>(
      initial.targets
        .filter((t) => this.settlement.settled(t))
        .map((t) => t.id),
    );

    if (
      returnOnAny &&
      seenTerminal.size > 0 &&
      seenTerminal.size < targetIds.length
    ) {
      this.barriers.markDelivered(seenTerminal);
      return formatWaitResult(initial.targets, false, this.settlement);
    }

    if (seenTerminal.size >= targetIds.length) {
      this.barriers.markDelivered(seenTerminal);
      if (leadAgent) {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          roomId: room.id,
          agentId: leadAgent.id,
          provider: leadAgent.provider,
          taskId: resolvedWaiterTaskId,
          status: 'thinking',
          bubbleText: `已收齐全部汇报 (${targetIds.length}/${targetIds.length})，继续汇总…`,
        });
      }
      return formatWaitResult(initial.targets, false, this.settlement);
    }

    const safeTimeoutMs = Number.isFinite(params.timeoutMs)
      ? Math.min(
          1_800_000,
          Math.max(1_000, Math.floor(Number(params.timeoutMs))),
        )
      : 900_000;

    if (resolvedWaiterTaskId) {
      this.watchdog.setChildrenWaitPause(resolvedWaiterTaskId, true);
      if (initial.waiter?.logPath) {
        void this.stateStore
          .appendTaskSpillLog(
            initial.waiter.logPath,
            `[Barrier] 主管进入挂起等待状态 (${seenTerminal.size}/${targetIds.length})，等待子任务完成通知: ${targetIds.join(', ')}\n`,
            'stdout',
          )
          .catch(() => {});
      }
    }

    if (leadAgent) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: leadAgent.id,
        provider: leadAgent.provider,
        taskId: resolvedWaiterTaskId,
        status: 'delegating',
        bubbleText: `等待团队回执 (${seenTerminal.size}/${targetIds.length})…`,
      });
    }

    const waitKey = Symbol('wait');
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const timedOut = await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (didTimeout: boolean) => {
          if (settled) return;
          settled = true;
          resolve(didTimeout);
        };
        this.activeWaits.set(waitKey, {
          roomId: room.id,
          release: () => finish(false),
        });

        const checkProgress = () => {
          if (settled) return;
          const current = readTargets();
          if (current.waiter && isTerminalTaskStatus(current.waiter.status)) {
            finish(false);
            return;
          }

          const newlyDone = current.targets.filter(
            (t) => this.settlement.settled(t) && !seenTerminal.has(t.id),
          );
          if (newlyDone.length === 0) return;

          for (const doneTask of newlyDone) {
            seenTerminal.add(doneTask.id);
            if (current.waiter?.logPath) {
              void this.stateStore
                .appendTaskSpillLog(
                  current.waiter.logPath,
                  `[Barrier] 收到 ${doneTask.agentName} (${doneTask.id}) 完成通知 (${seenTerminal.size}/${targetIds.length}) -> ${doneTask.status}\n`,
                  'stdout',
                )
                .catch(() => {});
            }
          }

          if (seenTerminal.size >= targetIds.length || returnOnAny) {
            finish(false);
            return;
          }

          if (leadAgent) {
            const lastDone = newlyDone[newlyDone.length - 1];
            const remaining = targetIds.length - seenTerminal.size;
            this.gateway.broadcast({
              id: randomUUID(),
              timestamp: new Date().toISOString(),
              roomId: room.id,
              agentId: leadAgent.id,
              provider: leadAgent.provider,
              taskId: resolvedWaiterTaskId,
              status: 'delegating',
              bubbleText: `已收到${lastDone.agentName}汇报 (${seenTerminal.size}/${targetIds.length})，等待其余 ${remaining} 人…`,
            });
          }
        };

        unsubscribe = this.stateStore.onStateChange(checkProgress);
        timer = setTimeout(() => finish(true), safeTimeoutMs);
        // Re-check immediately in case a worker finished right during subscription setup
        checkProgress();
      });

      const finalState = readTargets();
      const finalRecords = finalState.targets;
      const waiterAlive =
        !finalState.waiter || !isTerminalTaskStatus(finalState.waiter.status);
      const completedIds = finalRecords
        .filter((t) => this.settlement.settled(t))
        .map((t) => t.id);

      // Mark every settled child delivered as soon as a live waiter receives its receipt
      // (including partial timeout returns) so Fan-In never fires a duplicate Lead wake-up.
      if (waiterAlive && completedIds.length > 0) {
        this.barriers.markDelivered(completedIds);
      }
      if (!timedOut && completedIds.length === targetIds.length && leadAgent) {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          roomId: room.id,
          agentId: leadAgent.id,
          provider: leadAgent.provider,
          taskId: resolvedWaiterTaskId,
          status: 'thinking',
          bubbleText: `已收齐全部汇报 (${targetIds.length}/${targetIds.length})，已唤醒，正在汇总…`,
        });
      }

      return formatWaitResult(finalRecords, timedOut, this.settlement);
    } finally {
      this.activeWaits.delete(waitKey);
      unsubscribe?.();
      if (timer) clearTimeout(timer);
      if (resolvedWaiterTaskId) {
        this.watchdog.setChildrenWaitPause(resolvedWaiterTaskId, false);
        this.watchdog.heartbeat(resolvedWaiterTaskId);
      }
    }
  }
}
