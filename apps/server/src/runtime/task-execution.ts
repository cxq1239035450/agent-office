import { randomUUID } from 'node:crypto';
import { goalBrief } from './goal-thread';
import {
  classifyEngineFailure,
  type AgentProfile,
  type CliProvider,
  type CliRuntimeAdapter,
  type DispatchTaskRequest,
  type RoomConfig,
  type RunTaskResult,
  type TaskRecord,
  type WorktreeDiffFile,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { MemoryService } from '../memory/memory.service';
import type {
  StateStoreService,
  TaskSpillWriter,
} from '../store/state-store.service';
import type { QualityReview } from './quality-review';
import type { WatchdogService } from './watchdog.service';
import type { WorktreeService } from './worktree.service';
import { sanitizeCliIdentifier } from '../common/fs-safety';
import { readSwarmStep, swarmText } from './collaboration-protocol';
import {
  buildDirectWorkBrief,
  buildStoredReport,
  buildTeamBrief,
  DELIVERY_REPORT_FORMAT,
  extractFinalMessage,
  formatChangedFilesBrief,
} from './team-brief';
import { prepareTaskScratch, removeTaskScratch } from './task-scratch';
import type { EngineHealth } from './engine-health';

/** Owns the live CLI interval. The scheduler holds its slots until this class has closed the log and settled the task. */
export class TaskExecution {
  private closing = false;
  constructor(
    private readonly adapters: Record<CliProvider, CliRuntimeAdapter>,
    private readonly stateStore: StateStoreService,
    private readonly gateway: OfficeGateway,
    private readonly worktreeService: WorktreeService,
    private readonly memory: MemoryService,
    private readonly watchdog: WatchdogService,
    private readonly quality: QualityReview,
    private readonly resolveLatestRoom: (room: RoomConfig) => RoomConfig,
    private readonly deliver: (
      room: RoomConfig,
      agent: AgentProfile,
      dto: DispatchTaskRequest,
      task: TaskRecord,
    ) => void,
    private readonly health?: EngineHealth,
  ) {}
  close() {
    this.closing = true;
  }

  /** Goal, explicit handoff bounds, sibling assignments and accepted upstream results for a delegated run. */
  private async teamBriefFor(
    room: RoomConfig,
    task: TaskRecord,
    upstreamIntegrationWarning?: string,
  ): Promise<string> {
    let root = task.parentTaskId
      ? this.stateStore.getTask(task.parentTaskId)
      : undefined;
    if (root?.roomId !== room.id) root = undefined;
    // Lead wake-ups are router tasks parented to the turn that holds the user's request.
    for (let hops = 0; root?.parentTaskId && hops < 4; hops += 1) {
      const up = this.stateStore.getTask(root.parentTaskId);
      if (
        !up ||
        up.roomId !== room.id ||
        up.agentId !== room.leadAgentId ||
        up.routeMode !== 'router'
      )
        break;
      root = up;
    }
    const underLead =
      root?.agentId === room.leadAgentId && root.routeMode === 'router';
    // Work handed over from a directly assigned task has no lead goal; its source is the context.
    const goal = underLead || task.peer ? root?.prompt : undefined;
    const siblings = task.parentTaskId
      ? this.stateStore
          .listChildTasks(room.id, task.parentTaskId)
          .filter(
            (t) =>
              t.id !== task.id &&
              t.routeMode === 'delegated' &&
              t.peer?.kind !== 'consult' &&
              !t.reviewOf &&
              !t.reworkOf,
          )
          // Report the latest attempt's outcome under the original assignment text & handoff ownership.
          .map((t) => {
            const latest = this.quality.latest(t);
            return {
              ...latest,
              prompt: t.prompt,
              handoff: latest.handoff ?? t.handoff,
            };
          })
      : [];
    const upstream = this.stateStore
      .getTasksByIds(task.dependsOn ?? [])
      .filter((t) => t.roomId === room.id)
      .map((t) => this.quality.latest(t));

    const upstreamDiffStats: Record<string, string> = {};
    if (upstream.length) {
      await Promise.all(
        upstream.map(async (up) => {
          if (!up.worktreePath) return;
          const stat = await this.worktreeService
            .getWorktreeDiffStat(up.worktreePath)
            .catch(() => undefined);
          if (stat) upstreamDiffStats[up.id] = stat;
        }),
      );
    }

    return buildTeamBrief({
      goal,
      goalFrom: underLead ? undefined : task.peer?.fromAgentName,
      currentTask: task,
      siblings,
      upstream,
      upstreamDiffStats,
      upstreamIntegrationWarning,
    });
  }

  /** Direct specialist work the lead has not seen: settled after the lead's previous turn began. */
  private directWorkBrief(room: RoomConfig, task: TaskRecord) {
    if (task.agentId !== room.leadAgentId || task.routeMode !== 'router')
      return undefined;
    const recent = this.stateStore.recentMemberTurns(room.id, 80);
    const previous = recent.find(
      (t) =>
        t.id !== task.id &&
        t.agentId === room.leadAgentId &&
        t.routeMode === 'router' &&
        t.createdAt <= task.createdAt,
    );
    return buildDirectWorkBrief(
      recent.filter(
        (t) =>
          t.routeMode === 'pass_through' &&
          t.agentId !== room.leadAgentId &&
          // A closing summary already carries its own task in the prompt.
          t.id !== task.parentTaskId &&
          (t.status === 'completed' || t.status === 'failed') &&
          Boolean(t.completedAt) &&
          (!previous || t.completedAt! > previous.createdAt),
      ),
    );
  }

  private async recall(
    room: RoomConfig,
    agent: AgentProfile,
    isolatedContext: boolean,
  ) {
    // Isolate memory recall failure from blocking task execution
    let memoryContext = '';
    let skillContext = '';
    if (!isolatedContext) {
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
    }
    return { memoryContext, skillContext };
  }

  private async run(
    room: RoomConfig,
    agent: AgentProfile,
    task: TaskRecord,
    workingDir: string,
    spill: TaskSpillWriter | undefined,
    readOnly: boolean,
    isolatedContext: boolean,
    priorSummary: string | undefined,
    baseline: string,
    upstreamIntegrationWarning: string | undefined,
    continuing: boolean,
    goalTurnId?: string,
  ): Promise<RunTaskResult | undefined> {
    const step = task.collaboration?.step;
    const soloLead =
      task.collaboration?.mode === 'solo' &&
      !step &&
      agent.id === room.leadAgentId;
    const adapter = this.adapters[agent.provider];
    const { memoryContext, skillContext } = await this.recall(
      room,
      agent,
      isolatedContext,
    );
    if (this.closing) return;
    const beforeRun = this.stateStore.getTask(task.id);
    if (beforeRun?.status === 'cancelled' || beforeRun?.status === 'stalled')
      return;
    const effectiveTask = beforeRun ?? task;
    // Consultation and independent review receive only the material explicitly
    // supplied to them. Regular assignments can use their own goal's earlier turns.
    const owner =
      !goalTurnId ||
      task.reviewOf ||
      task.reworkOf ||
      task.peer?.kind === 'consult'
        ? undefined
        : goalTurnId === task.id
          ? effectiveTask
          : this.stateStore.getTask(goalTurnId);
    const history =
      owner?.roomId === room.id ? goalBrief(this.stateStore, owner) : undefined;
    const teamBrief = isolatedContext
      ? undefined
      : task.reworkOf
        ? effectiveTask.handoff
          ? buildTeamBrief({
              currentTask: effectiveTask,
              siblings: [],
              upstream: [],
            })
          : DELIVERY_REPORT_FORMAT
        : task.routeMode === 'delegated'
          ? await this.teamBriefFor(
              room,
              effectiveTask,
              upstreamIntegrationWarning,
            )
          : continuing || goalTurnId || task.parentTaskId
            ? undefined
            : this.directWorkBrief(room, effectiveTask);
    const scratchDir =
      !task.reviewOf && task.worktreePath && workingDir === task.worktreePath
        ? await prepareTaskScratch(workingDir, task.id).catch(() => undefined)
        : undefined;
    if (
      this.closing ||
      this.stateStore.getTask(task.id)?.status === 'cancelled'
    ) {
      await removeTaskScratch(workingDir, scratchDir);
      return;
    }
    const checkpoint = (id: string) => {
      if (this.closing || isolatedContext || !id || id === task.sessionId)
        return;
      const sessionId = sanitizeCliIdentifier(id, 'sessionId');
      if (sessionId) {
        this.stateStore.updateTask(task.id, { sessionId });
        task = { ...task, sessionId };
      }
    };
    const prompt = continuing ? this.continuationPrompt(task) : task.prompt;
    return adapter
      .runTask(
        {
          taskId: task.id,
          onSessionId: checkpoint,
          room,
          agent: soloLead
            ? {
                ...agent,
                roleType: 'worker',
                instructions:
                  '本轮由你独立完成用户指令，保持在工作区授权范围内。不得派发子任务、调用团队工作流或把工作转给他人。',
              }
            : agent,
          // Read-only adapters omit the normal team brief. Only include history for
          // the user's turn and controller-owned steps, never for independent reviews.
          prompt: [readOnly && history, baseline, prompt]
            .filter(Boolean)
            .join('\n'),
          mandate: task.mandate,
          routeMode: task.routeMode,
          workingDir,
          sessionId: task.sessionId,
          readOnlyReview: readOnly,
          priorSummary,
          memoryContext,
          skillContext,
          teamBrief:
            !readOnly && history
              ? [history, teamBrief].filter(Boolean).join('\n\n')
              : teamBrief,
          scratchDir,
        },
        (event) => {
          this.gateway.broadcast({
            ...event,
            taskId: task.id,
            logPath: task.logPath,
            worktreeBranch: task.worktreeBranch,
          });
        },
        (chunk, stream = 'stdout') => {
          if (this.closing) return;
          this.watchdog.observeOutput(task.id, chunk, stream);
          spill?.write(chunk, stream);
        },
      )
      .finally(() => removeTaskScratch(workingDir, scratchDir));
  }

  private continuationPrompt(task: TaskRecord) {
    const children = this.stateStore
      .listChildTasks(task.roomId, task.id)
      .map((t) => t.id + ' ' + t.agentName + ' ' + t.status);
    return [
      '[服务中断后继续] 先核对原会话、工作树和已有任务。只完成剩余工作，不重复已有写入、派单、发布或外部操作。原审批已失效，需要授权时须重新申请。无法确认时先询问用户。',
      children.length
        ? '已有子任务（请核对回执）\n' + children.slice(-30).join('\n')
        : '',
      '[原始指令]',
      task.prompt,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async reflection(
    room: RoomConfig,
    agent: AgentProfile,
    task: TaskRecord,
    result: RunTaskResult,
    isolatedContext: boolean,
  ) {
    const step = task.collaboration?.step;
    // Isolate post-task reflection / memory write errors from task result finalization
    let cleanedOutput = result.output ?? '';
    let notesAdded = 0;
    if (!isolatedContext) {
      try {
        const reflection =
          await this.memory.extractAndPersistPostTaskReflection(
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

    let progress = task.collaboration;
    if (result.success && progress?.mode === 'swarm' && step) {
      const message = extractFinalMessage(cleanedOutput);
      const parsed = readSwarmStep(step, message);
      progress = { ...progress, step: parsed };
      cleanedOutput =
        swarmText(message) ||
        (parsed.claimId
          ? `申请认领第 ${parsed.claimId} 项`
          : (parsed.help?.question ?? '未返回有效说明'));
    }
    return { cleanedOutput, progress };
  }

  private async inspect(
    room: RoomConfig,
    task: TaskRecord,
    scopedGoal: boolean,
  ) {
    let wtChanges: string | undefined;
    let changedFiles: WorktreeDiffFile[] | undefined;
    let inspectionError: string | undefined;
    if (task.worktreePath) {
      try {
        const files = await this.worktreeService.verifiedChanges(
          room.folderPath,
          task.worktreePath,
        );
        if (files.length) {
          changedFiles = files.slice(0, 50);
          wtChanges = formatChangedFilesBrief(files, 12);
        }
      } catch (e) {
        inspectionError =
          '无法核对工作树，改动已保留：' +
          (e instanceof Error ? e.message : String(e));
      }
    }
    if (task.reworkOf && !wtChanges && !inspectionError)
      inspectionError = '返工后没有可供复查的改动。';

    // Only ordinary member chats can reuse a clean checkout. Delegations and
    // explicit goals never write a pointer to the member session.
    let retainedWorktreePath = task.worktreePath;
    let retainedWorktreeBranch = task.worktreeBranch;
    if (
      (task.routeMode === 'delegated' || scopedGoal) &&
      task.worktreePath &&
      !inspectionError &&
      !wtChanges
    ) {
      await this.worktreeService
        .removeWorktree(room.folderPath, task.worktreePath, task.worktreeBranch)
        .catch(() => {});
      retainedWorktreePath = undefined;
      retainedWorktreeBranch = undefined;
    }
    return {
      inspectionError,
      wtChanges,
      changedFiles,
      retainedWorktreePath,
      retainedWorktreeBranch,
    };
  }

  private async finalize(
    room: RoomConfig,
    agent: AgentProfile,
    task: TaskRecord,
    result: RunTaskResult,
    isolatedContext: boolean,
    baseline: string,
    scopedGoal: boolean,
  ) {
    const step = task.collaboration?.step;
    const { cleanedOutput, progress } = await this.reflection(
      room,
      agent,
      task,
      result,
      isolatedContext,
    );
    if (this.closing) return task;
    const baseSummary =
      (baseline ? baseline + '\n' : '') +
      this.stateStore.buildInlineSummary(cleanedOutput || result.error || '');
    const {
      inspectionError,
      wtChanges,
      changedFiles,
      retainedWorktreePath,
      retainedWorktreeBranch,
    } = await this.inspect(room, task, scopedGoal);
    if (this.closing) return task;
    const current = this.stateStore.getTask(task.id);
    if (
      current &&
      ['cancelled', 'stalled', 'interrupted'].includes(current.status)
    )
      return current;
    const inlineSummary = wtChanges
      ? `${baseSummary}\n[${wtChanges}]`
      : baseSummary;
    const report =
      task.reviewOf || !result.success
        ? undefined
        : buildStoredReport(extractFinalMessage(cleanedOutput), wtChanges);

    const completedAt = new Date().toISOString();
    const engineFailure = result.success
      ? undefined
      : (result.failureKind ?? classifyEngineFailure(result.error));
    const finalSessionId =
      result.sessionId ?? current?.sessionId ?? task.sessionId;
    const backfilledModel =
      !task.model && typeof result.model === 'string' && result.model.trim()
        ? result.model.trim()
        : undefined;
    let finalTask =
      this.stateStore.updateTask(task.id, {
        status: result.success ? 'completed' : 'failed',
        ...(backfilledModel ? { model: backfilledModel } : {}),
        review:
          result.success && inspectionError
            ? this.quality.inspectionFailure(task, inspectionError)
            : result.success && wtChanges
              ? {
                  status: 'pending',
                  round: 0,
                  issues: [],
                  checks: [],
                  evidence: [],
                  updatedAt: completedAt,
                }
              : undefined,
        summary: inlineSummary,
        collaboration: progress,
        report,
        changedFiles,
        // A clean pass-through checkout belongs to the session, not to the merge queue.
        worktreePath:
          wtChanges || inspectionError || !result.success
            ? retainedWorktreePath
            : undefined,
        worktreeBranch:
          wtChanges || inspectionError || !result.success
            ? retainedWorktreeBranch
            : undefined,
        sessionId: finalSessionId,
        error: result.error,
        engineFailure: engineFailure ? { kind: engineFailure } : undefined,
        heartbeatAt: completedAt,
        completedAt,
      }) ?? task;
    if (finalTask.status === 'completed') this.health?.succeeded(task.provider);
    else if (finalTask.status === 'failed' && engineFailure)
      this.health?.failed(task.provider, engineFailure);

    if (
      finalTask.status === 'completed' &&
      finalTask.review?.status === 'pending' &&
      !task.reworkOf
    ) {
      try {
        finalTask = this.quality.request(
          this.resolveLatestRoom(room),
          task.id,
          true,
        );
      } catch (error) {
        finalTask = this.quality.block(
          finalTask,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    if (
      !isolatedContext &&
      !step &&
      !task.reworkOf &&
      !scopedGoal &&
      room.agents.find((member) => member.id === agent.id)?.provider ===
        agent.provider
    ) {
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
    return finalTask;
  }

  async executeAndFinalize(
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
    task: TaskRecord,
    workingDir: string,
    priorSummary?: string,
    baseline = '',
    upstreamIntegrationWarning?: string,
    continuing = false,
    goalTurnId?: string,
  ): Promise<{ finalTask: TaskRecord; rawOutput: string }> {
    this.watchdog.register({
      taskId: task.id,
      roomId: room.id,
      agentId: agent.id,
      provider: agent.provider,
      onStall: () =>
        this.adapters[agent.provider].stopTask(room.id, agent.id, task.id),
    });

    const step = task.collaboration?.step;
    const readOnly = Boolean(
      task.reviewOf ||
      step?.readOnly ||
      task.collaboration?.readOnly ||
      task.peer?.kind === 'consult',
    );
    const isolatedContext = readOnly || step?.kind === 'candidate';
    let spill: TaskSpillWriter | undefined;
    try {
      spill = task.logPath
        ? this.stateStore.openTaskSpillWriter(task.logPath)
        : undefined;
      const result = await this.run(
        room,
        agent,
        task,
        workingDir,
        spill,
        readOnly,
        isolatedContext,
        priorSummary,
        baseline,
        upstreamIntegrationWarning,
        continuing,
        goalTurnId,
      );
      if (this.closing) return { finalTask: task, rawOutput: '' };
      if (!result)
        return {
          finalTask: this.stateStore.getTask(task.id) ?? task,
          rawOutput: '',
        };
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

      const finalTask = await this.finalize(
        room,
        agent,
        task,
        result,
        isolatedContext,
        baseline,
        Boolean(goalTurnId),
      );
      if (
        !this.closing &&
        (finalTask.status === 'completed' || finalTask.status === 'failed')
      )
        this.deliver(room, agent, dto, finalTask);
      return { finalTask, rawOutput: result.output };
    } catch (unexpectedErr) {
      await spill?.close().catch(() => {});
      if (this.closing) return { finalTask: task, rawOutput: '' };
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
      // A CLI that cannot be started fails here, before any result exists.
      const engineFailure = classifyEngineFailure(errMsg);
      const failedTask =
        this.stateStore.updateTask(task.id, {
          status: 'failed',
          error: errMsg,
          engineFailure: engineFailure ? { kind: engineFailure } : undefined,
          heartbeatAt: failedAt,
          completedAt: failedAt,
        }) ?? task;
      if (failedTask.status === 'failed' && engineFailure)
        this.health?.failed(task.provider, engineFailure);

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
