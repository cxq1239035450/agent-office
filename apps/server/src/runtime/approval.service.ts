import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  ApprovalRequest,
  ApprovalStatus,
  RoomConfig,
} from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { MemoryService } from '../memory/memory.service';
import { StateStoreService } from '../store/state-store.service';
import { WatchdogService } from './watchdog.service';
/**
 * Owns approval resolution and resumes waiting tasks for both blocking and nonblocking callers.
 * Only an explicit human decision is fed back into long-term memory; timeouts and cancellations
 * close the approval as `rejected` without recording a "human rejected" lesson.
 */
@Injectable()
export class ApprovalService {
  constructor(
    private readonly gateway: OfficeGateway,
    private readonly stateStore: StateStoreService,
    private readonly watchdog: WatchdogService,
    private readonly memory: MemoryService,
  ) {}
  async requestApproval(
    room: RoomConfig,
    agent: AgentProfile,
    params: {
      question: string;
      taskId?: string;
      wait?: boolean;
      timeoutMs?: number;
    },
  ): Promise<ApprovalRequest> {
    const now = new Date().toISOString();
    const approval: ApprovalRequest = {
      id: randomUUID(),
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      taskId: params.taskId,
      question: params.question,
      status: 'pending',
      createdAt: now,
    };
    if (params.taskId) {
      const task = this.stateStore.getTask(params.taskId);
      if (
        !task ||
        task.roomId !== room.id ||
        task.agentId !== agent.id ||
        task.status !== 'running'
      ) {
        throw new BadRequestException(
          'Approval requires a running task owned by this agent',
        );
      }
    }
    this.stateStore.createApproval(approval);

    if (params.taskId) {
      // Ensure task belongs to this room before mutating status
      const targetTask = this.stateStore.getTask(params.taskId);
      if (targetTask && targetTask.roomId === room.id) {
        this.watchdog.setApprovalPause(params.taskId, true);
        this.stateStore.updateTask(params.taskId, {
          status: 'waiting_approval',
          heartbeatAt: now,
        });
      }
    }

    this.gateway.broadcast({
      id: randomUUID(),
      timestamp: now,
      roomId: room.id,
      agentId: agent.id,
      provider: agent.provider,
      taskId: params.taskId,
      approvalId: approval.id,
      status: 'waiting_approval',
      bubbleText: `待确认: ${params.question.slice(0, 36)}`,
      detail: params.question,
    });

    if (params.wait === false) {
      return approval;
    }

    const safeTimeout = Number.isFinite(params.timeoutMs)
      ? Math.min(600_000, Math.max(1000, Number(params.timeoutMs)))
      : 180_000;

    const resolved = await this.stateStore.waitForApproval(
      approval.id,
      safeTimeout,
    );

    if (resolved?.status === 'pending') {
      return this.closeApproval(
        room,
        approval.id,
        'rejected',
        'Approval timed out',
        {
          humanDecision: false,
        },
      );
    }
    return resolved ?? approval;
  }

  /** Applies a human decision; also records approval feedback into the agent's memory. */
  resolveApproval(
    room: RoomConfig,
    approvalId: string,
    decision: Exclude<ApprovalStatus, 'pending'>,
    responseText?: string,
  ): ApprovalRequest {
    return this.closeApproval(room, approvalId, decision, responseText, {
      humanDecision: true,
    });
  }

  /**
   * Rejects pending approvals in a room (optionally only those bound to `taskIds`) because their
   * tasks were stopped. Blocking `requestApproval` callers wake with the rejected record.
   * Task status is left untouched: callers have already moved those tasks to `cancelled`.
   */
  closePendingApprovals(
    roomId: string,
    reason: string,
    taskIds?: Iterable<string>,
  ): ApprovalRequest[] {
    const filter = taskIds ? new Set(taskIds) : undefined;
    if (filter && filter.size === 0) return [];
    const closed: ApprovalRequest[] = [];
    for (const pending of this.stateStore.listRoomApprovals(roomId, true)) {
      if (filter && (!pending.taskId || !filter.has(pending.taskId))) continue;
      const updated = this.stateStore.resolveApproval(
        pending.id,
        'rejected',
        reason,
      );
      if (updated) closed.push(updated);
    }
    return closed;
  }

  private closeApproval(
    room: RoomConfig,
    approvalId: string,
    decision: Exclude<ApprovalStatus, 'pending'>,
    responseText: string | undefined,
    opts: { humanDecision: boolean },
  ): ApprovalRequest {
    const current = this.stateStore.getApproval(approvalId);
    if (!current || current.roomId !== room.id) {
      throw new NotFoundException(`Approval ${approvalId} not found`);
    }
    if (current.status !== 'pending') return current;
    const updated = this.stateStore.resolveApproval(
      approvalId,
      decision,
      responseText,
    );
    if (!updated) return current;
    if (updated.taskId) {
      const task = this.stateStore.getTask(updated.taskId);
      const stillPending = this.stateStore
        .listRoomApprovals(room.id, true)
        .some((a) => a.taskId === updated.taskId);
      if (task?.status === 'waiting_approval' && !stillPending) {
        this.stateStore.updateTask(task.id, {
          status: 'running',
          heartbeatAt: new Date().toISOString(),
        });
        this.watchdog.setApprovalPause(task.id, false);
      }
    }
    if (opts.humanDecision) {
      void this.memory
        .recordApprovalFeedback(
          room,
          updated.agentId,
          decision,
          updated.question,
          responseText,
          updated.taskId,
        )
        .catch(() => {
          // Never block approval resolution on memory write error
        });
    }
    const agent = room.agents.find((a) => a.id === updated.agentId);
    if (agent) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: agent.id,
        provider: agent.provider,
        taskId: updated.taskId,
        approvalId: updated.id,
        status: decision === 'approved' ? 'thinking' : 'idle',
        bubbleText:
          decision === 'approved'
            ? '已获批，继续执行'
            : opts.humanDecision
              ? '人工已驳回请求'
              : '审批超时，已自动关闭',
        detail: responseText,
      });
    }
    return updated;
  }

  listRoomApprovals(roomId: string, onlyPending = false): ApprovalRequest[] {
    return this.stateStore.listRoomApprovals(roomId, onlyPending);
  }
}
