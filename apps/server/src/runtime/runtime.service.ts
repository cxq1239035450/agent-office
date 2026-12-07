import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentProfile,
  ApprovalRequest,
  ApprovalStatus,
  CliProvider,
  CliRuntimeAdapter,
  DispatchTaskRequest,
  DispatchTaskResponse,
  ProviderAvailability,
  RoomConfig,
  RunTaskRequest,
  RunTaskResult,
  TaskDetailResponse,
  TaskLogRecallResult,
  TaskRecord,
  WorktreeMergeResult,
} from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { MemoryService } from '../memory/memory.service';
import { StateStoreService } from '../store/state-store.service';
import { AntigravityAdapter } from './antigravity.adapter';
import { CodexAdapter } from './codex.adapter';
import { FactoryAdapter } from './factory.adapter';
import { WatchdogService } from './watchdog.service';
import { WorktreeService } from './worktree.service';

import { ApprovalService } from './approval.service';
import { TaskScheduler } from './task-scheduler';

const MAX_PROMPT_LENGTH = 64_000;
const TERMINAL_TASK_STATUSES = new Set<TaskRecord['status']>([
  'completed',
  'failed',
  'stalled',
  'cancelled',
]);

function isTerminalTaskStatus(status: TaskRecord['status']): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

export interface WaitForTasksResult {
  allCompleted: boolean;
  timedOut: boolean;
  total: number;
  completedCount: number;
  pendingCount: number;
  tasks: Array<{
    id: string;
    agentId: string;
    agentName: string;
    status: TaskRecord['status'];
    summary?: string;
    error?: string;
    worktreeBranch?: string;
    logPath?: string;
    completedAt?: string;
  }>;
}

@Injectable()
export class RuntimeService implements OnModuleDestroy {
  private readonly adapters: Record<CliProvider, CliRuntimeAdapter>;
  private readonly memory: MemoryService;
  private readonly approvals: ApprovalService;
  /** Per-agent (`roomId:agentId`) FIFO execution chains; distinct agents run concurrently. */
  private readonly scheduler = new TaskScheduler();
  /** Child task IDs whose completion notifications were already delivered to Lead via `wait_for_tasks`. */
  private readonly deliveredToWaiterTaskIds = new Set<string>();
  /** Parent task IDs whose Lead turn already exited while delegated workers are still running (Fan-In CountDownLatch). */
  private readonly pendingParentBarriers = new Map<
    string,
    { room: RoomConfig; notifiedIds: Set<string> }
  >();
  private readonly unsubscribeStateChange?: () => void;
  private providersCache: {
    value: Record<CliProvider, ProviderAvailability>;
    expiresAt: number;
  } | null = null;
  private providersInFlight: Promise<Record<CliProvider, ProviderAvailability>> | null = null;

  constructor(
    private readonly gateway: OfficeGateway,
    private readonly stateStore: StateStoreService,
    private readonly worktreeService: WorktreeService,
    private readonly watchdog: WatchdogService,
    @Optional() memoryService?: MemoryService,
    @Optional() approvalService?: ApprovalService,
  ) {
    this.memory = memoryService ?? new MemoryService();
    this.approvals = approvalService ?? new ApprovalService(gateway, stateStore, watchdog, this.memory);
    this.adapters = {
      antigravity: new AntigravityAdapter(),
      codex: new CodexAdapter(),
      factory: new FactoryAdapter(),
    };
    this.unsubscribeStateChange = this.stateStore.onStateChange(() => {
      this.evaluatePendingParentBarriers();
    });
  }

  onModuleDestroy(): void {
    this.unsubscribeStateChange?.();
  }

  private markDeliveredToWaiter(ids: Iterable<string>): void {
    if (this.deliveredToWaiterTaskIds.size > 2000) {
      this.deliveredToWaiterTaskIds.clear();
    }
    for (const id of ids) {
      this.deliveredToWaiterTaskIds.add(id);
    }
  }

  /** Allows test harnesses to swap a mock adapter without spawning external CLIs. */
  setAdapter(provider: CliProvider, adapter: CliRuntimeAdapter): void {
    this.adapters[provider] = adapter;
    this.providersCache = null;
  }

  getCachedProviders() {
    if (this.providersCache && Date.now() < this.providersCache.expiresAt) {
      return this.providersCache.value;
    }
    return null;
  }

  async checkProviders() {
    const cached = this.getCachedProviders();
    if (cached) return cached;
    if (!this.providersInFlight) {
      this.providersInFlight = Promise.all([
        this.adapters.antigravity.checkAvailable(),
        this.adapters.codex.checkAvailable(),
        this.adapters.factory.checkAvailable(),
      ])
        .then(([antigravity, codex, factory]) => {
          const value = { antigravity, codex, factory };
          this.providersCache = {
            value,
            expiresAt: Date.now() + 30_000,
          };
          return value;
        })
        .finally(() => {
          this.providersInFlight = null;
        });
    }
    return this.providersInFlight;
  }

  /**
   * Super-Agent core entry point:
   * - Serializes tasks targeting the SAME `roomId:agentId` while keeping different agents 100% parallel.
   * - Enforces strict Git worktree isolation when requested inside a Git repository.
   * - Guarantees `try / catch / finally` task state & Watchdog cleanup so tasks never hang in `running`.
   */
  async dispatchTask(
    room: RoomConfig,
    profile: AgentProfile,
    dto: DispatchTaskRequest,
    taskId: string = randomUUID(),
  ): Promise<DispatchTaskResponse> {
    // A profile may change while this task is awaiting its execution slot.
    const agent = { ...profile };
    const cleanPrompt = dto.prompt?.trim();
    if (!cleanPrompt) {
      throw new BadRequestException('prompt is required');
    }
    if (cleanPrompt.length > MAX_PROMPT_LENGTH) {
      throw new BadRequestException(
        `prompt exceeds maximum length (${MAX_PROMPT_LENGTH} chars)`,
      );
    }

    const now = new Date().toISOString();
    const routeMode =
      dto.routeMode ??
      (agent.id === room.leadAgentId ? 'router' : 'pass_through');

    const agentKey = `${room.id}:${agent.id}`;
    const slot = this.scheduler.reserve(agentKey);
    const prevQueue = slot.previous;
    try {
      const isQueuedBehindActive = Boolean(prevQueue);

      const shouldIsolate =
        agent.roleType === 'worker' && dto.isolateWorktree !== false;

      // When the agent is idle, prepare workspace immediately so callers receive worktreePath right away.
      // When queued behind an active run on the same agent, defer workspace/session lookup until the prior run finishes.
      let immediatePrepared:
        | Awaited<ReturnType<WorktreeService['prepareWorkerWorkspace']>>
        | undefined;
      let immediateSession = this.stateStore.getAgentSession(room.id, agent.id);

      if (!isQueuedBehindActive) {
        immediatePrepared = shouldIsolate
          ? await this.worktreeService.prepareWorkerWorkspace(
              room,
              agent,
              taskId,
              routeMode === 'pass_through'
                ? {
                    path: immediateSession?.worktreePath,
                    branch: immediateSession?.worktreeBranch,
                  }
                : undefined,
            )
          : { workingDir: room.folderPath, isolated: false };
      }

      const initialSessionId =
        dto.sessionId ??
        (!isQueuedBehindActive && routeMode === 'pass_through'
          ? immediateSession?.sessionId
          : undefined);

      const resolvedParentTaskId =
        dto.parentTaskId ??
        (routeMode === 'delegated'
          ? this.stateStore
              .listRoomTasks(room.id, 25)
              .find(
                (t) =>
                  t.agentId === room.leadAgentId &&
                  (t.status === 'running' || t.status === 'waiting_approval'),
              )?.id
          : undefined);

      const initialTask: TaskRecord = {
        id: taskId,
        roomId: room.id,
        agentId: agent.id,
        agentName: agent.name,
        provider: agent.provider,
        routeMode,
        parentTaskId: resolvedParentTaskId,
        mandate: dto.mandate,
        prompt: cleanPrompt,
        status: isQueuedBehindActive ? 'queued' : 'running',
        worktreePath: immediatePrepared?.worktreePath,
        worktreeBranch: immediatePrepared?.worktreeBranch,
        sessionId: initialSessionId,
        heartbeatAt: now,
        createdAt: now,
      };

      const logPath = await this.stateStore.initTaskSpillLog(
        room.folderPath,
        initialTask,
        agent.model,
      );
      initialTask.logPath = logPath;
      this.stateStore.createTask(initialTask);

      if (routeMode === 'delegated') {
        const lead = room.agents.find((a) => a.id === room.leadAgentId);
        if (lead) {
          this.gateway.broadcast({
            id: randomUUID(),
            timestamp: now,
            roomId: room.id,
            agentId: lead.id,
            provider: lead.provider,
            taskId,
            status: 'delegating',
            targetAgentId: agent.id,
            bubbleText: `派发任务 → ${agent.name}`,
            worktreeBranch: immediatePrepared?.worktreeBranch,
          });
        }
      }

      if (isQueuedBehindActive) {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: now,
          roomId: room.id,
          agentId: agent.id,
          provider: agent.provider,
          taskId,
          status: 'thinking',
          bubbleText: '已加入该成员执行队列，等待前序任务完成…',
        });
      } else if (immediatePrepared?.nonIsolatedReason && shouldIsolate) {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: now,
          roomId: room.id,
          agentId: agent.id,
          provider: agent.provider,
          taskId,
          status: 'thinking',
          bubbleText: immediatePrepared.nonIsolatedReason,
        });
      } else {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: now,
          roomId: room.id,
          agentId: agent.id,
          provider: agent.provider,
          taskId,
          status: 'thinking',
          bubbleText:
            routeMode === 'delegated'
              ? '已接收主管派单，正在启动执行…'
              : '正在启动执行…',
          worktreeBranch: immediatePrepared?.worktreeBranch,
        });
      }

      const runInQueue = async (): Promise<{
        finalTask: TaskRecord;
        rawOutput: string;
      }> => {
        if (prevQueue) {
          await prevQueue.catch(() => {});
        }
        try {
          // Check if cancelled while waiting in queue
          const current = this.stateStore.getTask(taskId);
          if (!current || current.status === 'cancelled') {
            return {
              finalTask: current ?? initialTask,
              rawOutput: '',
            };
          }

          let workingDir = immediatePrepared?.workingDir ?? room.folderPath;
          let activeTask = current;
          let priorSummary = immediateSession?.lastSummary;

          if (isQueuedBehindActive) {
            immediateSession = this.stateStore.getAgentSession(room.id, agent.id);
            priorSummary = immediateSession?.lastSummary;
            const preparedAfterWait = shouldIsolate
              ? await this.worktreeService.prepareWorkerWorkspace(
                  room,
                  agent,
                  taskId,
                  routeMode === 'pass_through'
                    ? {
                        path: immediateSession?.worktreePath,
                        branch: immediateSession?.worktreeBranch,
                      }
                    : undefined,
                )
              : { workingDir: room.folderPath, isolated: false };

            workingDir = preparedAfterWait.workingDir;
            const resolvedSessionId =
              dto.sessionId ??
              (routeMode === 'pass_through'
                ? immediateSession?.sessionId
                : undefined);

            activeTask =
              this.stateStore.updateTask(taskId, {
                status: 'running',
                worktreePath: preparedAfterWait.worktreePath,
                worktreeBranch: preparedAfterWait.worktreeBranch,
                sessionId: resolvedSessionId,
                heartbeatAt: new Date().toISOString(),
              }) ?? current;
          }

          return await this.executeAndFinalize(
            room,
            agent,
            dto,
            activeTask,
            workingDir,
            priorSummary,
          );
        } catch (queueSetupErr) {
          const errMsg =
            queueSetupErr instanceof Error
              ? queueSetupErr.message
              : String(queueSetupErr);
          const failedAt = new Date().toISOString();
          const failedTask =
            this.stateStore.updateTask(taskId, {
              status: 'failed',
              error: errMsg,
              heartbeatAt: failedAt,
              completedAt: failedAt,
            }) ?? initialTask;
          this.gateway.broadcast({
            id: randomUUID(),
            timestamp: failedAt,
            roomId: room.id,
            agentId: agent.id,
            provider: agent.provider,
            taskId,
            status: 'error',
            bubbleText: `任务准备失败: ${errMsg.slice(0, 40)}`,
            detail: errMsg,
          });
          return { finalTask: failedTask, rawOutput: '' };
        } finally {
          slot.release();
        }
      };

      const execution = runInQueue();

      if (dto.async) {
        execution.catch(() => {
          // Fully handled inside runInQueue / executeAndFinalize
        });
        return { task: initialTask };
      }

      const { finalTask, rawOutput } = await execution;
      return {
        task: finalTask,
        output: rawOutput,
      };
    } catch (error) {
      slot.release();
      throw error;
    }
  }

  /** Backward-compatible synchronous helper returning `RunTaskResult`. */
  async runAgentTask(request: RunTaskRequest): Promise<RunTaskResult> {
    const { task, output } = await this.dispatchTask(
      request.room,
      request.agent,
      {
        prompt: request.prompt,
        routeMode: request.routeMode,
        mandate: request.mandate,
        sessionId: request.sessionId,
        async: false,
      },
    );
    return {
      success: task.status === 'completed',
      output: output ?? task.summary ?? '',
      summary: task.summary,
      sessionId: task.sessionId,
      error: task.error,
      taskId: task.id,
      logPath: task.logPath,
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch,
    };
  }

  async stopAgentTask(
    provider: CliProvider,
    roomId: string,
    agentId: string,
    taskId?: string,
  ): Promise<void> {
    const active = this.stateStore
      .listActiveTasks()
      .filter(
        (t) =>
          t.roomId === roomId && t.agentId === agentId &&
          (taskId ? t.id === taskId : true) &&
          (t.status === 'running' ||
            t.status === 'queued' ||
            t.status === 'waiting_approval'),
      );

    const now = new Date().toISOString();
    for (const [parentId, entry] of Array.from(
      this.pendingParentBarriers.entries(),
    )) {
      if (
        entry.room.id === roomId &&
        entry.room.leadAgentId === agentId &&
        (!taskId || parentId === taskId)
      ) {
        this.pendingParentBarriers.delete(parentId);
      }
    }
    for (const t of active) {
      this.watchdog.unregister(t.id);
      this.pendingParentBarriers.delete(t.id);
      this.stateStore.cancelPendingApprovalsForTask(
        t.id,
        '任务已手动停止，自动关闭待确认审批',
      );
      this.stateStore.updateTask(t.id, {
        status: 'cancelled',
        error: '已手动停止任务',
        completedAt: now,
        heartbeatAt: now,
      });
    }

    const runningProviders = new Set(active.map(t => t.provider));
    if (!runningProviders.size) runningProviders.add(provider);
    await Promise.all(Array.from(runningProviders, engine => this.adapters[engine]?.stopTask(roomId, agentId, taskId)));

    this.gateway.broadcast({
      id: randomUUID(),
      timestamp: now,
      roomId,
      agentId,
      provider,
      taskId,
      status: 'idle',
      bubbleText: '已停止',
    });
  }

  /**
   * Event-driven Fork-Join Barrier (`wait_for_tasks`):
   * Suspends the caller (Lead Agent) without polling while pausing its Watchdog stall timer,
   * emits live `(done/total)` progress bubbles as each worker notifies completion,
   * and resolves immediately once all target worker tasks reach a terminal state.
   */
  async waitForTasks(
    room: RoomConfig,
    params: {
      taskIds?: string[];
      waiterTaskId?: string;
      timeoutMs?: number;
    },
  ): Promise<WaitForTasksResult> {
    const leadAgent = room.agents.find((a) => a.id === room.leadAgentId);
    const activeLeadTask = this.stateStore
      .listRoomTasks(room.id, 25)
      .find(
        (t) =>
          t.agentId === room.leadAgentId &&
          (t.status === 'running' || t.status === 'waiting_approval'),
      );
    const resolvedWaiterTaskId =
      params.waiterTaskId &&
      this.stateStore.getTask(params.waiterTaskId)?.roomId === room.id
        ? params.waiterTaskId
        : activeLeadTask?.id;

    let targetIds: string[] = [];
    if (params.taskIds && params.taskIds.length > 0) {
      const deduped = Array.from(
        new Set(params.taskIds.map((id) => id.trim()).filter(Boolean)),
      );
      for (const id of deduped) {
        const found = this.stateStore.getTask(id);
        if (!found || found.roomId !== room.id) {
          throw new NotFoundException(`Task ${id} not found in room ${room.id}`);
        }
      }
      targetIds = deduped;
    } else if (resolvedWaiterTaskId) {
      targetIds = this.stateStore
        .listChildTasks(room.id, resolvedWaiterTaskId)
        .map((t) => t.id);
    }

    const formatResult = (
      records: TaskRecord[],
      timedOut: boolean,
    ): WaitForTasksResult => {
      const tasks = records.map((t) => ({
        id: t.id,
        agentId: t.agentId,
        agentName: t.agentName,
        status: t.status,
        summary: t.summary,
        error: t.error,
        worktreeBranch: t.worktreeBranch,
        logPath: t.logPath,
        completedAt: t.completedAt,
      }));
      const completedCount = tasks.filter((t) =>
        isTerminalTaskStatus(t.status),
      ).length;
      return {
        allCompleted: completedCount === tasks.length,
        timedOut,
        total: tasks.length,
        completedCount,
        pendingCount: tasks.length - completedCount,
        tasks,
      };
    };

    if (targetIds.length === 0) {
      return formatResult([], false);
    }

    const readTargets = () =>
      targetIds
        .map((id) => this.stateStore.getTask(id))
        .filter((t): t is TaskRecord => Boolean(t));

    const initialRecords = readTargets();
    const seenTerminal = new Set<string>(
      initialRecords
        .filter((t) => isTerminalTaskStatus(t.status))
        .map((t) => t.id),
    );

    if (seenTerminal.size >= targetIds.length) {
      this.markDeliveredToWaiter(seenTerminal);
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
      return formatResult(initialRecords, false);
    }

    const safeTimeoutMs = Number.isFinite(params.timeoutMs)
      ? Math.min(1_800_000, Math.max(1_000, Math.floor(Number(params.timeoutMs))))
      : 900_000;

    if (resolvedWaiterTaskId) {
      this.watchdog.setChildrenWaitPause(resolvedWaiterTaskId, true);
      const waiterTask = this.stateStore.getTask(resolvedWaiterTaskId);
      if (waiterTask?.logPath) {
        void this.stateStore
          .appendTaskSpillLog(
            waiterTask.logPath,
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

        const checkProgress = () => {
          if (settled) return;
          if (resolvedWaiterTaskId) {
            const waiter = this.stateStore.getTask(resolvedWaiterTaskId);
            if (waiter && isTerminalTaskStatus(waiter.status)) {
              finish(false);
              return;
            }
          }

          const current = readTargets();
          const newlyDone = current.filter(
            (t) => isTerminalTaskStatus(t.status) && !seenTerminal.has(t.id),
          );
          if (newlyDone.length === 0) return;

          const waiter = resolvedWaiterTaskId
            ? this.stateStore.getTask(resolvedWaiterTaskId)
            : undefined;
          for (const doneTask of newlyDone) {
            seenTerminal.add(doneTask.id);
            if (waiter?.logPath) {
              void this.stateStore
                .appendTaskSpillLog(
                  waiter.logPath,
                  `[Barrier] 收到 ${doneTask.agentName} (${doneTask.id}) 完成通知 (${seenTerminal.size}/${targetIds.length}) -> ${doneTask.status}\n`,
                  'stdout',
                )
                .catch(() => {});
            }
          }

          if (seenTerminal.size >= targetIds.length) {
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

      const finalRecords = readTargets();
      const completedIds = finalRecords
        .filter((t) => isTerminalTaskStatus(t.status))
        .map((t) => t.id);

      if (!timedOut && completedIds.length === targetIds.length) {
        this.markDeliveredToWaiter(completedIds);
        if (leadAgent) {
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
      }

      return formatResult(finalRecords, timedOut);
    } finally {
      unsubscribe?.();
      if (timer) clearTimeout(timer);
      if (resolvedWaiterTaskId) {
        this.watchdog.setChildrenWaitPause(resolvedWaiterTaskId, false);
        this.watchdog.heartbeat(resolvedWaiterTaskId);
      }
    }
  }

  private resolveLatestRoom(fallback: RoomConfig): RoomConfig {
    try {
      if (!fallback.folderPath) return fallback;
      const roomJsonPath = join(fallback.folderPath, '.agent-office', 'room.json');
      if (!existsSync(roomJsonPath)) return fallback;
      const parsed = JSON.parse(readFileSync(roomJsonPath, 'utf8')) as Partial<RoomConfig>;
      if (parsed && parsed.id === fallback.id && Array.isArray(parsed.agents)) {
        return parsed as RoomConfig;
      }
    } catch {
      // Fall back to in-memory snapshot when disk room.json is unavailable (e.g. unit test fixtures)
    }
    return fallback;
  }

  private registerPendingParentBarrier(
    room: RoomConfig,
    parentTaskId: string,
  ): void {
    const liveRoom = this.resolveLatestRoom(room);
    const siblings = this.stateStore.listChildTasks(liveRoom.id, parentTaskId);
    if (siblings.length === 0) return;
    const undelivered = siblings.filter(
      (s) => !this.deliveredToWaiterTaskIds.has(s.id),
    );
    if (undelivered.length === 0) return;

    if (!this.pendingParentBarriers.has(parentTaskId)) {
      const alreadyTerminal = new Set(
        siblings
          .filter((s) => isTerminalTaskStatus(s.status))
          .map((s) => s.id),
      );
      this.pendingParentBarriers.set(parentTaskId, {
        room: liveRoom,
        notifiedIds: alreadyTerminal,
      });
    } else {
      const existing = this.pendingParentBarriers.get(parentTaskId);
      if (existing) existing.room = liveRoom;
    }

    const activeCount = siblings.filter(
      (s) => !isTerminalTaskStatus(s.status),
    ).length;
    const doneCount = siblings.length - activeCount;
    const lead = liveRoom.agents.find((a) => a.id === liveRoom.leadAgentId);
    if (activeCount > 0 && lead) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: liveRoom.id,
        agentId: lead.id,
        provider: lead.provider,
        taskId: parentTaskId,
        status: 'delegating',
        bubbleText: `等待团队回执 (${doneCount}/${siblings.length})，集齐后自动唤醒…`,
      });
    } else if (activeCount === 0) {
      this.evaluatePendingParentBarriers();
    }
  }

  private evaluatePendingParentBarriers(): void {
    if (this.pendingParentBarriers.size === 0) return;

    for (const [parentTaskId, entry] of Array.from(
      this.pendingParentBarriers.entries(),
    )) {
      const parentTask = this.stateStore.getTask(parentTaskId);
      // Only wake via session-resume fallback AFTER the parent router turn itself has exited
      if (parentTask && !isTerminalTaskStatus(parentTask.status)) {
        continue;
      }
      if (parentTask?.status === 'cancelled') {
        this.pendingParentBarriers.delete(parentTaskId);
        continue;
      }

      const liveRoom = this.resolveLatestRoom(entry.room);
      entry.room = liveRoom;

      const siblings = this.stateStore.listChildTasks(
        liveRoom.id,
        parentTaskId,
      );
      if (siblings.length === 0) {
        this.pendingParentBarriers.delete(parentTaskId);
        continue;
      }

      const newlyDone = siblings.filter(
        (s) => isTerminalTaskStatus(s.status) && !entry.notifiedIds.has(s.id),
      );
      for (const d of newlyDone) {
        entry.notifiedIds.add(d.id);
      }

      const remaining = siblings.filter((s) => !isTerminalTaskStatus(s.status));
      const lead = liveRoom.agents.find(
        (a) => a.id === liveRoom.leadAgentId,
      );

      if (remaining.length > 0) {
        if (newlyDone.length > 0 && lead) {
          const lastDone = newlyDone[newlyDone.length - 1];
          const doneCount = siblings.length - remaining.length;
          this.gateway.broadcast({
            id: randomUUID(),
            timestamp: new Date().toISOString(),
            roomId: liveRoom.id,
            agentId: lead.id,
            provider: lead.provider,
            taskId: parentTaskId,
            status: 'delegating',
            bubbleText: `已收到${lastDone.agentName}汇报 (${doneCount}/${siblings.length})，等待其余 ${remaining.length} 人…`,
          });
        }
        continue;
      }

      // All N/N delegated children under parentTaskId have reached terminal status!
      this.pendingParentBarriers.delete(parentTaskId);
      const undeliveredSiblings = siblings.filter(
        (s) => !this.deliveredToWaiterTaskIds.has(s.id),
      );
      if (undeliveredSiblings.length === 0 || !lead) {
        continue;
      }

      this.markDeliveredToWaiter(siblings.map((s) => s.id));
      this.wakeLeadWithConsolidatedResults(
        liveRoom,
        lead,
        siblings,
        parentTask,
      );
    }
  }

  private wakeLeadWithConsolidatedResults(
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

    const sections = completedSiblings.map((t, idx) =>
      [
        `### [${idx + 1}/${completedSiblings.length}] ${t.agentName} (${t.agentId})`,
        `- 任务 ID: ${t.id}`,
        `- 终态: ${t.status}`,
        ...(t.worktreeBranch ? [`- Git Worktree 分支: ${t.worktreeBranch}`] : []),
        ...(t.logPath ? [`- 溢写日志句柄 (Spill Log): ${t.logPath}`] : []),
        ...(t.error ? [`- 错误详情: ${t.error}`] : []),
        `- Inline 摘要:\n${t.summary ?? '(无摘要输出)'}`,
      ].join('\n'),
    );

    const callbackPrompt = [
      `[团队任务全部回执汇总 (${completedSiblings.length}/${completedSiblings.length})]`,
      ...(parentTask ? [`原主管任务目标: ${parentTask.prompt}`] : []),
      '',
      ...sections,
      '',
      `所有委派专员均已执行完毕并通知到位。请结合以上全部专员的回执结果完成验收与最终汇总交付（如需查阅某位专员的完整原始输出，可按需调用 recall_task_log）。`,
    ].join('\n');

    const resumeSessionId =
      parentTask?.sessionId ??
      this.stateStore.getAgentSession(room.id, lead.id)?.sessionId;

    void this.dispatchTask(room, lead, {
      prompt: callbackPrompt,
      routeMode: 'router',
      parentTaskId: parentTask?.id ?? completedSiblings[0]?.id,
      sessionId: resumeSessionId,
      async: true,
    }).catch(() => {});
  }

  listRoomTasks(roomId: string, limit = 50, agentId?: string): TaskRecord[] {
    const safeLimit = Number.isFinite(limit)
      ? Math.min(200, Math.max(1, Math.floor(limit)))
      : 50;
    return this.stateStore.listRoomTasks(roomId, safeLimit, agentId);
  }

  getTaskOrThrow(roomId: string, taskId: string): TaskRecord {
    const task = this.stateStore.getTask(taskId);
    if (!task || task.roomId !== roomId) {
      throw new NotFoundException(`Task ${taskId} not found in room ${roomId}`);
    }
    return task;
  }

  async getTaskDetail(
    roomId: string,
    taskId: string,
  ): Promise<TaskDetailResponse> {
    const task = this.getTaskOrThrow(roomId, taskId);
    return this.stateStore.extractTaskDetail(task);
  }

  async recallTaskLog(
    roomId: string,
    taskId: string,
    opts?: { offsetLines?: number; limitLines?: number; grep?: string },
  ): Promise<TaskLogRecallResult> {
    const task = this.getTaskOrThrow(roomId, taskId);
    return this.stateStore.recallTaskLog(task, opts);
  }

  // -------------------- Human-in-the-Loop Mandate / Approvals --------------------

  requestApproval(...args: Parameters<ApprovalService['requestApproval']>) {
    return this.approvals.requestApproval(...args);
  }
  resolveApproval(...args: Parameters<ApprovalService['resolveApproval']>) {
    return this.approvals.resolveApproval(...args);
  }
  listRoomApprovals(...args: Parameters<ApprovalService['listRoomApprovals']>) {
    return this.approvals.listRoomApprovals(...args);
  }

  resetAgentSession(room: RoomConfig, agentId: string): { reset: boolean } {
    this.stateStore.clearAgentSession(room.id, agentId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (agent) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: agent.id,
        provider: agent.provider,
        status: 'idle',
        bubbleText: '短期会话已重置（长期记忆保留）',
      });
    }
    return { reset: true };
  }

  async cleanupTaskWorktree(
    room: RoomConfig,
    taskId: string,
  ): Promise<{ removed: boolean }> {
    const task = this.getTaskOrThrow(room.id, taskId);
    if (!task.worktreePath) {
      return { removed: false };
    }
    const targetPath = task.worktreePath;
    const res = await this.worktreeService.removeWorktree(
      room.folderPath,
      targetPath,
      task.worktreeBranch,
    );
    if (res.removed) {
      this.stateStore.updateTask(task.id, {
        worktreePath: undefined,
        worktreeBranch: undefined,
      });
      const sess = this.stateStore.getAgentSession(room.id, task.agentId);
      if (sess?.worktreePath === targetPath) {
        this.stateStore.clearAgentSessionWorktree(room.id, task.agentId);
      }
    }
    return res;
  }

  async mergeTaskWorktree(
    room: RoomConfig,
    taskId: string,
  ): Promise<WorktreeMergeResult> {
    const task = this.getTaskOrThrow(room.id, taskId);
    const res = await this.worktreeService.applyWorktreeChangesToMain(
      room.folderPath,
      task.worktreePath,
      task.id,
    );
    if (res.merged && res.appliedFiles.length > 0) {
      const mergedAt = new Date().toISOString();
      const nextSummary = [
        task.summary,
        `[已合并至主目录: ${res.appliedFiles.slice(0, 6).join(', ')}]`,
      ]
        .filter(Boolean)
        .join('\n');
      this.stateStore.updateTask(task.id, {
        mergedAt,
        summary: nextSummary,
      });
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

  async rollbackTaskWorktree(
    room: RoomConfig,
    taskId: string,
  ): Promise<{ rolledBack: boolean; restoredFiles: string[]; message: string }> {
    const task = this.getTaskOrThrow(room.id, taskId);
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

  private async executeAndFinalize(
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
    task: TaskRecord,
    workingDir: string,
    priorSummary?: string,
  ): Promise<{ finalTask: TaskRecord; rawOutput: string }> {
    this.watchdog.register({
      taskId: task.id,
      roomId: room.id,
      agentId: agent.id,
      provider: agent.provider,
      onStall: () =>
        this.adapters[agent.provider].stopTask(room.id, agent.id, task.id),
    });

    try {
      const adapter = this.adapters[agent.provider];

      // Isolate memory recall failure from blocking task execution
      let memoryContext = '';
      let skillContext = '';
      try {
        const ctx = await this.memory.buildPromptContext(
          room,
          agent,
          agent.provider === 'antigravity' ? 1800 : 2800,
        );
        memoryContext = ctx.memoryContext;
        skillContext = ctx.skillContext;
      } catch {
        // Degrade gracefully without memory context
      }

      const beforeRun = this.stateStore.getTask(task.id);
      if (beforeRun?.status === 'cancelled' || beforeRun?.status === 'stalled') return { finalTask: beforeRun, rawOutput: '' };
      const result = await adapter.runTask(
        {
          taskId: task.id,
          room,
          agent,
          prompt: task.prompt,
          mandate: task.mandate,
          routeMode: task.routeMode,
          workingDir,
          sessionId: task.sessionId,
          priorSummary,
          memoryContext,
          skillContext,
        },
        (event) => {
          this.gateway.broadcast({
            ...event,
            taskId: task.id,
            logPath: task.logPath,
            worktreeBranch: task.worktreeBranch,
          });
        },
        (chunk, stream) => {
          this.watchdog.observeOutput(task.id, chunk, stream);
          if (task.logPath) {
            void this.stateStore
              .appendTaskSpillLog(task.logPath, chunk, stream)
              .catch(() => {});
          }
        },
      );

      // Preserve Watchdog 'stalled' or manual 'cancelled' terminal states
      const latest = this.stateStore.getTask(task.id);
      if (
        latest &&
        (latest.status === 'stalled' || latest.status === 'cancelled')
      ) {
        return { finalTask: latest, rawOutput: result.output };
      }

      // Isolate post-task reflection / memory write errors from task result finalization
      let cleanedOutput = result.output ?? '';
      let notesAdded = 0;
      try {
        const reflection = await this.memory.extractAndPersistPostTaskReflection(
          room,
          agent,
          task.id,
          result.output,
          result.success,
          result.error,
        );
        cleanedOutput = reflection.cleanedOutput;
        notesAdded = reflection.notesAdded;
      } catch {
        // Keep raw result.output if memory write fails
      }

      if (notesAdded > 0) {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          roomId: room.id,
          agentId: agent.id,
          provider: agent.provider,
          taskId: task.id,
          status: 'idle',
          bubbleText: `已自动沉淀 ${notesAdded} 条长期记忆`,
        });
      }

      const baseSummary = this.stateStore.buildInlineSummary(
        cleanedOutput || result.error || '',
      );
      const wtChanges = await this.worktreeService
        .summarizeWorktreeChanges(task.worktreePath)
        .catch(() => undefined);

      // Reclaim zero-change ephemeral Git worktrees & branches created for read-only delegated runs
      let retainedWorktreePath = task.worktreePath;
      let retainedWorktreeBranch = task.worktreeBranch;
      if (
        task.routeMode === 'delegated' &&
        task.worktreePath &&
        !wtChanges
      ) {
        await this.worktreeService
          .removeWorktree(room.folderPath, task.worktreePath, task.worktreeBranch)
          .catch(() => {});
        retainedWorktreePath = undefined;
        retainedWorktreeBranch = undefined;
      }

      const inlineSummary = wtChanges
        ? `${baseSummary}\n[${wtChanges}]`
        : baseSummary;

      const completedAt = new Date().toISOString();
      const finalSessionId = result.sessionId ?? task.sessionId;
      const finalTask =
        this.stateStore.updateTask(task.id, {
          status: result.success ? 'completed' : 'failed',
          summary: inlineSummary,
          worktreePath: retainedWorktreePath,
          worktreeBranch: retainedWorktreeBranch,
          sessionId: finalSessionId,
          error: result.error,
          heartbeatAt: completedAt,
          completedAt,
        }) ?? task;

      if (room.agents.find(member => member.id === agent.id)?.provider === agent.provider) {
        this.stateStore.upsertAgentSession({
          roomId: room.id,
          agentId: agent.id,
          sessionId: finalSessionId,
          lastSummary: inlineSummary,
          worktreePath: retainedWorktreePath,
          worktreeBranch: retainedWorktreeBranch,
          updatedAt: completedAt,
        });
      }

      // Premature-exit safety net: if Lead finished its turn while delegated workers are still running,
      // register a Fan-In CountDownLatch so Lead automatically wakes once all N/N workers complete.
      if (agent.id === room.leadAgentId && finalTask.status !== 'cancelled') {
        const activeChildren = this.stateStore
          .listChildTasks(room.id, finalTask.id)
          .filter((c) => !isTerminalTaskStatus(c.status));
        if (activeChildren.length > 0) {
          this.registerPendingParentBarrier(room, finalTask.id);
        }
      }

      // Event-driven Fan-In Router awakening when delegated worker finishes
      if (dto.autoWakeLead && task.routeMode === 'delegated') {
        const liveRoom = this.resolveLatestRoom(room);
        const lead = liveRoom.agents.find((a) => a.id === liveRoom.leadAgentId);
        if (
          lead &&
          lead.id !== agent.id &&
          !this.deliveredToWaiterTaskIds.has(finalTask.id)
        ) {
          if (finalTask.parentTaskId) {
            this.registerPendingParentBarrier(liveRoom, finalTask.parentTaskId);
          } else {
            this.markDeliveredToWaiter([finalTask.id]);
            this.wakeLeadWithConsolidatedResults(liveRoom, lead, [finalTask]);
          }
        }
      }

      return { finalTask, rawOutput: result.output };
    } catch (unexpectedErr) {
      const latest = this.stateStore.getTask(task.id);
      if (
        latest &&
        (latest.status === 'stalled' || latest.status === 'cancelled')
      ) {
        return { finalTask: latest, rawOutput: '' };
      }
      const errMsg =
        unexpectedErr instanceof Error
          ? unexpectedErr.message
          : String(unexpectedErr);
      const failedAt = new Date().toISOString();
      const failedTask =
        this.stateStore.updateTask(task.id, {
          status: 'failed',
          error: errMsg,
          heartbeatAt: failedAt,
          completedAt: failedAt,
        }) ?? task;

      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: failedAt,
        roomId: room.id,
        agentId: agent.id,
        provider: agent.provider,
        taskId: task.id,
        status: 'error',
        bubbleText: `执行异常: ${errMsg.slice(0, 42)}`,
        detail: errMsg,
      });

      return { finalTask: failedTask, rawOutput: '' };
    } finally {
      this.watchdog.unregister(task.id);
    }
  }
}
