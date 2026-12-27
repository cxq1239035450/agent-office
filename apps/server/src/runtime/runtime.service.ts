import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentProfile,
  CliProvider,
  CliRuntimeAdapter,
  CollaborationTrace,
  DispatchQueueNotice,
  DispatchTaskRequest,
  DispatchTaskResponse,
  ProviderAvailability,
  RoomConfig,
  RunTaskRequest,
  RunTaskResult,
  TaskDetailResponse,
  DeliverySummary,
  TaskLogRecallResult,
  TaskRecord,
  WaitForTasksRequest,
  WaitForTasksResult,
  WorktreeDiffFile,
  WorktreeMergeResult,
} from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { MemoryService } from '../memory/memory.service';
import { StateStoreService } from '../store/state-store.service';
import { AntigravityAdapter } from './antigravity.adapter';
import { ApprovalService } from './approval.service';
import { CodexAdapter } from './codex.adapter';
import {
  CollaborationCoordinator,
  interruptedTrace,
  isManagedGoal,
} from './collaboration-coordinator';
import { readSwarmStep, swarmText } from './collaboration-protocol';
import { FactoryAdapter } from './factory.adapter';
import { FanInBarrierCoordinator, MAX_PROMPT_LENGTH } from './fan-in-barrier';
import { safeProbe } from './provider-diagnostics';
import {
  QualityReview,
  hasReviewRole,
  type ReviewDispatch,
} from './quality-review';
import { RoomSlots, roomWorkerLimit, TaskScheduler } from './task-scheduler';
import {
  buildStoredReport,
  buildTeamBrief,
  DELIVERY_REPORT_FORMAT,
  extractFinalMessage,
  formatChangedFilesBrief,
  isBlockedUpstreamDelivery,
  normalizeHandoffMetadata,
} from './team-brief';
import {
  ACTIVE_TASK_STATUSES,
  isTerminalTaskStatus,
  isDeliverySettled,
  type TaskSettlement,
} from './task-status';
import { buildDeliverySummary } from './delivery-summary';
import { TaskWaitCoordinator } from './task-wait';
import { WatchdogService } from './watchdog.service';
import { WorktreeJanitor } from './worktree-janitor';
import { WorktreeMergeFacade } from './worktree-merge.facade';
import { runProjectEnvironment } from './project-environment';
import { prepareTaskScratch, removeTaskScratch } from './task-scratch';
import {
  WorktreeService,
  type UpstreamWorktreeSource,
} from './worktree.service';

export type { WaitForTasksResult } from '@agent-office/shared';

const MAX_DEPENDENCIES = 20;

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
  /** Caps concurrently executing delegated worker runs per room; reviews and reworks bypass it. */
  private readonly roomSlots = new RoomSlots();
  /** Non-Git workspaces share a writable checkout. The router must never occupy this slot. */
  private readonly sharedCheckout = new TaskScheduler();
  /** Release hooks of tasks waiting for their dependencies, so shutdown can drop them. */
  private readonly dependencyWaits = new Set<() => void>();
  private readonly quality: QualityReview;
  private readonly collaborations: CollaborationCoordinator;
  private readonly barriers: FanInBarrierCoordinator;
  private readonly waits: TaskWaitCoordinator;
  private readonly merges: WorktreeMergeFacade;
  private readonly janitor: WorktreeJanitor;
  /** Single delegated replies (no parent task) held until their independent review settles. */
  private readonly pendingSingleReplies = new Map<string, RoomConfig>();
  private readonly unsubscribeStateChange?: () => void;
  private providersCache: {
    value: Record<CliProvider, ProviderAvailability>;
    expiresAt: number;
  } | null = null;
  private providersInFlight: Promise<
    Record<CliProvider, ProviderAvailability>
  > | null = null;

  constructor(
    private readonly gateway: OfficeGateway,
    private readonly stateStore: StateStoreService,
    private readonly worktreeService: WorktreeService,
    private readonly watchdog: WatchdogService,
    @Optional() memoryService?: MemoryService,
    @Optional() approvalService?: ApprovalService,
  ) {
    this.memory = memoryService ?? new MemoryService();
    this.quality = new QualityReview(
      stateStore,
      worktreeService,
      (room, agent, dto, id, context) =>
        this.dispatchTask(room, agent, dto, id, context),
      (id) => this.barriers.isPending(id),
    );
    this.approvals =
      approvalService ??
      new ApprovalService(gateway, stateStore, watchdog, this.memory);
    this.adapters = {
      antigravity: new AntigravityAdapter(),
      codex: new CodexAdapter(),
      factory: new FactoryAdapter(),
    };
    this.collaborations = new CollaborationCoordinator({
      store: stateStore,
      gateway,
      quality: this.quality,
      approvals: this.approvals,
      watchdog,
      adapter: (provider) => this.adapters[provider],
      currentRoom: (room) => this.resolveLatestRoom(room),
      fingerprint: (room, path) =>
        this.worktreeService.reviewFingerprint(room.folderPath, path),
      dispatch: (room, agent, dto, trace) =>
        this.dispatchTask(
          room,
          agent,
          dto,
          undefined,
          undefined,
          undefined,
          trace,
        ),
      stop: (task) =>
        this.stopAgentTask(task.provider, task.roomId, task.agentId, task.id),
    });
    const settlement: TaskSettlement = {
      latest: (task) => this.quality.latest(task),
      settled: (task) => this.settled(task),
    };
    this.barriers = new FanInBarrierCoordinator(
      gateway,
      stateStore,
      (room, lead, req) =>
        this.dispatchTask(room, lead, {
          ...req,
          routeMode: 'router',
          async: true,
        }),
      settlement,
      (room) => this.resolveLatestRoom(room),
    );
    this.waits = new TaskWaitCoordinator(
      gateway,
      stateStore,
      watchdog,
      this.barriers,
      settlement,
    );
    this.merges = new WorktreeMergeFacade(gateway, stateStore, worktreeService);
    this.janitor = new WorktreeJanitor(stateStore, worktreeService);
    this.unsubscribeStateChange = this.stateStore.onStateChange(() => {
      this.barriers.scheduleEvaluation();
      this.flushPendingSingleReplies();
    });
  }

  private readonly preparing = new Map<string, AbortController>();

  onModuleInit(): void {
    this.janitor.start();
  }

  /**
   * Shutdown: stop timers and in-memory waits first, then kill every CLI child tree so no
   * codex/agy process outlives the server. Interrupted tasks are failed by store recovery on the
   * next start, so nothing here touches the (possibly already closing) database.
   */
  async onModuleDestroy(): Promise<void> {
    this.collaborations.shutdown();
    for (const controller of this.preparing.values()) controller.abort();
    for (const release of Array.from(this.dependencyWaits)) release();
    // Partial approval test doubles may omit clearTimers.
    this.approvals.clearTimers?.();
    this.quality.shutdown();
    this.unsubscribeStateChange?.();
    this.janitor.stop();
    this.waits.releaseAll();
    this.barriers.clear();
    // Partial watchdog test doubles may omit unregisterAll.
    this.watchdog.unregisterAll?.();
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
    this.providersCache = null;
  }

  getCachedProviders(allowStale = false) {
    if (
      this.providersCache &&
      (allowStale || Date.now() < this.providersCache.expiresAt)
    ) {
      return this.providersCache.value;
    }
    return null;
  }

  async checkProviders(force = false) {
    const cached = this.getCachedProviders();
    if (cached && !force) return cached;
    if (!this.providersInFlight) {
      this.providersInFlight = Promise.all([
        safeProbe(this.adapters.antigravity),
        safeProbe(this.adapters.codex),
        safeProbe(this.adapters.factory),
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
    internal?: ReviewDispatch,
    /** Placeholder record of a task that waited for its dependencies. */
    existing?: TaskRecord,
    /** Private controller metadata, never copied from the HTTP request. */
    stepTrace?: CollaborationTrace,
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
    if (
      routeMode === 'delegated' &&
      (agent.id === room.leadAgentId || agent.roleType !== 'worker')
    ) {
      throw new BadRequestException(
        '主管只能派单给专员，不能将子任务排在自己的队列中。',
      );
    }
    const collaboration =
      existing?.collaboration ??
      stepTrace ??
      this.collaborations.prepare(
        room,
        agent,
        dto,
        Boolean(internal || existing),
      );
    const step = collaboration?.step;
    if (step) this.collaborations.assertParent(dto.parentTaskId);
    if (dto.hive) {
      if (
        routeMode !== 'router' ||
        agent.id !== room.leadAgentId ||
        agent.roleType !== 'lead' ||
        dto.parentTaskId ||
        internal
      ) {
        throw new BadRequestException('蜂巢模式仅适用于发给主管的新任务。');
      }
      const workers = room.agents.filter(
        (a) => a.roleType === 'worker' && a.id !== agent.id,
      );
      if (workers.length < 2)
        throw new BadRequestException(
          '蜂巢模式需要至少两名专员。请补充团队或切回常规模式。',
        );
      dto = {
        ...dto,
        mandate: [
          dto.mandate,
          '[蜂巢模式]',
          `先用 list_room_agents 核对成员和在途任务。当前有 ${workers.length} 名专员，工作室并发上限 ${roomWorkerLimit()}。不重复派发在途工作。`,
          '可独立执行的部分优先用 delegate_batch 一次派给 2–8 名不同专员，分别写清职责、互不重叠的 expectedFiles、验收方法和交接信息。工具不可用时用 delegate_task(wait=false, isolateWorktree=true) 分别派发。简单问题直接答复，不为凑人数拆单。',
          '有依赖的部分用 delegate_task(dependsOn) 串联。批次部分受理时保留已返回的任务 ID，核实缺项后再处理。立即用 wait_for_tasks 等待已受理的全部 ID。汇总最新返工版本、验证证据及待处理问题，保留人工审批和合并边界。',
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }
    const resolvedParentTaskId = existing
      ? existing.parentTaskId
      : this.resolveParentTaskId(room, dto, routeMode);
    if (
      resolvedParentTaskId &&
      !step &&
      !internal &&
      routeMode === 'delegated'
    ) {
      const parent = this.stateStore.getTask(resolvedParentTaskId);
      if (parent?.collaboration && parent.collaboration.mode !== 'supervisor') {
        throw new BadRequestException(
          '本次协作的分工由系统管理，不能额外派单。',
        );
      }
    }
    const handoff = existing?.handoff ?? normalizeHandoffMetadata(dto);

    if (!existing && dto.dependsOn?.length) {
      const dependencies = this.validateDependencies(
        room,
        dto.dependsOn,
        routeMode,
        internal,
        taskId,
      );
      return this.deferUntilDependencies(
        room,
        agent,
        { ...dto, prompt: cleanPrompt, routeMode },
        taskId,
        resolvedParentTaskId,
        dependencies,
        handoff,
        collaboration,
      );
    }

    const agentKey = `${room.id}:${agent.id}`;
    const slot = this.scheduler.reserve(agentKey);
    const prevQueue = slot.previous;
    const limited = routeMode === 'delegated' && !internal;
    const workerLimit = roomWorkerLimit();
    let releaseRoomSlot =
      limited && !prevQueue
        ? this.roomSlots.tryAcquire(room.id, workerLimit)
        : undefined;
    let checkoutSlot: ReturnType<TaskScheduler['reserve']> | undefined;
    try {
      const isQueuedBehindActive = Boolean(prevQueue);
      const waitsForRoom = limited && !isQueuedBehindActive && !releaseRoomSlot;
      // Queued tasks resolve their workspace and session once they own both slots.
      const deferred = isQueuedBehindActive || waitsForRoom;

      const hasReviewer = room.agents.some(hasReviewRole);
      const shouldIsolate =
        !step?.readOnly &&
        agent.roleType === 'worker' &&
        (dto.isolateWorktree !== false ||
          hasReviewer ||
          room.projectEnvironment === true);
      let immediateSession = this.stateStore.getAgentSession(room.id, agent.id);
      const prepare = async (
        session?: typeof immediateSession,
      ): Promise<
        Awaited<ReturnType<WorktreeService['prepareWorkerWorkspace']>>
      > => {
        if (internal) {
          const { source, kind, fingerprint } = internal;
          const workingDir = source.worktreePath!;
          if (
            (await this.worktreeService.reviewFingerprint(
              room.folderPath,
              workingDir,
            )) !== fingerprint
          ) {
            throw new BadRequestException(
              '复查版本已变化，已停止执行，请重新复查。',
            );
          }
          return {
            workingDir,
            isolated: true,
            worktreePath: kind === 'rework' ? workingDir : undefined,
            worktreeBranch:
              kind === 'rework' ? source.worktreeBranch : undefined,
            integratedFrom:
              kind === 'rework' ? source.integratedFrom : undefined,
          };
        }
        if (!shouldIsolate)
          return { workingDir: room.folderPath, isolated: false };
        const reuse =
          routeMode === 'pass_through' &&
          session?.worktreePath &&
          !this.quality.busy(session.worktreePath);
        // For delegated downstream tasks with `dependsOn`, synthesize independently passed
        // unmerged upstream worktrees (including transitive integrated ancestors in topological
        // order) into an internal base commit so integration QA can run `verifyCommand` directly
        // in-place while diff/review/merge remain scoped to its own edits.
        const dependencyIds = existing?.dependsOn ?? dto.dependsOn ?? [];
        const upstreamSources: UpstreamWorktreeSource[] = [];
        if (routeMode === 'delegated' && !reuse && dependencyIds.length > 0) {
          const visited = new Set<string>();
          const collectUpstream = (ids: string[]) => {
            for (const rawDep of this.stateStore.getTasksByIds(ids)) {
              if (rawDep.roomId !== room.id) continue;
              const dep = this.quality.latest(rawDep);
              if (visited.has(dep.id)) continue;
              visited.add(dep.id);
              if (
                dep.status !== 'completed' ||
                dep.review?.status !== 'passed' ||
                dep.mergedAt ||
                !dep.worktreePath ||
                !existsSync(dep.worktreePath)
              ) {
                continue;
              }
              if (dep.integratedFrom?.length) {
                collectUpstream(dep.integratedFrom);
              }
              upstreamSources.push({
                taskId: dep.id,
                agentName: dep.agentName,
                worktreePath: dep.worktreePath,
              });
            }
          };
          collectUpstream(dependencyIds);
        }
        const prepared = await this.worktreeService.prepareWorkerWorkspace(
          room,
          agent,
          taskId,
          reuse
            ? { path: session.worktreePath, branch: session.worktreeBranch }
            : undefined,
          upstreamSources.length > 0 ? upstreamSources : undefined,
        );
        if (
          step?.kind === 'candidate' &&
          (!prepared.isolated ||
            !prepared.worktreePath ||
            prepared.workingDir === room.folderPath)
        ) {
          throw new BadRequestException(
            '代码竞争需要独立 Git 工作树。请先完成 Git 初始化和首次提交，或选择只读方案。',
          );
        }
        if (!prepared.worktreePath && room.projectEnvironment) {
          throw new BadRequestException(
            '自动准备环境需要独立 Git 工作树，未在主目录执行项目脚本。',
          );
        }
        if (
          !prepared.worktreePath &&
          hasReviewer &&
          room.agents.some((a) => hasReviewRole(a) && a.model)
        ) {
          throw new BadRequestException(
            '独立复查需要可用的 Git 工作树。请确认项目已初始化 Git、至少有一次提交且当前用户可访问仓库。',
          );
        }
        if (prepared.nonIsolatedReason && dto.isolateWorktree === false) {
          return {
            ...prepared,
            nonIsolatedReason:
              '当前工作区尚未初始化 Git 提交，将按请求在共享主目录执行。',
          };
        }
        return prepared;
      };

      // When the agent is idle, prepare workspace immediately so callers receive worktreePath right away.
      // When queued behind an active run on the same agent, defer workspace/session lookup until the prior run finishes.
      let immediatePrepared:
        | Awaited<ReturnType<WorktreeService['prepareWorkerWorkspace']>>
        | undefined;

      if (!deferred) {
        immediatePrepared = await prepare(immediateSession);
      }

      // Explicit non-isolated legacy dispatches keep their original opt-out semantics.
      const needsCheckoutSlot = (warning?: string) =>
        Boolean(
          warning &&
          dto.isolateWorktree !== false &&
          !internal &&
          agent.roleType === 'worker',
        );
      if (needsCheckoutSlot(immediatePrepared?.nonIsolatedReason)) {
        checkoutSlot = this.sharedCheckout.reserve(room.id);
      }
      const initialSessionId =
        dto.sessionId ??
        (!deferred && routeMode === 'pass_through'
          ? immediateSession?.sessionId
          : undefined);

      const queue: DispatchQueueNotice | undefined = isQueuedBehindActive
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
        worktreePath: immediatePrepared?.worktreePath,
        worktreeBranch: immediatePrepared?.worktreeBranch,
        integratedFrom: immediatePrepared?.integratedFrom,
        sessionId: initialSessionId,
        heartbeatAt: now,
        createdAt: existing?.createdAt ?? now,
      };

      if (existing) {
        Object.assign(
          initialTask,
          this.stateStore.updateTask(taskId, {
            status: initialTask.status,
            summary: initialTask.summary,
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
        this.stateStore.createTask(initialTask);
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

      const runInQueue = async (): Promise<{
        finalTask: TaskRecord;
        rawOutput: string;
      }> => {
        if (prevQueue) {
          await prevQueue.catch(() => {});
        }
        try {
          if (limited && !releaseRoomSlot) {
            if (
              isQueuedBehindActive &&
              this.roomSlots.active(room.id) >= workerLimit
            )
              this.stateStore.updateTask(taskId, {
                summary: `工作室同时执行的专员任务已达上限（${workerLimit} 个），排队等待空位。`,
              });
            releaseRoomSlot = await this.roomSlots.acquire(
              room.id,
              workerLimit,
            );
          }
          // Check if cancelled while waiting in queue
          const current = this.stateStore.getTask(taskId);
          if (!current || current.status === 'cancelled') {
            return {
              finalTask: current ?? initialTask,
              rawOutput: '',
            };
          }

          let workingDir = immediatePrepared?.workingDir ?? room.folderPath;
          let isolationWarning = immediatePrepared?.nonIsolatedReason;
          let upstreamIntegrationWarning =
            immediatePrepared?.upstreamIntegrationWarning;
          let activeTask = current;
          let priorSummary = immediateSession?.lastSummary;

          if (deferred) {
            immediateSession = this.stateStore.getAgentSession(
              room.id,
              agent.id,
            );
            priorSummary = immediateSession?.lastSummary;
            const preparedAfterWait = await prepare(immediateSession);
            if (needsCheckoutSlot(preparedAfterWait.nonIsolatedReason)) {
              checkoutSlot = this.sharedCheckout.reserve(room.id);
            }
            if (checkoutSlot?.previous) {
              await checkoutSlot.previous;
            }
            // Cancellation may arrive while a checkout is prepared or queued.
            const afterWait = this.stateStore.getTask(taskId);
            if (!afterWait || isTerminalTaskStatus(afterWait.status))
              return { finalTask: afterWait ?? current, rawOutput: '' };

            workingDir = preparedAfterWait.workingDir;
            isolationWarning = preparedAfterWait.nonIsolatedReason;
            upstreamIntegrationWarning =
              preparedAfterWait.upstreamIntegrationWarning;
            const resolvedSessionId =
              dto.sessionId ??
              (routeMode === 'pass_through'
                ? immediateSession?.sessionId
                : undefined);

            activeTask =
              this.stateStore.updateTask(taskId, {
                status: 'running',
                summary: undefined,
                worktreePath: preparedAfterWait.worktreePath,
                worktreeBranch: preparedAfterWait.worktreeBranch,
                integratedFrom: preparedAfterWait.integratedFrom,
                sessionId: resolvedSessionId,
                heartbeatAt: new Date().toISOString(),
              }) ?? current;
          }

          if (!deferred && checkoutSlot?.previous) {
            await checkoutSlot.previous;
            const next = this.stateStore.getTask(taskId);
            if (!next || isTerminalTaskStatus(next.status))
              return { finalTask: next ?? current, rawOutput: '' };
            activeTask =
              this.stateStore.updateTask(taskId, {
                status: 'running',
                summary: undefined,
                heartbeatAt: new Date().toISOString(),
              }) ?? next;
          }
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
          if (
            !internal &&
            !collaboration?.readOnly &&
            this.quality.busy(workingDir)
          ) {
            throw new BadRequestException(
              '该目录正在复查或合并，暂时不能修改。',
            );
          }
          if (internal) {
            // Review and queue waits can outlive the assignment or a member's model selection.
            const live = this.resolveLatestRoom(room).agents.find(
              (member) => member.id === agent.id,
            );
            const liveModelMismatch =
              internal.kind === 'rework' && live?.model === undefined
                ? !internal.source.model
                : live?.model !== agent.model;
            const reviewerRoleInvalid =
              internal.kind === 'review' &&
              !(
                (live && hasReviewRole(live)) ||
                (internal.fallbackReviewer === true &&
                  live &&
                  live.roleType === 'worker' &&
                  live.id !== room.leadAgentId &&
                  live.id !== internal.source.agentId)
              );
            if (
              !live ||
              live.roleType !== 'worker' ||
              live.provider !== agent.provider ||
              liveModelMismatch ||
              live.reasoningEffort !== agent.reasoningEffort ||
              reviewerRoleInvalid
            ) {
              throw new BadRequestException(
                '执行人或模型配置已变化，已停止自动处理，请核对成员配置。',
              );
            }
          }
          let baseline = '';
          if (
            room.projectEnvironment === true &&
            activeTask.worktreePath &&
            internal?.kind !== 'review'
          ) {
            const controller = new AbortController();
            this.preparing.set(taskId, controller);
            const progress = (message: string) => {
              if (controller.signal.aborted) return;
              const timestamp = new Date().toISOString();
              this.stateStore.updateTask(taskId, {
                heartbeatAt: timestamp,
                summary: message,
              });
              this.gateway.broadcast({
                id: randomUUID(),
                timestamp,
                roomId: room.id,
                agentId: agent.id,
                taskId,
                provider: agent.provider,
                status: 'thinking',
                bubbleText: message,
              });
              if (activeTask.logPath)
                void this.stateStore
                  .appendTaskSpillLog(
                    activeTask.logPath,
                    '[开发环境] ' + message + '\n',
                    'stdout',
                  )
                  .catch(() => {});
            };
            try {
              baseline = await this.worktreeService.describeBaseline(
                room.folderPath,
                workingDir,
              );
              progress(baseline);
              const setup = await runProjectEnvironment(
                workingDir,
                'setup',
                controller.signal,
                progress,
              );
              const failed = setup.find((c) => c.status === 'failed');
              if (failed)
                throw new Error(
                  '开发环境准备失败：' + failed.name + ' ' + failed.evidence,
                );
              if (controller.signal.aborted) throw new Error('环境准备已取消');
              progress('环境就绪 · ' + setup.map((c) => c.name).join('、'));
            } finally {
              this.preparing.delete(taskId);
            }
          }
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
          return await this.executeAndFinalize(
            room,
            agent,
            dto,
            activeTask,
            workingDir,
            // A delegated run gets the team brief instead of the worker's unrelated last summary.
            internal || routeMode === 'delegated' ? undefined : priorSummary,
            baseline,
            upstreamIntegrationWarning,
          );
        } catch (queueSetupErr) {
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
        } finally {
          checkoutSlot?.release();
          releaseRoomSlot?.();
          slot.release();
        }
      };

      const execution = runInQueue();

      if (dto.async) {
        execution.catch(() => {
          // Fully handled inside runInQueue / executeAndFinalize
        });
        return queue ? { task: initialTask, queue } : { task: initialTask };
      }

      const { finalTask, rawOutput } = await execution;
      return {
        task: finalTask,
        output: rawOutput,
      };
    } catch (error) {
      checkoutSlot?.release();
      releaseRoomSlot?.();
      slot.release();
      throw error;
    }
  }

  /** Uses an explicit parent; otherwise links to the lead's running task only when it is unambiguous. */
  private resolveParentTaskId(
    room: RoomConfig,
    dto: DispatchTaskRequest,
    routeMode: TaskRecord['routeMode'],
  ): string | undefined {
    if (dto.parentTaskId) {
      const parent = this.stateStore.getTask(dto.parentTaskId);
      if (!parent || parent.roomId !== room.id) {
        throw new BadRequestException('关联的上级任务不在当前工作室。');
      }
      return parent.id;
    }
    if (routeMode !== 'delegated') return undefined;
    const active = this.stateStore
      .listRoomTasks(room.id, 25)
      .filter(
        (t) =>
          t.agentId === room.leadAgentId &&
          (t.status === 'running' || t.status === 'waiting_approval'),
      );
    return active.length === 1 ? active[0].id : undefined;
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

  private validateDependencies(
    room: RoomConfig,
    ids: string[],
    routeMode: TaskRecord['routeMode'],
    internal?: ReviewDispatch,
    selfTaskId?: string,
  ): TaskRecord[] {
    if (routeMode !== 'delegated' || internal)
      throw new BadRequestException('只有主管派给专员的任务可以设置依赖。');
    const unique = Array.from(
      new Set(ids.map((id) => id.trim()).filter(Boolean)),
    );
    if (selfTaskId && unique.includes(selfTaskId)) {
      throw new BadRequestException('任务不能依赖自身。');
    }
    if (unique.length > MAX_DEPENDENCIES)
      throw new BadRequestException(
        `一个任务最多依赖 ${MAX_DEPENDENCIES} 个任务。`,
      );
    const found = new Map(
      this.stateStore.getTasksByIds(unique).map((t) => [t.id, t] as const),
    );
    return unique.map((id) => {
      const task = found.get(id);
      if (!task || task.roomId !== room.id)
        throw new BadRequestException(`依赖的任务 ${id} 不在当前工作室。`);
      if (
        task.agentId === room.leadAgentId &&
        !isTerminalTaskStatus(task.status)
      ) {
        throw new BadRequestException(
          '不能依赖尚未结束的主管任务，否则主管和专员会互相等待。',
        );
      }
      return task;
    });
  }

  /**
   * Records a queued placeholder right away so the lead can wait on or chain the task, then
   * starts it through the normal dispatch path once every dependency settles and was accepted.
   */
  private async deferUntilDependencies(
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest & { routeMode: TaskRecord['routeMode'] },
    taskId: string,
    parentTaskId: string | undefined,
    dependencies: TaskRecord[],
    handoff?: TaskRecord['handoff'],
    collaboration?: CollaborationTrace,
  ): Promise<DispatchTaskResponse> {
    const now = new Date().toISOString();
    const pending = dependencies.filter((dep) => !this.settled(dep));
    const waitingText = pending.length
      ? `等待上游任务完成：${pending.map((d) => d.agentName).join('、')}`
      : '正在核对上游任务结果';
    const placeholder: TaskRecord = {
      collaboration,
      id: taskId,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      provider: agent.provider,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      routeMode: dto.routeMode,
      parentTaskId,
      mandate: dto.mandate,
      handoff,
      prompt: dto.prompt,
      status: 'queued',
      summary: waitingText,
      dependsOn: dependencies.map((d) => d.id),
      heartbeatAt: now,
      createdAt: now,
    };
    placeholder.logPath = await this.stateStore.initTaskSpillLog(
      room.folderPath,
      placeholder,
      agent.model,
    );
    if (collaboration?.step) this.collaborations.assertParent(parentTaskId);
    this.stateStore.createTask(placeholder);
    const lead = room.agents.find((a) => a.id === room.leadAgentId);
    if (lead)
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: now,
        roomId: room.id,
        agentId: lead.id,
        provider: lead.provider,
        taskId: parentTaskId,
        status: 'delegating',
        targetAgentId: agent.id,
        bubbleText: `派发任务 → ${agent.name}（等待上游）`,
      });

    const started = this.awaitDependencies(placeholder).then(
      async (blocker): Promise<DispatchTaskResponse | undefined> => {
        const current = this.stateStore.getTask(taskId);
        if (!current || current.status !== 'queued') return undefined;
        if (blocker) {
          const failedAt = new Date().toISOString();
          this.stateStore.updateTask(taskId, {
            status: 'failed',
            error: blocker,
            summary: blocker,
            heartbeatAt: failedAt,
            completedAt: failedAt,
          });
          this.gateway.broadcast({
            id: randomUUID(),
            timestamp: failedAt,
            roomId: room.id,
            agentId: agent.id,
            provider: agent.provider,
            taskId,
            status: 'error',
            bubbleText: '上游任务未通过，本任务未启动',
            detail: blocker,
          });
          return undefined;
        }
        const live = this.resolveLatestRoom(room);
        const profile = live.agents.find((member) => member.id === agent.id);
        // Keep the recorded execution identity trustworthy for independent review.
        if (
          !profile ||
          profile.roleType !== 'worker' ||
          profile.provider !== current.provider ||
          profile.model !== current.model ||
          profile.reasoningEffort !== current.reasoningEffort
        ) {
          throw new BadRequestException(
            '等待依赖期间执行人或模型已变化，请核对后重新派单。',
          );
        }
        return this.dispatchTask(
          live,
          profile,
          dto,
          taskId,
          undefined,
          current,
        );
      },
    );
    const failSafely = (error: unknown) => {
      const latest = this.stateStore.getTask(taskId);
      if (!latest || isTerminalTaskStatus(latest.status)) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      const failedAt = new Date().toISOString();
      this.stateStore.updateTask(taskId, {
        status: 'failed',
        error: errMsg,
        summary: errMsg,
        heartbeatAt: failedAt,
        completedAt: failedAt,
      });
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: failedAt,
        roomId: room.id,
        agentId: agent.id,
        provider: agent.provider,
        taskId,
        status: 'error',
        bubbleText: `下游启动失败: ${errMsg.slice(0, 36)}`,
        detail: errMsg,
      });
    };
    if (!dto.async) {
      const result = await started.catch((error: unknown) => {
        failSafely(error);
        return undefined;
      });
      return result ?? { task: this.stateStore.getTask(taskId) ?? placeholder };
    }
    started.catch(failSafely);
    if (!pending.length) return { task: placeholder };
    return {
      task: placeholder,
      queue: {
        reason: 'dependencies',
        ahead: pending.length,
        message: `${waitingText}。上游全部完成并通过复查后自动开始，并附上它们的交付报告。`,
      },
    };
  }

  /**
   * Resolves once every dependency settles: undefined when all were accepted, otherwise the reason
   * the task must not start. Also resolves (with no effect) when the task stops waiting.
   */
  private awaitDependencies(task: TaskRecord): Promise<string | undefined> {
    const ids = task.dependsOn ?? [];
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: string | undefined) => {
        if (done) return;
        done = true;
        unsubscribe();
        this.dependencyWaits.delete(release);
        resolve(value);
      };
      const release = () => finish('服务正在关闭，任务未启动。');
      const check = () => {
        if (done) return;
        const self = this.stateStore.getTask(task.id);
        if (!self || self.status !== 'queued') return finish(undefined);
        const deps = this.stateStore.getTasksByIds(ids);
        if (deps.length !== ids.length)
          return finish('依赖的任务已不存在，本任务未启动。');
        const settledDeps = deps.filter((dep) => this.settled(dep));
        // Fail fast as soon as any settled dependency is rejected instead of waiting on unrelated peers.
        for (const rawDep of settledDeps) {
          const dep = this.quality.latest(rawDep);
          if (
            dep.status !== 'completed' ||
            (dep.review !== undefined && dep.review.status !== 'passed')
          ) {
            return finish(
              `上游任务「${dep.agentName}」未通过（${dep.status}${dep.review ? '，复查 ' + dep.review.status : ''}），本任务未启动。请主管确认后重新派单。`,
            );
          }
          const blockedDelivery = isBlockedUpstreamDelivery(dep);
          if (blockedDelivery.blocked) {
            return finish(
              `上游任务「${dep.agentName}」交付结论为受阻且无业务改动（${blockedDelivery.reason ?? '受阻'}），本任务未启动。请主管确认后重新派单。`,
            );
          }
        }
        if (settledDeps.length < deps.length) return;
        finish(undefined);
      };
      this.dependencyWaits.add(release);
      const unsubscribe = this.stateStore.onStateChange(check);
      check();
    });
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
      ...(task.model ? { model: task.model } : {}),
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
    if (taskId && this.quality.cancelVerification(roomId, agentId, taskId))
      return;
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
    for (const t of active) this.preparing.get(t.id)?.abort();
    this.cancelTasks(active, now);
    this.approvals.closePendingApprovals(
      roomId,
      '任务已停止，审批自动关闭',
      active.map((t) => t.id),
    );

    const runningProviders = new Set(active.map((t) => t.provider));
    if (!runningProviders.size) runningProviders.add(provider);
    await Promise.all(
      Array.from(runningProviders, (engine) =>
        this.adapters[engine]?.stopTask(roomId, agentId, taskId),
      ),
    );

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
    const active = this.stateStore
      .listActiveTasks()
      .filter((t) => t.roomId === roomId);
    const now = new Date().toISOString();

    this.barriers.dropRoom(roomId);
    this.cancelTasks(active, now);
    this.approvals.closePendingApprovals(roomId, '工作区已停止，审批自动关闭');
    this.waits.releaseRoom(roomId);

    const targets = new Map<
      string,
      { agentId: string; provider: CliProvider }
    >();
    for (const t of active) {
      targets.set(`${t.provider}:${t.agentId}`, {
        agentId: t.agentId,
        provider: t.provider,
      });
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
      this.collaborations.cancel(t.id);
      this.barriers.drop(t.id);
      this.stateStore.updateTask(t.id, {
        status: 'cancelled',
        ...(t.collaboration && {
          collaboration: interruptedTrace(t.collaboration),
        }),
        error: '已手动停止任务',
        completedAt: nowIso,
        heartbeatAt: nowIso,
      });
    }
  }

  /** A CLI can exit before the independent verdict or the replacement's verdict arrives. */
  private settled(task: TaskRecord): boolean {
    return isDeliverySettled(this.quality.latest(task));
  }

  private flushPendingSingleReplies(): void {
    for (const [id, room] of Array.from(this.pendingSingleReplies)) {
      const task = this.stateStore.getTask(id);
      if (task && !this.settled(task)) continue;
      this.pendingSingleReplies.delete(id);
      if (!task || this.barriers.isDelivered(id)) continue;
      const current = this.resolveLatestRoom(room);
      const lead = current.agents.find((a) => a.id === current.leadAgentId);
      if (lead) {
        this.barriers.wakeLeadWithConsolidatedResults(current, lead, [task]);
      }
    }
  }

  /** Reads the room's on-disk config so Lead wake-ups use the current roster without escalating local security grants. */
  private resolveLatestRoom(fallback: RoomConfig): RoomConfig {
    try {
      if (!fallback.folderPath) return fallback;
      const roomJsonPath = join(
        fallback.folderPath,
        '.agent-office',
        'room.json',
      );
      if (!existsSync(roomJsonPath)) return fallback;
      const parsed = JSON.parse(
        readFileSync(roomJsonPath, 'utf8'),
      ) as Partial<RoomConfig>;
      if (parsed && parsed.id === fallback.id && Array.isArray(parsed.agents)) {
        // Untrusted disk room.json can tighten to ask/auto, but must NEVER escalate to
        // full_access without an already-verified local grant on the live room snapshot.
        const safeApprovalPolicy: RoomConfig['approvalPolicy'] =
          parsed.approvalPolicy === 'ask' || parsed.approvalPolicy === 'auto'
            ? parsed.approvalPolicy
            : parsed.approvalPolicy === 'full_access'
              ? fallback.approvalPolicy === 'full_access'
                ? 'full_access'
                : fallback.approvalPolicy === 'ask'
                  ? 'ask'
                  : 'auto'
              : fallback.approvalPolicy;
        return {
          ...parsed,
          folderPath: fallback.folderPath,
          projectEnvironment: fallback.projectEnvironment === true,
          approvalPolicy: safeApprovalPolicy,
        } as RoomConfig;
      }
    } catch {
      // Fall back to in-memory snapshot when disk room.json is unavailable (e.g. unit test fixtures)
    }
    return fallback;
  }

  /**
   * Event-driven Fork-Join Barrier (`wait_for_tasks`):
   * Suspends the caller (Lead Agent) without polling while pausing its Watchdog stall timer,
   * emits live `(done/total)` progress bubbles as each worker notifies completion,
   * and resolves once every target's latest attempt is terminal and its independent review settled.
   */
  waitForTasks(
    room: RoomConfig,
    params: WaitForTasksRequest,
  ): Promise<WaitForTasksResult> {
    return this.waits.waitForTasks(room, params);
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

  /** Project live delivery state without loading logs or touching any worktree. */
  getDeliverySummary(roomId: string, taskId: string): DeliverySummary {
    return buildDeliverySummary(
      this.getTaskOrThrow(roomId, taskId),
      this.stateStore,
      this.quality,
    );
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
  waitApproval(...args: Parameters<ApprovalService['waitApproval']>) {
    return this.approvals.waitApproval(...args);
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

  reviewTask(room: RoomConfig, taskId: string) {
    return this.quality.request(room, taskId);
  }

  reworkTask(room: RoomConfig, taskId: string) {
    return this.quality.rework(room, taskId);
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
    if (task.review?.status === 'superseded')
      throw new BadRequestException('请在最新返工任务中管理此工作树。');
    const res = await this.quality.exclusive(task, () =>
      this.worktreeService.removeWorktree(
        room.folderPath,
        targetPath,
        task.worktreeBranch,
      ),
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

  /** Merges an independently approved task's worktree into the room folder. */
  async mergeTaskWorktree(
    room: RoomConfig,
    taskId: string,
  ): Promise<WorktreeMergeResult> {
    const task = this.getTaskOrThrow(room.id, taskId);
    if (
      room.projectEnvironment &&
      task.review?.status === 'passed' &&
      !task.review.projectVerified
    ) {
      return {
        merged: false,
        appliedFiles: [],
        message: '此版本缺少项目验证，请先重新复查。',
      };
    }
    const fingerprint = this.quality.approvedFingerprint(task);
    if (!fingerprint) {
      return {
        merged: false,
        appliedFiles: [],
        message: '仅可合并已执行成功且由另一模型独立复查通过的最新版本。',
      };
    }
    const res = await this.quality.exclusive(task, () =>
      this.merges.merge(room, task, fingerprint),
    );
    if (!res.merged) this.quality.block(task, res.message, 'stale');
    return res;
  }

  /** Undoes the task's latest merge if no merged file was changed afterwards. */
  async rollbackTaskWorktree(
    room: RoomConfig,
    taskId: string,
  ): Promise<{
    rolledBack: boolean;
    restoredFiles: string[];
    message: string;
  }> {
    return this.merges.rollback(room, this.getTaskOrThrow(room.id, taskId));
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
    const goal =
      root?.agentId === room.leadAgentId && root.routeMode === 'router'
        ? root.prompt
        : undefined;
    const siblings = task.parentTaskId
      ? this.stateStore
          .listChildTasks(room.id, task.parentTaskId)
          .filter(
            (t) =>
              t.id !== task.id &&
              t.routeMode === 'delegated' &&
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
      currentTask: task,
      siblings,
      upstream,
      upstreamDiffStats,
      upstreamIntegrationWarning,
    });
  }

  private async executeAndFinalize(
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
    task: TaskRecord,
    workingDir: string,
    priorSummary?: string,
    baseline = '',
    upstreamIntegrationWarning?: string,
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
      task.reviewOf || step?.readOnly || task.collaboration?.readOnly,
    );
    const isolatedContext = readOnly || step?.kind === 'candidate';
    const soloLead =
      task.collaboration?.mode === 'solo' &&
      !step &&
      agent.id === room.leadAgentId;
    const spill = task.logPath
      ? this.stateStore.openTaskSpillWriter(task.logPath)
      : undefined;

    try {
      const adapter = this.adapters[agent.provider];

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

      const beforeRun = this.stateStore.getTask(task.id);
      if (beforeRun?.status === 'cancelled' || beforeRun?.status === 'stalled')
        return { finalTask: beforeRun, rawOutput: '' };
      const effectiveTask = beforeRun ?? task;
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
            : undefined;
      const scratchDir =
        !task.reviewOf && task.worktreePath && workingDir === task.worktreePath
          ? await prepareTaskScratch(workingDir, task.id).catch(() => undefined)
          : undefined;
      const result = await adapter
        .runTask(
          {
            taskId: task.id,
            room,
            agent: soloLead
              ? {
                  ...agent,
                  roleType: 'worker',
                  instructions:
                    '本轮由你独立完成用户指令，保持在工作区授权范围内。不得派发子任务、调用团队工作流或把工作转给他人。',
                }
              : agent,
            prompt: baseline ? baseline + '\n' + task.prompt : task.prompt,
            mandate: task.mandate,
            routeMode: task.routeMode,
            workingDir,
            sessionId: task.sessionId,
            readOnlyReview: readOnly,
            priorSummary,
            memoryContext,
            skillContext,
            teamBrief,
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
          (chunk, stream) => {
            this.watchdog.observeOutput(task.id, chunk, stream);
            spill?.write(chunk, stream);
          },
        )
        .finally(() => removeTaskScratch(workingDir, scratchDir));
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
      const baseSummary =
        (baseline ? baseline + '\n' : '') +
        this.stateStore.buildInlineSummary(cleanedOutput || result.error || '');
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

      // Reclaim zero-change ephemeral Git worktrees & branches created for read-only delegated runs
      let retainedWorktreePath = task.worktreePath;
      let retainedWorktreeBranch = task.worktreeBranch;
      if (
        task.routeMode === 'delegated' &&
        task.worktreePath &&
        !inspectionError &&
        !wtChanges
      ) {
        await this.worktreeService
          .removeWorktree(
            room.folderPath,
            task.worktreePath,
            task.worktreeBranch,
          )
          .catch(() => {});
        retainedWorktreePath = undefined;
        retainedWorktreeBranch = undefined;
      }

      const inlineSummary = wtChanges
        ? `${baseSummary}\n[${wtChanges}]`
        : baseSummary;
      const report =
        task.reviewOf || !result.success
          ? undefined
          : buildStoredReport(extractFinalMessage(cleanedOutput), wtChanges);

      const completedAt = new Date().toISOString();
      const finalSessionId = result.sessionId ?? task.sessionId;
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
          heartbeatAt: completedAt,
          completedAt,
        }) ?? task;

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

      // Premature-exit safety net: if Lead finished its turn with undelivered delegated children
      // (still running OR already settled before Lead exited), register a Fan-In CountDownLatch
      // so Lead automatically wakes once all N/N workers settle without dropping fast completions.
      if (agent.id === room.leadAgentId && finalTask.status !== 'cancelled') {
        const delegatedChildren = this.stateStore
          .listChildTasks(room.id, finalTask.id)
          .filter(
            (c) => c.routeMode === 'delegated' && !c.reviewOf && !c.reworkOf,
          );
        if (
          delegatedChildren.length > 0 &&
          delegatedChildren.some((c) => !this.barriers.isDelivered(c.id))
        ) {
          this.barriers.register(room, finalTask.id);
        }
      }

      // Event-driven Fan-In Router awakening when delegated worker finishes
      if (dto.autoWakeLead && task.routeMode === 'delegated') {
        const liveRoom = this.resolveLatestRoom(room);
        const lead = liveRoom.agents.find((a) => a.id === liveRoom.leadAgentId);
        if (
          lead &&
          lead.id !== agent.id &&
          !this.barriers.isDelivered(finalTask.id)
        ) {
          if (finalTask.parentTaskId) {
            this.barriers.register(liveRoom, finalTask.parentTaskId);
          } else if (!this.settled(finalTask)) {
            this.pendingSingleReplies.set(finalTask.id, liveRoom);
          } else {
            this.barriers.wakeLeadWithConsolidatedResults(liveRoom, lead, [
              finalTask,
            ]);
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
