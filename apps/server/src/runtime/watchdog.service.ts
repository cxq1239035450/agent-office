import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { CliProvider } from '@agent-office/shared';
import { OfficeGateway } from '../gateway/office.gateway';
import { StateStoreService } from '../store/state-store.service';

export interface WatchedTaskEntry {
  taskId: string;
  roomId: string;
  agentId: string;
  provider: CliProvider;
  lastHeartbeatMs: number;
  lastPersistedMs: number;
  pausedForApproval: boolean;
  pausedForChildrenCount: number;
  phase: 'startup' | 'thinking';
  outputBuffer: string;
  pausedAtMs?: number;
  activeTools: Map<string, number>;
  onStall: () => Promise<void> | void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const DEFAULT_CHECK_INTERVAL_MS = 15_000;
const MAX_CHECK_INTERVAL_MS = 60_000;
const DEFAULT_STALL_TIMEOUT_MS = 600_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 300_000;
const DEFAULT_TOOL_IDLE_TIMEOUT_MS = 900_000;
const DEFAULT_TOOL_TIMEOUT_MS = 1_800_000;
const MIN_WATCHDOG_MS = 1_000;
const MAX_WATCHDOG_MS = 86_400_000;

/**
 * Parses a millisecond env override. Non-numeric, non-finite, sub-second, or out-of-range values
 * fall back to the default: `setInterval(fn, NaN)` or `0` would fire continuously and peg the
 * event loop.
 */
export function parseWatchdogMs(
  raw: string | undefined,
  fallback: number,
  max = MAX_WATCHDOG_MS,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= MIN_WATCHDOG_MS && parsed <= max
    ? Math.floor(parsed)
    : fallback;
}

/**
 * Supervises active CLI child processes via stream heartbeats:
 * - Throttles SQLite `heartbeat_at` writes to at most once every 3 seconds per task.
 * - Pauses timeout enforcement while a task awaits human approval (`waiting_approval`).
 * - Uses bounded startup/thinking/tool budgets; silence is not proof of a deadlock.
 * - A tool also has a hard runtime budget, so noisy hung tools cannot run forever.
 */
@Injectable()
export class WatchdogService implements OnModuleInit, OnModuleDestroy {
  private readonly watched = new Map<string, WatchedTaskEntry>();
  private timer?: ReturnType<typeof setInterval>;
  readonly checkIntervalMs: number;
  readonly stallTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly toolIdleTimeoutMs: number;
  readonly toolTimeoutMs: number;

  constructor(
    private readonly stateStore: StateStoreService,
    private readonly gateway: OfficeGateway,
  ) {
    const env = process.env;
    this.checkIntervalMs = parseWatchdogMs(
      env.AGENT_OFFICE_WATCHDOG_INTERVAL_MS,
      DEFAULT_CHECK_INTERVAL_MS,
      MAX_CHECK_INTERVAL_MS,
    );
    const legacyStall = parseWatchdogMs(
      env.AGENT_OFFICE_WATCHDOG_TIMEOUT_MS,
      -1,
    );
    this.stallTimeoutMs =
      legacyStall > 0 ? legacyStall : DEFAULT_STALL_TIMEOUT_MS;
    // A valid legacy single-timeout override also seeds the newer phase budgets.
    const phaseFallback = (fallback: number) =>
      legacyStall > 0 ? legacyStall : fallback;
    this.startupTimeoutMs = parseWatchdogMs(
      env.AGENT_OFFICE_WATCHDOG_STARTUP_TIMEOUT_MS,
      phaseFallback(DEFAULT_STARTUP_TIMEOUT_MS),
    );
    this.toolIdleTimeoutMs = parseWatchdogMs(
      env.AGENT_OFFICE_WATCHDOG_TOOL_IDLE_TIMEOUT_MS,
      phaseFallback(DEFAULT_TOOL_IDLE_TIMEOUT_MS),
    );
    this.toolTimeoutMs = parseWatchdogMs(
      env.AGENT_OFFICE_WATCHDOG_TOOL_TIMEOUT_MS,
      DEFAULT_TOOL_TIMEOUT_MS,
    );
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.scanOnce();
    }, this.checkIntervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  register(entry: {
    taskId: string;
    roomId: string;
    agentId: string;
    provider: CliProvider;
    onStall: () => Promise<void> | void;
  }): void {
    const now = Date.now();
    this.watched.set(entry.taskId, {
      ...entry,
      lastHeartbeatMs: now,
      lastPersistedMs: now,
      pausedForApproval: false,
      pausedForChildrenCount: 0,
      phase: 'startup',
      outputBuffer: '',
      activeTools: new Map(),
    });
  }

  heartbeat(taskId: string, nowMs = Date.now()): void {
    const item = this.watched.get(taskId);
    if (!item) return;
    item.lastHeartbeatMs = nowMs;
    if (nowMs - item.lastPersistedMs >= 3000) {
      item.lastPersistedMs = nowMs;
      this.stateStore.touchTaskHeartbeat(taskId);
    }
  }

  /** Observe real CLI output only; do not generate synthetic liveness heartbeats. */
  observeOutput(
    taskId: string,
    chunk: string,
    stream: 'stdout' | 'stderr',
    nowMs = Date.now(),
  ): void {
    const item = this.watched.get(taskId);
    if (!item) return;
    this.heartbeat(taskId, nowMs);
    if (stream !== 'stdout') return;
    item.outputBuffer += chunk;
    const lines = item.outputBuffer.split('\n');
    item.outputBuffer = (lines.pop() ?? '').slice(-1_048_576);
    for (const line of lines) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(event)) continue;
      const rawType = event.type ?? event.event;
      const type = typeof rawType === 'string' ? rawType : '';
      // agy 1.5+ streams indexed steps instead of type/item envelopes.
      const step = event.step_update;
      if (type === 'step_update' && isRecord(step)) {
        item.phase = 'thinking';
        if (step.step_type === 'tool' && typeof step.step_index === 'number') {
          const id = `agy-step-${step.step_index}`;
          if (step.state === 'ACTIVE' && !item.activeTools.has(id))
            item.activeTools.set(id, nowMs);
          if (
            typeof step.state === 'string' &&
            ['DONE', 'ERROR', 'CANCELLED'].includes(step.state)
          ) {
            item.activeTools.delete(id);
          }
        }
      }
      const tool = isRecord(event.item) ? event.item : event;
      const id = String(
        tool.id ?? event.tool_call_id ?? event.toolCallId ?? 'current-tool',
      );
      // Codex, Droid, and agy stream different event names but all pair tool IDs.
      const codexTool =
        typeof tool.type === 'string' &&
        ['command_execution', 'mcp_tool_call', 'collab_tool_call'].includes(
          tool.type,
        );
      const starts =
        (type === 'item.started' && codexTool) ||
        type === 'tool_call' ||
        type === 'tool_use';
      const ends =
        (type === 'item.completed' && codexTool) || type === 'tool_result';
      if (starts && !item.activeTools.has(id)) item.activeTools.set(id, nowMs);
      if (ends) item.activeTools.delete(id);
      if (
        [
          'turn.started',
          'item.started',
          'item.completed',
          'message',
          'assistant',
          'tool_call',
          'tool_use',
          'tool_result',
        ].includes(type)
      ) {
        item.phase = 'thinking';
      }
      if (['turn.completed', 'completion', 'result'].includes(type))
        item.activeTools.clear();
    }
  }

  private pauseChanged(item: WatchedTaskEntry, nowMs: number): void {
    const paused = item.pausedForApproval || item.pausedForChildrenCount > 0;
    if (paused && item.pausedAtMs === undefined) item.pausedAtMs = nowMs;
    if (!paused && item.pausedAtMs !== undefined) {
      const elapsed = Math.max(0, nowMs - item.pausedAtMs);
      for (const [id, start] of item.activeTools) {
        item.activeTools.set(
          id,
          start + Math.min(elapsed, Math.max(0, nowMs - start)),
        );
      }
      item.pausedAtMs = undefined;
      item.lastHeartbeatMs = nowMs;
    }
  }

  setApprovalPause(taskId: string, paused: boolean, nowMs = Date.now()): void {
    const item = this.watched.get(taskId);
    if (!item) return;
    item.pausedForApproval = paused;
    this.pauseChanged(item, nowMs);
  }

  setChildrenWaitPause(
    taskId: string,
    paused: boolean,
    nowMs = Date.now(),
  ): void {
    const item = this.watched.get(taskId);
    if (!item) return;
    item.pausedForChildrenCount = paused
      ? item.pausedForChildrenCount + 1
      : Math.max(0, item.pausedForChildrenCount - 1);
    this.pauseChanged(item, nowMs);
  }

  unregister(taskId: string): void {
    this.watched.delete(taskId);
  }

  /** Stops supervising every task (server shutdown or bulk room teardown). */
  unregisterAll(predicate?: (entry: WatchedTaskEntry) => boolean): void {
    for (const [taskId, entry] of Array.from(this.watched.entries())) {
      if (!predicate || predicate(entry)) this.watched.delete(taskId);
    }
  }

  /**
   * Checks all active tasks for silent hangs or deadlocks and intercepts stalled processes.
   */
  async scanOnce(nowMs = Date.now()): Promise<string[]> {
    const stalledIds: string[] = [];

    for (const [taskId, item] of Array.from(this.watched.entries())) {
      if (item.pausedForApproval || item.pausedForChildrenCount > 0) continue;
      const toolRunning = item.activeTools.size > 0;
      const budget = toolRunning
        ? this.toolIdleTimeoutMs
        : item.phase === 'startup'
          ? this.startupTimeoutMs
          : this.stallTimeoutMs;
      const toolExpired = [...item.activeTools.values()].some(
        (start) => nowMs - start > this.toolTimeoutMs,
      );
      if (!toolExpired && nowMs - item.lastHeartbeatMs <= budget) continue;
      const task = this.stateStore.getTask(taskId);
      if (
        !task ||
        !['running', 'queued', 'waiting_approval'].includes(task.status)
      ) {
        this.watched.delete(taskId);
        continue;
      }
      const phase = toolRunning
        ? '工具执行'
        : item.phase === 'startup'
          ? 'CLI 启动'
          : '模型响应';
      const reason = toolExpired
        ? `Watchdog：工具执行超过 ${Math.round(this.toolTimeoutMs / 1000)}s 上限，已中止任务`
        : `Watchdog：${phase}阶段超过 ${Math.round(budget / 1000)}s 无输出，已中止任务；请检查网络、登录或工具状态`;

      this.watched.delete(taskId);
      stalledIds.push(taskId);

      const nowIso = new Date(nowMs).toISOString();
      this.stateStore.cancelPendingApprovalsForTask(
        taskId,
        'Watchdog 超时中止任务，自动关闭待确认审批',
      );
      this.stateStore.updateTask(taskId, {
        status: 'stalled',
        error: reason,
        completedAt: nowIso,
        heartbeatAt: nowIso,
      });

      // Persist terminal state before killing: process close handlers must not overwrite it.
      try {
        await item.onStall();
      } catch {
        /* Best-effort process cleanup. */
      }

      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: nowIso,
        roomId: item.roomId,
        agentId: item.agentId,
        provider: item.provider,
        taskId,
        status: 'error',
        bubbleText: 'Watchdog: 响应超时已拦截',
        detail: reason,
      });
    }

    return stalledIds;
  }
}
