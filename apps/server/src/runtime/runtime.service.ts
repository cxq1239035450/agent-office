import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  ApprovalRequest,
  ApprovalStatus,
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
  WorktreeMergeResult,
} from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { MemoryService } from '../memory/memory.service';
import { StateStoreService } from '../store/state-store.service';
import { AntigravityAdapter } from './antigravity.adapter';
import { CodexAdapter } from './codex.adapter';
import { WatchdogService } from './watchdog.service';
import { WorktreeService } from './worktree.service';

import { ApprovalService } from './approval.service';
import { TaskScheduler } from './task-scheduler';

const MAX_PROMPT_LENGTH = 64_000;

@Injectable()
export class RuntimeService {
  private readonly adapters: Record<CliProvider, CliRuntimeAdapter>;
  private readonly memory: MemoryService;
  private readonly approvals: ApprovalService;
  /** Per-agent (`roomId:agentId`) FIFO execution chains; distinct agents run concurrently. */
  private readonly scheduler = new TaskScheduler();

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

      const initialTask: TaskRecord = {
        id: taskId,
        roomId: room.id,
        agentId: agent.id,
        agentName: agent.name,
        provider: agent.provider,
        routeMode,
        parentTaskId: dto.parentTaskId,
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
    for (const t of active) {
      this.watchdog.unregister(t.id);
      this.stateStore.updateTask(t.id, {
        status: 'cancelled',
        error: '已手动停止任务',
        completedAt: now,
        heartbeatAt: now,
      });
    }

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
          this.watchdog.heartbeat(task.id);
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

      // Event-driven Router callback awakening when delegated worker finishes
      if (dto.autoWakeLead && task.routeMode === 'delegated') {
        const lead = room.agents.find((a) => a.id === room.leadAgentId);
        if (lead && lead.id !== agent.id) {
          const callbackPrompt = [
            `[Worker 异步任务回执]`,
            `- 专员: ${agent.name} (${agent.id})`,
            `- 任务 ID: ${finalTask.id}`,
            `- 状态: ${finalTask.status}`,
            ...(finalTask.worktreeBranch
              ? [`- Git Worktree 分支: ${finalTask.worktreeBranch}`]
              : []),
            ...(finalTask.logPath
              ? [`- 溢写日志句柄 (Spill Log): ${finalTask.logPath}`]
              : []),
            `- Inline 摘要:\n${inlineSummary}`,
            `\n请验收结果并决定是否合并或继续派发后续步骤。如需查看详细输出，请调用 recall_task_log(taskId="${finalTask.id}")。`,
          ].join('\n');
          void this.dispatchTask(room, lead, {
            prompt: callbackPrompt,
            routeMode: 'router',
            parentTaskId: finalTask.id,
            async: true,
          }).catch(() => {});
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
