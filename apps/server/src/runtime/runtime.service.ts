import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { requireGoal } from './goal-thread';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  engineBlock,
  engineName,
  reassignBlock,
  type AgentProfile,
  type CliProvider,
  type CliRuntimeAdapter,
  type CollaborationTrace,
  type DispatchTaskRequest,
  type DispatchTaskResponse,
  type EngineStates,
  type PeerRequest,
  type PeerResponse,
  type ProviderAvailability,
  type ReviewComment,
  type RoomConfig,
  type RunTaskRequest,
  type RunTaskResult,
  type TaskDetailResponse,
  type DeliverySummary,
  type TaskLogRecallResult,
  type TaskPeerLink,
  type TaskRecord,
  type WaitForTasksRequest,
  type WaitForTasksResult,
  type WorktreeMergeResult,
} from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { MemoryService } from '../memory/memory.service';
import { StateStoreService } from '../store/state-store.service';
import { createAdapters, probeAdapters } from './engine-registry';
import { ApprovalService } from './approval.service';
import {
  CollaborationCoordinator,
  interruptedTrace,
} from './collaboration-coordinator';

import { ClosingSummary } from './closing-summary';
import { EngineHealth } from './engine-health';
import { FanInBarrierCoordinator, listTeamAssignments } from './fan-in-barrier';
import { PeerCollaboration } from './peer-collaboration';
import { QualityReview, type ReviewDispatch } from './quality-review';
import { TaskDispatcher } from './task-dispatcher';
import { TaskExecution } from './task-execution';
import {
  ACTIVE_TASK_STATUSES,
  isDeliverySettled,
  type TaskSettlement,
} from './task-status';
import { buildDeliverySummary } from './delivery-summary';
import { TaskWaitCoordinator } from './task-wait';
import { WatchdogService } from './watchdog.service';
import { WorktreeJanitor } from './worktree-janitor';
import { WorktreeMergeFacade } from './worktree-merge.facade';

import { WorktreeService } from './worktree.service';

export type { WaitForTasksResult } from '@agent-office/shared';

/**
 * Task orchestration facade:
 * - Delegates scheduling and run finalization to TaskDispatcher and TaskExecution.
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
  private readonly dispatcher: TaskDispatcher;
  private readonly quality: QualityReview;
  private readonly collaborations: CollaborationCoordinator;
  private readonly barriers: FanInBarrierCoordinator;
  private readonly waits: TaskWaitCoordinator;
  private readonly merges: WorktreeMergeFacade;
  private readonly janitor: WorktreeJanitor;
  private readonly closings: ClosingSummary;
  private readonly peers: PeerCollaboration;
  private readonly health = new EngineHealth();
  private readonly reassigning = new Set<string>();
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
    this.adapters = createAdapters();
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
      engines: () => this.engineStates(),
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
    this.closings = new ClosingSummary({
      store: stateStore,
      gateway,
      settlement,
      barriers: this.barriers,
      currentRoom: (room) => this.resolveLatestRoom(room),
      wakeLead: (room, lead, req) =>
        this.dispatchTask(room, lead, {
          ...req,
          routeMode: 'router',
          async: true,
        }),
    });
    this.peers = new PeerCollaboration({
      store: stateStore,
      gateway,
      approvals: this.approvals,
      closing: this.closings,
      barriers: this.barriers,
      currentRoom: (room) => this.resolveLatestRoom(room),
      dispatch: (room, agent, dto, peer) =>
        this.dispatchTask(
          room,
          agent,
          dto,
          undefined,
          undefined,
          undefined,
          undefined,
          peer,
        ),
      cancel: (task, note) => this.stopConsult(task, note),
      engines: () => this.engineStates(),
    });

    const latest = (room: RoomConfig) => this.resolveLatestRoom(room);
    const execution = new TaskExecution(
      this.adapters,
      stateStore,
      gateway,
      worktreeService,
      this.memory,
      watchdog,
      this.quality,
      latest,
      (room, agent, dto, task) => this.deliver(room, agent, dto, task),
      this.health,
    );
    this.dispatcher = new TaskDispatcher(
      stateStore,
      gateway,
      this.collaborations,
      execution,
      this.quality,
      worktreeService,
      latest,
      this.health,
    );

    this.unsubscribeStateChange = this.stateStore.onStateChange(() => {
      this.barriers.scheduleEvaluation();
      this.closings.scheduleEvaluation();
      this.flushPendingSingleReplies();
    });
  }

  onModuleInit(): void {
    this.janitor.start();
  }

  /** Drop waits before stopping CLI processes. Only the next start reconciles persisted rows. */
  async onModuleDestroy(): Promise<void> {
    this.collaborations.shutdown();
    this.peers.shutdown();
    this.closings.clear();
    this.health.close();
    this.dispatcher.close();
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
      this.providersInFlight = probeAdapters(this.adapters)
        .then((value) => {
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

  /** Public entry point shared by the API, workflows, the reviewer and the collaboration controller. */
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
    /** Set by the peer controller after its own checks, never copied from the HTTP request. */
    peer?: TaskPeerLink,
  ): Promise<DispatchTaskResponse> {
    return this.dispatcher.dispatchTask(
      room,
      profile,
      dto,
      taskId,
      internal,
      existing,
      stepTrace,
      false,
      peer,
    );
  }

  /** Start only once, after the server URL and managed MCP configuration have been refreshed. */
  restoreQueuedTasks(rooms: RoomConfig[]) {
    return this.dispatcher.restart.start(rooms);
  }

  /** An explicit continuation claims the original task before any async work. */
  resumeTask(room: RoomConfig, taskId: string) {
    return this.dispatcher.restart.resume(
      room,
      this.getTaskOrThrow(room.id, taskId),
    );
  }

  /** Settle an interrupted upstream without running it, releasing dependency waiters. */
  dismissInterrupted(room: RoomConfig, taskId: string) {
    const task = this.getTaskOrThrow(room.id, taskId);
    this.dispatcher.restart.assertPaused(task);
    return this.stateStore.updateTask(taskId, {
      status: 'cancelled',
      summary: '已结束中断的任务',
      error: undefined,
      completedAt: new Date().toISOString(),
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
    for (const t of active) this.dispatcher.cancelSetup(t.id);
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

    for (const task of active) this.dispatcher.cancelSetup(task.id);
    this.barriers.dropRoom(roomId);
    this.closings.dropRoom(roomId);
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
      this.closings.drop(t.id);
      void this.peers.releaseConsults(t);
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

  /** Search the registered workspaces only. */
  listGoals(
    rooms: RoomConfig[],
    query: string,
    limit: number,
    before?: string,
  ) {
    return this.stateStore.listGoals(rooms, query, limit, before);
  }

  /** Return a page of this goal's user turns, replies and execution evidence. */
  goalHistory(roomId: string, goalId: string, before?: string) {
    const root = requireGoal(this.stateStore, roomId, goalId);
    return this.stateStore.goalHistory(root, 80, before);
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

  /** With comments the user's notes on the diff are repaired, otherwise the reviewer's findings. */
  reworkTask(
    room: RoomConfig,
    taskId: string,
    comments?: readonly ReviewComment[],
  ) {
    return comments?.length
      ? this.quality.reworkWithComments(room, taskId, comments)
      : this.quality.rework(room, taskId);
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
    const paused = this.stateStore
      .listTasksByWorktreePath(targetPath)
      .some(
        (t) =>
          t.status === 'interrupted' &&
          !t.reviewOf &&
          !t.reworkOf &&
          !t.collaboration?.step,
      );
    if (paused)
      throw new BadRequestException(
        '该工作树仍有中断任务，请先继续或结束任务。',
      );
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

  // -------------------- Engines --------------------

  /** Probe results, load and recent failures per engine. Never launches a CLI. */
  engineStates(): EngineStates {
    // Refresh in the background only where probing already happened, so planning never waits.
    if (
      this.providersCache &&
      Date.now() >= this.providersCache.expiresAt &&
      !this.providersInFlight
    )
      void this.checkProviders().catch(() => {});
    return this.health.states(
      this.getCachedProviders(true),
      this.stateStore.listActiveTasks(),
    );
  }

  /**
   * Gives a task that failed because of its engine to a member on another engine. Nothing is
   * switched silently: the user or the lead names the member, and the old task keeps its record.
   */
  async reassignTask(
    snapshot: RoomConfig,
    taskId: string,
    agentId: string,
  ): Promise<DispatchTaskResponse> {
    const room = this.resolveLatestRoom(snapshot);
    const task = this.getTaskOrThrow(room.id, taskId);
    const blocked = reassignBlock(room, task);
    if (blocked) throw new BadRequestException(blocked);
    const target = room.agents.find((a) => a.id === agentId);
    if (
      !target ||
      target.roleType !== 'worker' ||
      target.id === room.leadAgentId ||
      target.id === task.agentId
    )
      throw new BadRequestException('请选择当前工作区的另一位专员。');
    if (target.provider === task.provider)
      throw new BadRequestException(
        `${target.name} 也在 ${engineName(task.provider)} 上，改派需要换一个引擎。`,
      );
    const resting = engineBlock(this.engineStates()[target.provider]);
    if (resting)
      throw new BadRequestException(
        `${target.name}（${engineName(target.provider)}）暂时不能接手：${resting}。`,
      );
    // Reserve the failed task before dispatch yields, including across different clients.
    if (this.reassigning.has(task.id))
      throw new BadRequestException('该任务正在改派，请勿重复提交。');
    this.reassigning.add(task.id);
    try {
      const delegated = task.routeMode === 'delegated';
      const started = await this.dispatchTask(
        room,
        target,
        {
          prompt: task.prompt,
          routeMode: delegated ? 'delegated' : 'pass_through',
          goalId:
            delegated || task.parentTaskId
              ? undefined
              : (task.goalId ?? task.id),
          mandate: task.mandate,
          async: true,
          ...(delegated
            ? {
                parentTaskId: task.parentTaskId,
                isolateWorktree: true,
                // The lead may already have reported the failure; it hears about the new result.
                autoWakeLead: !task.peer,
                dependsOn: task.dependsOn,
                expectedFiles: task.handoff?.expectedFiles,
                verifyCommand: task.handoff?.verifyCommand,
                handoffNotes: task.handoff?.handoffNotes,
              }
            : {}),
        },
        undefined,
        undefined,
        undefined,
        undefined,
        task.peer,
      );
      this.stateStore.updateTask(task.id, {
        engineFailure: {
          ...task.engineFailure!,
          reassignedTo: started.task.id,
        },
      });
      return started;
    } finally {
      this.reassigning.delete(task.id);
    }
  }

  // -------------------- Colleague questions, handoffs and closing summaries --------------------

  /** A specialist asks a colleague a read-only question or hands a piece of work over. */
  requestPeer(room: RoomConfig, request: PeerRequest): Promise<PeerResponse> {
    return this.peers.request(room, request);
  }

  cancelPeerConsult(room: RoomConfig, taskId: string, fromTaskId: string) {
    return this.peers.cancelConsult(room, taskId, fromTaskId);
  }

  /** The user asks the lead to summarise settled work, whatever was reported before. */
  async summarizeTask(room: RoomConfig, taskId: string) {
    return this.closings.summarize(room, this.getTaskOrThrow(room.id, taskId));
  }

  /**
   * Ends one colleague question. Unlike a user stop this neither touches the colleague's own
   * task nor reports them as stopped.
   */
  private async stopConsult(task: TaskRecord, note: string): Promise<void> {
    const live = this.stateStore.getTask(task.id);
    if (!live || !ACTIVE_TASK_STATUSES.has(live.status)) return;
    const now = new Date().toISOString();
    this.dispatcher.cancelSetup(live.id);
    this.watchdog.unregister(live.id);
    this.stateStore.updateTask(live.id, {
      status: 'cancelled',
      error: note,
      completedAt: now,
      heartbeatAt: now,
    });
    await this.adapters[live.provider]?.stopTask(
      live.roomId,
      live.agentId,
      live.id,
    );
    this.showOwnWork(live, '咨询已取消');
  }

  /** An answer runs beside the colleague's own task; point their status back at that task. */
  private showOwnWork(consult: TaskRecord, idleText?: string): void {
    const own = this.stateStore
      .listActiveTasks()
      .find(
        (t) =>
          t.roomId === consult.roomId &&
          t.agentId === consult.agentId &&
          t.id !== consult.id &&
          t.status === 'running',
      );
    if (!own && !idleText) return;
    this.gateway.broadcast({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      roomId: consult.roomId,
      agentId: consult.agentId,
      provider: consult.provider,
      taskId: own?.id ?? consult.id,
      status: own ? 'thinking' : 'idle',
      bubbleText: own ? '继续处理自己的任务…' : idleText,
      ...(own?.worktreeBranch ? { worktreeBranch: own.worktreeBranch } : {}),
    });
  }

  private deliver(
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
    finalTask: TaskRecord,
  ) {
    void this.peers.releaseConsults(finalTask);
    if (finalTask.peer?.kind === 'consult') {
      // Only the asker reads an answer; it never reaches the lead.
      this.showOwnWork(finalTask);
      return;
    }
    // A directly assigned task reports through the lead once work was handed on from it, or
    // when the room always wants a closing summary. The coordinator decides which applies.
    if (
      finalTask.routeMode === 'pass_through' &&
      agent.roleType === 'worker' &&
      agent.id !== room.leadAgentId &&
      !finalTask.reviewOf &&
      !finalTask.reworkOf
    )
      this.closings.watch(room, finalTask.id);

    // Premature-exit safety net: if Lead finished its turn with undelivered delegated children
    // (still running OR already settled before Lead exited), register a Fan-In CountDownLatch
    // so Lead automatically wakes once all N/N workers settle without dropping fast completions.
    if (agent.id === room.leadAgentId && finalTask.status !== 'cancelled') {
      const delegatedChildren = listTeamAssignments(
        this.stateStore,
        room.id,
        finalTask.id,
      );
      if (
        delegatedChildren.length > 0 &&
        delegatedChildren.some((c) => !this.barriers.isDelivered(c.id))
      ) {
        this.barriers.register(room, finalTask.id);
      }
    }

    // Event-driven Fan-In Router awakening when delegated worker finishes
    if (dto.autoWakeLead && finalTask.routeMode === 'delegated') {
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
  }
}
