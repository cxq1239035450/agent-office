import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { StateStoreService } from '../store/state-store.service';
import {
  isTerminalTaskStatus,
  TERMINAL_SETTLEMENT,
  type TaskSettlement,
} from './task-status';

/**
 * Insertion-ordered set that evicts its oldest entries beyond `capacity`, so long-running servers
 * keep recent delivery markers instead of forgetting all of them at once.
 */
export class RecentIdSet {
  private readonly ids = new Set<string>();

  constructor(private readonly capacity: number) {}

  get size(): number {
    return this.ids.size;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    this.ids.delete(id);
    this.ids.add(id);
    while (this.ids.size > this.capacity) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }
}

const MAX_DELIVERED_IDS = 2000;

/** Callback that starts the consolidated Lead wake-up turn (implemented by `RuntimeService.dispatchTask`). */
export type LeadWakeDispatcher = (
  room: RoomConfig,
  lead: AgentProfile,
  request: { prompt: string; parentTaskId?: string; sessionId?: string },
) => Promise<unknown>;

interface PendingBarrier {
  room: RoomConfig;
  notifiedIds: Set<string>;
}

/**
 * Fan-In CountDownLatch for Lead turns that exited while delegated workers were still running.
 * Once every child of the parent task is terminal (and none were already delivered through
 * `wait_for_tasks`), the Lead is re-dispatched once with a consolidated report.
 * State lives in memory only; after a restart interrupted tasks are failed by store recovery.
 */
export class FanInBarrierCoordinator {
  /** Child task IDs whose completion was already delivered to a Lead (wait_for_tasks or wake-up). */
  private readonly delivered = new RecentIdSet(MAX_DELIVERED_IDS);
  private readonly pending = new Map<string, PendingBarrier>();
  private evaluationScheduled = false;

  constructor(
    private readonly gateway: OfficeGateway,
    private readonly stateStore: StateStoreService,
    private readonly dispatchLeadWake: LeadWakeDispatcher,
    private readonly settlement: TaskSettlement = TERMINAL_SETTLEMENT,
    /** Re-reads the room so a wake-up targets the current Lead/agents rather than a stale snapshot. */
    private readonly resolveRoom: (room: RoomConfig) => RoomConfig = (room) =>
      room,
  ) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  markDelivered(ids: Iterable<string>): void {
    for (const id of ids) this.delivered.add(id);
  }

  isDelivered(id: string): boolean {
    return this.delivered.has(id);
  }

  /** Whether a Lead turn is still waiting on this parent task's delegated children. */
  isPending(parentTaskId: string): boolean {
    return this.pending.has(parentTaskId);
  }

  /**
   * Drops barriers so a stopped Lead is not woken later. Without `parentTaskId` every barrier
   * owned by that Lead in the room is dropped.
   */
  dropForLead(
    roomId: string,
    leadAgentId: string,
    parentTaskId?: string,
  ): void {
    for (const [parentId, entry] of Array.from(this.pending.entries())) {
      if (
        entry.room.id === roomId &&
        entry.room.leadAgentId === leadAgentId &&
        (!parentTaskId || parentId === parentTaskId)
      ) {
        this.pending.delete(parentId);
      }
    }
  }

  drop(parentTaskId: string): void {
    this.pending.delete(parentTaskId);
  }

  dropRoom(roomId: string): void {
    for (const [parentId, entry] of Array.from(this.pending.entries())) {
      if (entry.room.id === roomId) this.pending.delete(parentId);
    }
  }

  clear(): void {
    this.pending.clear();
  }

  register(snapshot: RoomConfig, parentTaskId: string): void {
    const room = this.resolveRoom(snapshot);
    const siblings = this.stateStore.listChildTasks(room.id, parentTaskId);
    if (siblings.length === 0) return;
    if (siblings.every((s) => this.delivered.has(s.id))) return;

    const existing = this.pending.get(parentTaskId);
    if (existing) {
      existing.room = room;
    } else {
      this.pending.set(parentTaskId, {
        room,
        notifiedIds: new Set(
          siblings.filter((s) => this.settlement.settled(s)).map((s) => s.id),
        ),
      });
    }

    const activeCount = siblings.filter(
      (s) => !this.settlement.settled(s),
    ).length;
    const doneCount = siblings.length - activeCount;
    const lead = room.agents.find((a) => a.id === room.leadAgentId);
    if (activeCount > 0 && lead) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: lead.id,
        provider: lead.provider,
        taskId: parentTaskId,
        status: 'delegating',
        bubbleText: `等待团队回执 (${doneCount}/${siblings.length})，集齐后自动唤醒…`,
      });
    } else if (activeCount === 0) {
      this.evaluate();
    }
  }

  /**
   * Coalesces bursts of state changes (one per `updateTask`) into a single evaluation per
   * microtask, so N workers finishing together cost one batch of queries.
   */
  scheduleEvaluation(): void {
    if (this.pending.size === 0 || this.evaluationScheduled) return;
    this.evaluationScheduled = true;
    queueMicrotask(() => {
      this.evaluationScheduled = false;
      try {
        this.evaluate();
      } catch {
        // Store may be closed during shutdown; barriers are best-effort
      }
    });
  }

  evaluate(): void {
    if (this.pending.size === 0) return;
    const parents = new Map(
      this.stateStore
        .getTasksByIds(Array.from(this.pending.keys()))
        .map((t) => [t.id, t] as const),
    );

    for (const [parentTaskId, entry] of Array.from(this.pending.entries())) {
      const parentTask = parents.get(parentTaskId);
      // Only wake via session-resume fallback AFTER the parent router turn itself has exited
      if (parentTask && !isTerminalTaskStatus(parentTask.status)) continue;
      if (parentTask?.status === 'cancelled') {
        this.pending.delete(parentTaskId);
        continue;
      }

      entry.room = this.resolveRoom(entry.room);
      const siblings = this.stateStore.listChildTasks(
        entry.room.id,
        parentTaskId,
      );
      if (siblings.length === 0) {
        this.pending.delete(parentTaskId);
        continue;
      }

      const newlyDone = siblings.filter(
        (s) => this.settlement.settled(s) && !entry.notifiedIds.has(s.id),
      );
      for (const d of newlyDone) entry.notifiedIds.add(d.id);

      const remaining = siblings.filter((s) => !this.settlement.settled(s));
      const lead = entry.room.agents.find(
        (a) => a.id === entry.room.leadAgentId,
      );

      if (remaining.length > 0) {
        if (newlyDone.length > 0 && lead) {
          const lastDone = newlyDone[newlyDone.length - 1];
          const doneCount = siblings.length - remaining.length;
          this.gateway.broadcast({
            id: randomUUID(),
            timestamp: new Date().toISOString(),
            roomId: entry.room.id,
            agentId: lead.id,
            provider: lead.provider,
            taskId: parentTaskId,
            status: 'delegating',
            bubbleText: `已收到${lastDone.agentName}汇报 (${doneCount}/${siblings.length})，等待其余 ${remaining.length} 人…`,
          });
        }
        continue;
      }

      // All N/N delegated children under parentTaskId have settled (terminal and reviewed)
      this.pending.delete(parentTaskId);
      if (siblings.every((s) => this.delivered.has(s.id)) || !lead) continue;

      this.markDelivered(siblings.map((s) => s.id));
      this.wakeLeadWithConsolidatedResults(
        entry.room,
        lead,
        siblings,
        parentTask,
      );
    }
  }

  wakeLeadWithConsolidatedResults(
    room: RoomConfig,
    lead: AgentProfile,
    completedSiblings: TaskRecord[],
    parentTask?: TaskRecord,
  ): void {
    this.gateway.broadcast({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      roomId: room.id,
      agentId: lead.id,
      provider: lead.provider,
      taskId: parentTask?.id,
      status: 'thinking',
      bubbleText: `已收齐全部汇报 (${completedSiblings.length}/${completedSiblings.length})，已唤醒，正在汇总…`,
    });

    const sections = completedSiblings
      .map((t) => this.settlement.latest(t))
      .map((t, idx) =>
        [
          `### [${idx + 1}/${completedSiblings.length}] ${t.agentName} (${t.agentId})`,
          `- 任务 ID: ${t.id}`,
          `- 终态: ${t.status}`,
          ...(t.review
            ? [
                '- 独立验收：' +
                  t.review.status +
                  '；' +
                  t.review.issues.join('；').slice(0, 1200),
                ...(t.review.decisionBy === 'lead'
                  ? [
                      '- 需要主管判断，自动处理已停止。请说明阻塞原因与下一步，不重复派单。',
                    ]
                  : []),
              ]
            : []),
          ...(t.worktreeBranch
            ? [`- Git Worktree 分支: ${t.worktreeBranch}`]
            : []),
          ...(t.logPath ? [`- 溢写日志句柄 (Spill Log): ${t.logPath}`] : []),
          ...(t.error ? [`- 错误详情: ${t.error}`] : []),
          t.report
            ? `- 交付报告:\n${t.report}`
            : `- Inline 摘要:\n${t.summary ?? '(无摘要输出)'}`,
        ].join('\n'),
      );

    const callbackPrompt = [
      `[团队任务全部回执汇总 (${completedSiblings.length}/${completedSiblings.length})]`,
      ...(parentTask ? [`原主管任务目标: ${parentTask.prompt}`] : []),
      '',
      ...sections,
      '',
      '执行完成不代表验收通过。请分别汇报执行状态、复查结论和阻塞问题；未通过的改动不得称为已交付。需要原始输出可调用 recall_task_log。',
    ].join('\n');

    const resumeSessionId =
      parentTask?.sessionId ??
      this.stateStore.getAgentSession(room.id, lead.id)?.sessionId;

    void this.dispatchLeadWake(room, lead, {
      prompt: callbackPrompt,
      parentTaskId: parentTask?.id ?? completedSiblings[0]?.id,
      sessionId: resumeSessionId,
    }).catch(() => {});
  }
}
