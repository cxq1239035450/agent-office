import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStatus,
  RoomConfig,
} from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { MemoryService } from '../memory/memory.service';
import { StateStoreService } from '../store/state-store.service';
import { WatchdogService } from './watchdog.service';

export const APPROVAL_DEFAULT_TIMEOUT_MS = 600_000;
const APPROVAL_MIN_TIMEOUT_MS = 1_000;
const APPROVAL_MAX_TIMEOUT_MS = 1_800_000;
/** One wait request stays below undici's fixed 300 s headers timeout. */
const APPROVAL_WAIT_CHUNK_MAX_MS = 240_000;

function expiredText(timeoutMs: number) {
  const seconds = Math.round(timeoutMs / 1000);
  const span = seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
  return `用户在 ${span}内没有答复。这不是拒绝：不要执行需要确认的操作，先完成不受影响的部分，并在交付报告的“遗留问题”里列出这项待确认事项。`;
}

/**
 * Owns approval resolution and resumes waiting tasks for both blocking and nonblocking callers.
 * Only an explicit human decision is fed back into long-term memory. An unanswered request closes
 * as `expired` (not a rejection) when its deadline passes; cancellations close it as `rejected`.
 */
@Injectable()
export class ApprovalService {
  private readonly expiryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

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
    const timeoutMs = Number.isFinite(params.timeoutMs)
      ? Math.min(
          APPROVAL_MAX_TIMEOUT_MS,
          Math.max(APPROVAL_MIN_TIMEOUT_MS, Number(params.timeoutMs)),
        )
      : APPROVAL_DEFAULT_TIMEOUT_MS;
    const approval: ApprovalRequest = {
      id: randomUUID(),
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      taskId: params.taskId,
      question: params.question,
      status: 'pending',
      createdAt: now,
      expiresAt: new Date(Date.parse(now) + timeoutMs).toISOString(),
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
    const timer = setTimeout(() => {
      this.expiryTimers.delete(approval.id);
      try {
        this.closeApproval(
          room,
          approval.id,
          'expired',
          expiredText(timeoutMs),
          {
            humanDecision: false,
          },
        );
      } catch {
        // The approval or its room is gone; nothing left to expire.
      }
    }, timeoutMs);
    timer.unref?.();
    this.expiryTimers.set(approval.id, timer);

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

    // The expiry timer resolves the request at the deadline; the margin only guards a lost event.
    const resolved = await this.stateStore.waitForApproval(
      approval.id,
      timeoutMs + 5_000,
    );
    return resolved ?? approval;
  }

  /** Waits up to one chunk for a decision; returns the record, still `pending` if undecided. */
  async waitApproval(
    room: RoomConfig,
    approvalId: string,
    timeoutMs?: number,
  ): Promise<ApprovalRequest> {
    const current = this.stateStore.getApproval(approvalId);
    if (!current || current.roomId !== room.id)
      throw new NotFoundException(`Approval ${approvalId} not found`);
    const chunk = Number.isFinite(timeoutMs)
      ? Math.min(APPROVAL_WAIT_CHUNK_MAX_MS, Math.max(1_000, Number(timeoutMs)))
      : APPROVAL_WAIT_CHUNK_MAX_MS;
    return (
      (await this.stateStore.waitForApproval(approvalId, chunk)) ?? current
    );
  }

  /** Stops pending expiry timers on shutdown. */
  clearTimers(): void {
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
  }

  /** Applies a human decision; also records approval feedback into the agent's memory. */
  resolveApproval(
    room: RoomConfig,
    approvalId: string,
    decision: ApprovalDecision,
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
      this.clearTimer(pending.id);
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
    this.clearTimer(approvalId);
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
    if (opts.humanDecision && decision !== 'expired') {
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
        status:
          decision === 'approved' || decision === 'expired'
            ? 'thinking'
            : 'idle',
        bubbleText:
          decision === 'approved'
            ? '已获批，继续执行'
            : decision === 'expired'
              ? '审批未获答复，按待确认事项继续'
              : opts.humanDecision
                ? '人工已驳回请求'
                : '审批已自动关闭',
        detail: responseText,
      });
    }
    return updated;
  }

  private clearTimer(approvalId: string): void {
    const timer = this.expiryTimers.get(approvalId);
    if (timer) clearTimeout(timer);
    this.expiryTimers.delete(approvalId);
  }

  listRoomApprovals(roomId: string, onlyPending = false): ApprovalRequest[] {
    return this.stateStore.listRoomApprovals(roomId, onlyPending);
  }
}
