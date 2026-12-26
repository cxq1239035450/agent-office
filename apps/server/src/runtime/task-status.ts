import type { TaskRecord } from '@agent-office/shared';

/** Statuses after which a task never runs again (mirrors the guard in `StateStoreService.updateTask`). */
export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskRecord['status']> =
  new Set<TaskRecord['status']>([
    'completed',
    'failed',
    'stalled',
    'cancelled',
  ]);

/** Statuses of a task that is queued, executing, or paused waiting for a human. */
export const ACTIVE_TASK_STATUSES: ReadonlySet<TaskRecord['status']> = new Set<
  TaskRecord['status']
>(['queued', 'running', 'waiting_approval']);

export function isTerminalTaskStatus(status: TaskRecord['status']): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

/**
 * Decides when a task's result may be delivered to a Lead. With independent review a task can be
 * terminal while its verdict (or a rework replacement) is still pending, so delivery follows the
 * latest attempt rather than the original record.
 */
export interface TaskSettlement {
  latest(task: TaskRecord): TaskRecord;
  settled(task: TaskRecord): boolean;
}

/** Apply only to the latest validated attempt. An unresolved replacement is not a reply. */
export function isDeliverySettled(latest: TaskRecord): boolean {
  return (
    isTerminalTaskStatus(latest.status) &&
    !['pending', 'reviewing', 'reworking', 'superseded'].includes(
      latest.review?.status ?? '',
    )
  );
}

export const TERMINAL_SETTLEMENT: TaskSettlement = {
  latest: (task) => task,
  settled: (task) => isTerminalTaskStatus(task.status),
};
