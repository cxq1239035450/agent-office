import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import {
  engineName,
  type AgentProfile,
  type CliProvider,
  type CollaborationTrace,
  type DispatchQueueNotice,
  type DispatchTaskRequest,
  type DispatchTaskResponse,
  type RoomConfig,
  type TaskPeerLink,
  type TaskRecord,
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
import {
  ROOM_CONSULT_LIMIT,
  RoomSlots,
  roomWorkerLimit,
  TaskScheduler,
} from './task-scheduler';
import { isTerminalTaskStatus } from './task-status';
import { EngineHealth, engineLimit } from './engine-health';

const engineFullNote = (engine: CliProvider, limit: number) =>
  `${engineName(engine)} 同时执行的任务已达上限（${limit} 个），本任务排队等待空位。需要立即开始时请派给其他引擎的成员。`;
const engineRestNote = (engine: CliProvider, restMs: number) =>
  `${engineName(engine)} 刚被限流，约 ${Math.ceil(restMs / 1000)} 秒后开始。需要立即开始时请派给其他引擎的成员。`;

type Slot = ReturnType<TaskScheduler['reserve']>;
interface Reservation {
  agent: Slot;
  checkout?: Slot;
  releaseRoom?: () => void;
  limited: boolean;
  limit: number;
  /** Key of the counting pool this run waits in. */
  pool: string;
  consult: boolean;
  /** Engine whose pool this run counts against; absent for the lead and for questions. */
  engine?: CliProvider;
  engineLimit: number;
  /** The engine was resting after a rate limit when the run was accepted. */
  resting: boolean;
  releaseEngine?: () => void;
  deferred: boolean;
  session?: AgentSessionRecord;
  prepared?: PreparedWorkspace;
}

/** Reserve synchronously, persist once, and release the agent, room and checkout on every exit. */
export class TaskDispatcher {
  private readonly scheduler = new TaskScheduler();
  private readonly sharedCheckout = new TaskScheduler();
  private readonly roomSlots = new RoomSlots();
  /** One pool per engine across all rooms: the account behind an engine is shared. */
  private readonly engineSlots = new RoomSlots();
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
    private readonly health: EngineHealth = new EngineHealth(),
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
    /** Set by the peer controller after its own checks, never copied from the HTTP request. */
    peer?: TaskPeerLink,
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
      peer,
    );
    if (plan.dto.dependsOn?.length) return this.dependencies.defer(plan);
    return this.enqueue(plan);
  }

  private reserve({
    room,
    agent,
    dto,
    internal,
    peer,
  }: DispatchPlan): Reservation {
    // A question must reach a colleague who is busy with their own task, so it has its own queue
    // and a small pool of its own instead of competing for the room's worker slots.
    const consult = peer?.kind === 'consult';
    const slot = this.scheduler.reserve(
      room.id + ':' + agent.id + (consult ? ':consult' : ''),
    );
    const limited = dto.routeMode === 'delegated' && !internal;
    const limit = consult ? ROOM_CONSULT_LIMIT : roomWorkerLimit();
    const pool = consult ? room.id + ':consult' : room.id;
    // Every specialist run counts against its engine, whoever started it. The lead is left out
    // because it waits for specialists while it runs, and so is a question for the same reason.
    const engine =
      agent.roleType === 'worker' && agent.id !== room.leadAgentId && !consult
        ? agent.provider
        : undefined;
    const perEngine = engineLimit();
    const resting = engine ? this.health.coolingFor(engine) > 0 : false;
    const releaseEngine =
      engine && !slot.previous && !resting
        ? this.engineSlots.tryAcquire(engine, perEngine)
        : undefined;
    const engineReady = !engine || Boolean(releaseEngine);
    // The engine comes first: a run that waits for it must not keep a room slot from members
    // on other engines.
    const releaseRoom =
      limited && !slot.previous && engineReady
        ? this.roomSlots.tryAcquire(pool, limit)
        : undefined;
    return {
      agent: slot,
      limited,
      limit,
      pool,
      consult,
      engine,
      engineLimit: perEngine,
      resting,
      releaseEngine,
      releaseRoom,
      deferred: Boolean(
        slot.previous || !engineReady || (limited && !releaseRoom),
      ),
    };
  }

  private release(slot: Reservation) {
    slot.checkout?.release();
    slot.releaseRoom?.();
    slot.releaseEngine?.();
    slot.agent.release();
  }

  /** Replaces the waiting note of a task that is still queued. */
  private waitingNote(taskId: string, summary: string) {
    if (this.stateStore.getTask(taskId)?.status === 'queued')
      this.stateStore.updateTask(taskId, { summary });
  }

  private async prepare(plan: DispatchPlan, slot: Reservation) {
    const { room, agent, dto, internal } = plan;
    // A member may have worked on another goal more recently. A follow-up receives
    // its own history instead of borrowing that session or its mutable checkout.
    const session = plan.goalTurnId
      ? undefined
      : this.stateStore.getAgentSession(room.id, agent.id);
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
    if (slot.consult)
      return isQueuedBehindActive || waitsForRoom
        ? {
            reason: isQueuedBehindActive ? 'agent_busy' : 'room_limit',
            ahead: isQueuedBehindActive ? 1 : this.roomSlots.waiting(slot.pool),
            message: isQueuedBehindActive
              ? `${agent.name}正在回答另一个咨询，本次咨询排队等待。`
              : `工作室同时进行的咨询已达上限（${workerLimit} 个），本次咨询排队等待。`,
          }
        : undefined;
    if (!isQueuedBehindActive && slot.engine && !slot.releaseEngine)
      return slot.resting
        ? {
            reason: 'engine_cooldown',
            ahead: this.engineSlots.waiting(slot.engine),
            message: engineRestNote(
              slot.engine,
              this.health.coolingFor(slot.engine),
            ),
          }
        : {
            reason: 'engine_limit',
            ahead: this.engineSlots.waiting(slot.engine),
            message: engineFullNote(slot.engine, slot.engineLimit),
          };
    return isQueuedBehindActive
      ? this.agentQueueNotice(room, agent, taskId)
      : waitsForRoom
        ? {
            reason: 'room_limit',
            ahead: this.roomSlots.waiting(slot.pool),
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
      peer,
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
      goalId: dto.goalId,
      mandate: dto.mandate,
      handoff,
      peer,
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
      // The arrow starts at whoever handed the work over: the lead, or the asking colleague.
      const sender = room.agents.find(
        (a) => a.id === (peer ? peer.fromAgentId : room.leadAgentId),
      );
      if (sender) {
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp: now,
          roomId: room.id,
          agentId: sender.id,
          provider: sender.provider,
          taskId: resolvedParentTaskId,
          status: 'delegating',
          targetAgentId: agent.id,
          bubbleText: `${peer ? (peer.kind === 'consult' ? '咨询' : '转交') : '派发任务'} → ${agent.name}`,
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
    const { taskId } = plan;
    try {
      if (slot.agent.previous) await slot.agent.previous;
      if (this.closing) return { finalTask: initialTask, rawOutput: '' };
      if (slot.engine && !slot.releaseEngine) {
        const rest = this.health.coolingFor(slot.engine);
        if (rest > 0) {
          this.waitingNote(taskId, engineRestNote(slot.engine, rest));
          await this.health.rested(slot.engine);
          if (this.closing) return { finalTask: initialTask, rawOutput: '' };
        }
        if (this.engineSlots.active(slot.engine) >= slot.engineLimit)
          this.waitingNote(
            taskId,
            engineFullNote(slot.engine, slot.engineLimit),
          );
        slot.releaseEngine = await this.engineSlots.acquire(
          slot.engine,
          slot.engineLimit,
        );
        if (this.closing) return { finalTask: initialTask, rawOutput: '' };
      }
      if (slot.limited && !slot.releaseRoom) {
        if (
          slot.agent.previous &&
          this.roomSlots.active(slot.pool) >= slot.limit
        )
          this.stateStore.updateTask(taskId, {
            summary: slot.consult
              ? `工作室同时进行的咨询已达上限（${slot.limit} 个），排队等待。`
              : `工作室同时执行的专员任务已达上限（${slot.limit} 个），排队等待空位。`,
          });
        slot.releaseRoom = await this.roomSlots.acquire(slot.pool, slot.limit);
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
      peer,
      parentTaskId: resolvedParentTaskId,
    } = plan;
    const {
      workingDir,
      nonIsolatedReason: isolationWarning,
      upstreamIntegrationWarning,
      includeNote,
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
    if (includeNote && activeTask.logPath)
      void this.stateStore
        .appendTaskSpillLog(
          activeTask.logPath,
          '[工作树] ' + includeNote + '\n',
          'stdout',
        )
        .catch(() => {});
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
    if (peer)
      bubbleText =
        peer.kind === 'consult'
          ? `回答${peer.fromAgentName}的咨询`
          : `已接收${peer.fromAgentName}转交的任务，正在启动执行…`;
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
      plan.goalTurnId,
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
