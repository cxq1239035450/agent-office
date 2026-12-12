import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  CliProvider,
  CliRuntimeAdapter,
  DispatchTaskRequest,
  DispatchTaskResponse,
  RoomConfig,
  RunTaskRequest,
  RunTaskResult,
  TaskDetailResponse,
  TaskLogRecallResult,
  TaskRecord,
  WaitForTasksRequest,
  WaitForTasksResult,
  WorktreeMergeResult,
} from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { MemoryService } from '../memory/memory.service';
import { StateStoreService } from '../store/state-store.service';
import { AntigravityAdapter } from './antigravity.adapter';
import { ApprovalService } from './approval.service';
import { CodexAdapter } from './codex.adapter';
import { FanInBarrierCoordinator } from './fan-in-barrier';
import { TaskScheduler } from './task-scheduler';
import { ACTIVE_TASK_STATUSES, isTerminalTaskStatus } from './task-status';
import { TaskWaitCoordinator } from './task-wait';
import { WatchdogService } from './watchdog.service';
import { WorktreeJanitor } from './worktree-janitor';
import { WorktreeMergeFacade } from './worktree-merge.facade';
import { WorktreeService } from './worktree.service';

export type { WaitForTasksResult } from '@agent-office/shared';

const MAX_PROMPT_LENGTH = 64_000;

/**
 * Task orchestration facade:
 * - Owns dispatch (per-agent FIFO via `TaskScheduler`, cross-agent parallel) and the
 *   `executeAndFinalize` try/catch/finally that guarantees terminal task states.
 * - Delegates Fork-Join waits to `TaskWaitCoordinator`, premature-exit Lead wake-ups to
 *   `FanInBarrierCoordinator`, approvals to `ApprovalService`, merges to `WorktreeMergeFacade`,
 *   and merged-worktree retention to `WorktreeJanitor`.
 * All coordination state is in-memory; durable task state lives in `StateStoreService`.
 */
@Injectable()
export class RuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly adapters: Record<CliProvider, CliRuntimeAdapter>;
  private readonly memory: MemoryService;
  private readonly approvals: ApprovalService;
  /** Per-agent (`roomId:agentId`) FIFO execution chains; distinct agents run concurrently. */
  private readonly scheduler = new TaskScheduler();
  private readonly barriers: FanInBarrierCoordinator;
  private readonly waits: TaskWaitCoordinator;
  private readonly merges: WorktreeMergeFacade;
  private readonly janitor: WorktreeJanitor;
  private readonly unsubscribeStateChange?: () => void;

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
    };
    this.barriers = new FanInBarrierCoordinator(gateway, stateStore, (room, lead, req) =>
      this.dispatchTask(room, lead, { ...req, routeMode: 'router', async: true }),
    );
    this.waits = new TaskWaitCoordinator(gateway, stateStore, watchdog, this.barriers);
    this.merges = new WorktreeMergeFacade(gateway, stateStore, worktreeService);
    this.janitor = new WorktreeJanitor(stateStore, worktreeService);
    this.unsubscribeStateChange = this.stateStore.onStateChange(() => {
      this.barriers.scheduleEvaluation();
    });
  }

  onModuleInit(): void {
    this.janitor.start();
  }

  /**
   * Shutdown: stop timers and in-memory waits first, then kill every CLI child tree so no
   * codex/agy process outlives the server. Interrupted tasks are failed by store recovery on the
   * next start, so nothing here touches the (possibly already closing) database.
   */
  async onModuleDestroy(): Promise<void> {
    this.unsubscribeStateChange?.();
    this.janitor.stop();
    this.waits.releaseAll();
    this.barriers.clear();
    this.watchdog.unregisterAll();
    await Promise.allSettled(
      Object.values(this.adapters).map((adapter) =>
        (adapter as Partial<{ stopAll(): Promise<void> }>).stopAll?.(),
      ),
    );
  }

  /** Runs one merged-worktree retention sweep now; resolves with the number of removed worktrees. */
  sweepMergedWorktrees(nowMs?: number): Promise<number> {
    return this.janitor.sweep(nowMs);
  }

  /** Allows test harnesses to swap a mock adapter without spawning external CLIs. */
  setAdapter(provider: CliProvider, adapter: CliRuntimeAdapter): void {
    this.adapters[provider] = adapter;
  }

  async checkProviders() {
    const [antigravity, codex] = await Promise.all([
      this.adapters.antigravity.checkAvailable(),
      this.adapters.codex.checkAvailable(),
    ]);
    return { antigravity, codex };
  }

  /**
   * Super-Agent core entry point:
   * - Serializes tasks targeting the SAME `roomId:agentId` while keeping different agents 100% parallel.
   * - Enforces strict Git worktree isolation when requested inside a Git repository.
   * - Guarantees `try / catch / finally` task state & Watchdog cleanup so tasks never hang in `running`.
   */
  async dispatchTask(
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
  ): Promise<DispatchTaskResponse> {
    const cleanPrompt = dto.prompt?.trim();
    if (!cleanPrompt) {
      throw new BadRequestException('prompt is required');
    }
    if (cleanPrompt.length > MAX_PROMPT_LENGTH) {
      throw new BadRequestException(
        `prompt exceeds maximum length (${MAX_PROMPT_LENGTH} chars)`,
      );
    }

    const taskId = randomUUID();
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

  /**
   * Cancels an agent's active/queued tasks (or one task), kills its CLI process tree, drops Lead
   * barriers, and rejects pending approvals of the cancelled tasks so blocking `ask_user`
   * callers are released instead of waiting for their timeout.
   */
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
          t.roomId === roomId &&
          t.agentId === agentId &&
          (taskId ? t.id === taskId : true),
      );

    const now = new Date().toISOString();
    this.barriers.dropForLead(roomId, agentId, taskId);
    this.cancelTasks(active, now);
    this.approvals.closePendingApprovals(
      roomId,
      '任务已停止，审批自动关闭',
      active.map((t) => t.id),
    );

    await this.adapters[provider].stopTask(roomId, agentId, taskId);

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
   * Stops everything running for a room before it is removed or reset: cancels active and queued
   * tasks, kills their CLI process trees, unregisters their watchdog entries, drops Fan-In
   * barriers, releases `wait_for_tasks` waiters, and rejects every pending approval in the room.
   */
  async stopRoomTasks(roomId: string): Promise<void> {
    const active = this.stateStore.listActiveTasks().filter((t) => t.roomId === roomId);
    const now = new Date().toISOString();

    this.barriers.dropRoom(roomId);
    this.cancelTasks(active, now);
    this.approvals.closePendingApprovals(roomId, '工作区已停止，审批自动关闭');
    this.waits.releaseRoom(roomId);

    const targets = new Map<string, { agentId: string; provider: CliProvider }>();
    for (const t of active) {
      targets.set(`${t.provider}:${t.agentId}`, { agentId: t.agentId, provider: t.provider });
    }
    await Promise.allSettled(
      Array.from(targets.values()).map(({ agentId, provider }) =>
        this.adapters[provider].stopTask(roomId, agentId),
      ),
    );

    for (const { agentId, provider } of targets.values()) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: now,
        roomId,
        agentId,
        provider,
        status: 'idle',
        bubbleText: '已停止',
      });
    }
  }

  private cancelTasks(tasks: TaskRecord[], nowIso: string): void {
    for (const t of tasks) {
      if (!ACTIVE_TASK_STATUSES.has(t.status)) continue;
      this.watchdog.unregister(t.id);
      this.barriers.drop(t.id);
      this.stateStore.updateTask(t.id, {
        status: 'cancelled',
        error: '已手动停止任务',
        completedAt: nowIso,
        heartbeatAt: nowIso,
      });
    }
  }

  /**
   * Event-driven Fork-Join Barrier (`wait_for_tasks`):
   * Suspends the caller (Lead Agent) without polling while pausing its Watchdog stall timer,
   * emits live `(done/total)` progress bubbles as each worker notifies completion,
   * and resolves immediately once all target worker tasks reach a terminal state.
   */
  waitForTasks(
    room: RoomConfig,
    params: WaitForTasksRequest,
  ): Promise<WaitForTasksResult> {
    return this.waits.waitForTasks(room, params);
  }

  listRoomTasks(roomId: string, limit = 50): TaskRecord[] {
    const safeLimit = Number.isFinite(limit)
      ? Math.min(200, Math.max(1, Math.floor(limit)))
      : 50;
    return this.stateStore.listRoomTasks(roomId, safeLimit);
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

  /** Merges a terminal task's worktree into the room folder (refused while the task is active). */
  async mergeTaskWorktree(
    room: RoomConfig,
    taskId: string,
  ): Promise<WorktreeMergeResult> {
    return this.merges.merge(room, this.getTaskOrThrow(room.id, taskId));
  }

  /** Undoes the task's latest merge if no merged file was changed afterwards. */
  async rollbackTaskWorktree(
    room: RoomConfig,
    taskId: string,
  ): Promise<{ rolledBack: boolean; restoredFiles: string[]; message: string }> {
    return this.merges.rollback(room, this.getTaskOrThrow(room.id, taskId));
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

    const spill = task.logPath
      ? this.stateStore.openTaskSpillWriter(task.logPath)
      : undefined;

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
          this.watchdog.heartbeat(task.id);
          spill?.write(chunk, stream);
        },
      );
      // Flush the spill log before any status change can wake a reader (recall, wait_for_tasks).
      await spill?.close();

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
      const inlineSummary = wtChanges
        ? `${baseSummary}\n[${wtChanges}]`
        : baseSummary;

      const completedAt = new Date().toISOString();
      const finalSessionId = result.sessionId ?? task.sessionId;
      const finalTask =
        this.stateStore.updateTask(task.id, {
          status: result.success ? 'completed' : 'failed',
          summary: inlineSummary,
          sessionId: finalSessionId,
          error: result.error,
          heartbeatAt: completedAt,
          completedAt,
        }) ?? task;

      this.stateStore.upsertAgentSession({
        roomId: room.id,
        agentId: agent.id,
        sessionId: finalSessionId,
        lastSummary: inlineSummary,
        worktreePath: task.worktreePath,
        worktreeBranch: task.worktreeBranch,
        updatedAt: completedAt,
      });

      // Premature-exit safety net: if Lead finished its turn while delegated workers are still running,
      // register a Fan-In CountDownLatch so Lead automatically wakes once all N/N workers complete.
      if (agent.id === room.leadAgentId && finalTask.status !== 'cancelled') {
        const activeChildren = this.stateStore
          .listChildTasks(room.id, finalTask.id)
          .filter((c) => !isTerminalTaskStatus(c.status));
        if (activeChildren.length > 0) {
          this.barriers.register(room, finalTask.id);
        }
      }

      // Event-driven Fan-In Router awakening when delegated worker finishes
      if (dto.autoWakeLead && task.routeMode === 'delegated') {
        const lead = room.agents.find((a) => a.id === room.leadAgentId);
        if (
          lead &&
          lead.id !== agent.id &&
          !this.barriers.isDelivered(finalTask.id)
        ) {
          if (finalTask.parentTaskId) {
            this.barriers.register(room, finalTask.parentTaskId);
          } else {
            this.barriers.markDelivered([finalTask.id]);
            this.barriers.wakeLeadWithConsolidatedResults(room, lead, [finalTask]);
          }
        }
      }

      return { finalTask, rawOutput: result.output };
    } catch (unexpectedErr) {
      await spill?.close();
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
      await spill?.close().catch(() => {});
    }
  }
}
