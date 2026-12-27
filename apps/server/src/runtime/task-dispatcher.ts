import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type {
  AgentProfile,
  CollaborationTrace,
  DispatchQueueNotice,
  DispatchTaskRequest,
  DispatchTaskResponse,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type {
  StateStoreService,
  AgentSessionRecord,
} from '../store/state-store.service';
import { DispatchPlanner, type DispatchPlan } from './dispatch-plan';
import { DispatchWorkspace } from './dispatch-workspace';
import { DispatchDependencies } from './dispatch-dependencies';
import { DispatchRestart, saveDispatch } from './dispatch-restart';
import type { TaskExecution } from './task-execution';
import type { QualityReview, ReviewDispatch } from './quality-review';
import type { PreparedWorkspace, WorktreeService } from './worktree.service';
import {
  isManagedGoal,
  type CollaborationCoordinator,
} from './collaboration-coordinator';
import { RoomSlots, roomWorkerLimit, TaskScheduler } from './task-scheduler';
import { isTerminalTaskStatus } from './task-status';

type Slot = ReturnType<TaskScheduler['reserve']>;
interface Reservation {
  agent: Slot;
  checkout?: Slot;
  releaseRoom?: () => void;
  limited: boolean;
  limit: number;
  deferred: boolean;
  session?: AgentSessionRecord;
  prepared?: PreparedWorkspace;
}

/** Reserve synchronously, persist once, and release the agent, room and checkout on every exit. */
export class TaskDispatcher {
  private readonly scheduler = new TaskScheduler();
  private readonly sharedCheckout = new TaskScheduler();
  private readonly roomSlots = new RoomSlots();
  private readonly planner: DispatchPlanner;
  private readonly dependencies: DispatchDependencies;
  private readonly workspace: DispatchWorkspace;
  readonly restart: DispatchRestart;
  private closing = false;
  constructor(
    private readonly stateStore: StateStoreService,
    private readonly gateway: OfficeGateway,
    private readonly collaborations: CollaborationCoordinator,
    private readonly execution: TaskExecution,
    quality: QualityReview,
    worktrees: WorktreeService,
    latest: (room: RoomConfig) => RoomConfig,
  ) {
    this.planner = new DispatchPlanner(stateStore, collaborations);
    this.workspace = new DispatchWorkspace(
      stateStore,
      gateway,
      worktrees,
      quality,
      latest,
    );
    this.dependencies = new DispatchDependencies(
      stateStore,
      gateway,
      quality,
      collaborations,
      latest,
      (plan) => this.enqueue(plan),
    );
    this.restart = new DispatchRestart(
      stateStore,
      (room, agent, dto, existing, continuing) =>
        this.dispatchTask(
          room,
          agent,
          dto,
          existing?.id,
          undefined,
          existing,
          undefined,
          continuing,
        ),
    );
  }

  close() {
    this.closing = true;
    this.dependencies.close();
    this.workspace.abort();
    this.execution.close();
  }

  cancelSetup(taskId: string) {
    this.workspace.abort(taskId);
  }

  async dispatchTask(
    room: RoomConfig,
    profile: AgentProfile,
    dto: DispatchTaskRequest,
    taskId: string = randomUUID(),
    internal?: ReviewDispatch,
    /** Placeholder record of a task that waited for its dependencies. */
    existing?: TaskRecord,
    /** Private controller metadata, never copied from the HTTP request. */
    stepTrace?: CollaborationTrace,
    continuing = false,
  ): Promise<DispatchTaskResponse> {
    if (this.closing) throw new BadRequestException('服务正在关闭。');
    const plan = this.planner.prepare(
      room,
      profile,
      dto,
      taskId,
      internal,
      existing,
      stepTrace,
      continuing,
    );
    if (plan.dto.dependsOn?.length) return this.dependencies.defer(plan);
    return this.enqueue(plan);
  }

  private reserve({ room, agent, dto, internal }: DispatchPlan): Reservation {
    const slot = this.scheduler.reserve(room.id + ':' + agent.id);
    const limited = dto.routeMode === 'delegated' && !internal;
    const limit = roomWorkerLimit();
    const releaseRoom =
      limited && !slot.previous
        ? this.roomSlots.tryAcquire(room.id, limit)
        : undefined;
    return {
      agent: slot,
      limited,
      limit,
      releaseRoom,
      deferred: Boolean(slot.previous || (limited && !releaseRoom)),
    };
  }

  private release(slot: Reservation) {
    slot.checkout?.release();
    slot.releaseRoom?.();
    slot.agent.release();
  }

  private async prepare(plan: DispatchPlan, slot: Reservation) {
    const { room, agent, dto, internal } = plan;
    const session = this.stateStore.getAgentSession(room.id, agent.id);
    slot.session =
      !plan.continuing &&
      session &&
      !this.stateStore.interruptedSession?.(room.id, agent.id, session)
        ? session
        : undefined;
    slot.prepared = await this.workspace.prepare(plan, slot.session);
    if (
      slot.prepared.nonIsolatedReason &&
      dto.isolateWorktree !== false &&
      !internal &&
      agent.roleType === 'worker'
    )
      slot.checkout = this.sharedCheckout.reserve(room.id);
  }

  private async enqueue(plan: DispatchPlan): Promise<DispatchTaskResponse> {
    const slot = this.reserve(plan);
    try {
      if (!slot.deferred) await this.prepare(plan, slot);
      const queue = this.notice(plan, slot);
      const task = await this.record(plan, slot, queue);
      const execution = this.run(plan, slot, task);
      if (plan.dto.async) {
        void execution.catch(() => {
          /* errors are recorded by run unless storage already closed */
        });
        return queue ? { task, queue } : { task };
      }
      const { finalTask, rawOutput } = await execution;
      return { task: finalTask, output: rawOutput };
    } catch (error) {
      this.release(slot);
      throw error;
    }
  }

  private notice(
    { room, agent, taskId }: DispatchPlan,
    slot: Reservation,
  ): DispatchQueueNotice | undefined {
    const isQueuedBehindActive = !!slot.agent.previous;
    const waitsForRoom = slot.limited && !slot.releaseRoom;
    const workerLimit = slot.limit;
    const checkoutSlot = slot.checkout;
    return isQueuedBehindActive
      ? this.agentQueueNotice(room, agent, taskId)
      : waitsForRoom
        ? {
            reason: 'room_limit',
            ahead: this.roomSlots.waiting(room.id),
            message: `工作室同时执行的专员任务已达上限（${workerLimit} 个），本任务排队等待空位。`,
          }
        : checkoutSlot?.previous
          ? {
              reason: 'room_limit',
              ahead: 1,
              message: '没有可用的 Git 提交，正在等待其他专员释放主目录。',
            }
          : undefined;
  }

  private agentQueueNotice(
    room: RoomConfig,
    agent: AgentProfile,
    taskId: string,
  ): DispatchQueueNotice {
    const ahead = this.stateStore
      .listActiveTasks()
      .filter(
        (t) =>
          t.roomId === room.id && t.agentId === agent.id && t.id !== taskId,
      ).length;
    return {
      reason: 'agent_busy',
      ahead,
      message: `${agent.name}正在处理其他任务，本任务排在第 ${ahead} 项之后，会依次执行。需要并行时请派给其他专员。`,
    };
  }

  private async record(
    plan: DispatchPlan,
    slot: Reservation,
    queue?: DispatchQueueNotice,
  ) {
    const {
      room,
      agent,
      dto,
      taskId,
      existing,
      collaboration,
      internal,
      handoff,
      parentTaskId: resolvedParentTaskId,
      now,
    } = plan;
    const { prompt: cleanPrompt, routeMode } = dto;
    const {
      deferred,
      checkout: checkoutSlot,
      prepared: immediatePrepared,
      session: immediateSession,
    } = slot;
    const step = collaboration?.step;
    const initialSessionId =
      dto.sessionId ??
      (!deferred && routeMode === 'pass_through'
        ? immediateSession?.sessionId
        : undefined);

    const initialTask: TaskRecord = {
      ...existing,
      collaboration,
      id: taskId,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      provider: agent.provider,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      reviewOf: internal?.kind === 'review' ? internal.source.id : undefined,
      reworkOf: internal?.kind === 'rework' ? internal.source.id : undefined,
      routeMode,
      parentTaskId: resolvedParentTaskId,
      mandate: dto.mandate,
      handoff,
      prompt: cleanPrompt,
      status: deferred || checkoutSlot?.previous ? 'queued' : 'running',
      summary: queue?.message,
      worktreePath: immediatePrepared?.worktreePath ?? existing?.worktreePath,
      worktreeBranch:
        immediatePrepared?.worktreeBranch ?? existing?.worktreeBranch,
      integratedFrom:
        immediatePrepared?.integratedFrom ?? existing?.integratedFrom,
      sessionId: initialSessionId,
      heartbeatAt: now,
      createdAt: existing?.createdAt ?? now,
    };

    if (existing) {
      const live = this.stateStore.getTask(taskId);
      if (!live || live.status !== 'queued') return live ?? existing;
      Object.assign(
        initialTask,
        this.stateStore.updateTask(taskId, {
          status: initialTask.status,
          summary: initialTask.summary,
          error: undefined,
          completedAt: undefined,
          worktreePath: initialTask.worktreePath,
          worktreeBranch: initialTask.worktreeBranch,
          integratedFrom: initialTask.integratedFrom,
          sessionId: initialTask.sessionId,
          heartbeatAt: now,
        }),
      );
    } else {
      initialTask.logPath = await this.stateStore.initTaskSpillLog(
        room.folderPath,
        initialTask,
        agent.model,
      );
      if (step) this.collaborations.assertParent(resolvedParentTaskId);
      this.collaborations.assertCanResume(
        room.id,
        collaboration?.pipeline?.resumeFrom,
      );
      this.stateStore.createTask(initialTask, saveDispatch(plan));
    }

    if (routeMode === 'delegated' && !internal && !existing) {
      const lead = room.agents.find((a) => a.id === room.leadAgentId);
      if (lead) {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: now,
          roomId: room.id,
          agentId: lead.id,
          provider: lead.provider,
          taskId: resolvedParentTaskId,
          status: 'delegating',
          targetAgentId: agent.id,
          bubbleText: `派发任务 → ${agent.name}`,
          worktreeBranch: immediatePrepared?.worktreeBranch,
        });
      }
    }

    return initialTask;
  }

  private async run(
    plan: DispatchPlan,
    slot: Reservation,
    initialTask: TaskRecord,
  ) {
    const { taskId, room } = plan;
    try {
      if (slot.agent.previous) await slot.agent.previous;
      if (this.closing) return { finalTask: initialTask, rawOutput: '' };
      if (slot.limited && !slot.releaseRoom) {
        if (slot.agent.previous && this.roomSlots.active(room.id) >= slot.limit)
          this.stateStore.updateTask(taskId, {
            summary: `工作室同时执行的专员任务已达上限（${slot.limit} 个），排队等待空位。`,
          });
        slot.releaseRoom = await this.roomSlots.acquire(room.id, slot.limit);
      }
      if (this.closing) return { finalTask: initialTask, rawOutput: '' };
      const current = this.stateStore.getTask(taskId);
      if (!current || !['running', 'queued'].includes(current.status))
        return { finalTask: current ?? initialTask, rawOutput: '' };
      if (slot.deferred) await this.prepare(plan, slot);
      if (slot.checkout?.previous) await slot.checkout.previous;
      if (this.closing) return { finalTask: current, rawOutput: '' };
      const ready = this.stateStore.getTask(taskId);
      if (!ready || !['running', 'queued'].includes(ready.status))
        return { finalTask: ready ?? current, rawOutput: '' };
      const prepared = slot.prepared!;
      const active =
        ready.status === 'running'
          ? ready
          : (this.stateStore.updateTask(taskId, {
              status: 'running',
              summary: undefined,
              heartbeatAt: new Date().toISOString(),
              worktreePath: prepared.worktreePath,
              worktreeBranch: prepared.worktreeBranch,
              integratedFrom: prepared.integratedFrom,
              sessionId:
                plan.dto.sessionId ??
                (plan.dto.routeMode === 'pass_through'
                  ? slot.session?.sessionId
                  : undefined),
            }) ?? ready);
      return await this.launch(
        plan,
        active,
        prepared,
        slot.session?.lastSummary,
      );
    } catch (error) {
      if (this.closing) return { finalTask: initialTask, rawOutput: '' };
      return this.fail(plan, initialTask, error);
    } finally {
      this.release(slot);
    }
  }

  private async launch(
    plan: DispatchPlan,
    activeTask: TaskRecord,
    prepared: PreparedWorkspace,
    priorSummary?: string,
  ) {
    const {
      room,
      agent,
      dto,
      taskId,
      internal,
      collaboration,
      parentTaskId: resolvedParentTaskId,
    } = plan;
    const {
      workingDir,
      nonIsolatedReason: isolationWarning,
      upstreamIntegrationWarning,
    } = prepared;
    const { routeMode } = dto;
    const step = collaboration?.step;
    if (isTerminalTaskStatus(activeTask.status))
      return { finalTask: activeTask, rawOutput: '' };
    if (step) this.collaborations.assertParent(resolvedParentTaskId);
    if (isManagedGoal(activeTask) && dto.collaboration) {
      return await this.collaborations.run(
        room,
        agent,
        activeTask,
        dto.collaboration,
      );
    }
    this.workspace.checkAssignment(plan, workingDir);
    const baseline = await this.workspace.setup(plan, activeTask, workingDir);
    if (this.closing) return { finalTask: activeTask, rawOutput: '' };
    // A queued item already appears in snapshots. Only the slot owner may replace the live step.
    let bubbleText =
      routeMode === 'delegated'
        ? '已接收主管派单，正在启动执行…'
        : '正在启动执行…';
    if (internal?.kind === 'review')
      bubbleText = `独立复查${internal.source.agentName}的改动`;
    if (internal?.kind === 'rework')
      bubbleText = `按${internal.source.review?.reviewerName ?? '复查员'}的反馈修复`;
    this.gateway.broadcast({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      roomId: room.id,
      agentId: agent.id,
      provider: agent.provider,
      taskId,
      status: 'thinking',
      bubbleText: isolationWarning || bubbleText,
      worktreeBranch: activeTask.worktreeBranch,
    });
    return await this.execution.executeAndFinalize(
      room,
      agent,
      dto,
      activeTask,
      workingDir,
      // A delegated run gets the team brief instead of the worker's unrelated last summary.
      internal || routeMode === 'delegated' ? undefined : priorSummary,
      baseline,
      upstreamIntegrationWarning,
      plan.continuing,
    );
  }

  private fail(
    { room, agent, taskId }: DispatchPlan,
    initialTask: TaskRecord,
    queueSetupErr: unknown,
  ) {
    const stopped = this.stateStore.getTask(taskId);
    if (stopped && isTerminalTaskStatus(stopped.status))
      return { finalTask: stopped, rawOutput: '' };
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
  }
}
