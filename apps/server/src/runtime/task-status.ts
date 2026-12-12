import type { TaskRecord } from '@agent-office/shared';

/** Statuses after which a task never runs again (mirrors the guard in `StateStoreService.updateTask`). */
export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskRecord['status']> = new Set<
  TaskRecord['status']
>(['completed', 'failed', 'stalled', 'cancelled']);

/** Statuses of a task that is queued, executing, or paused waiting for a human. */
export const ACTIVE_TASK_STATUSES: ReadonlySet<TaskRecord['status']> = new Set<
  TaskRecord['status']
>(['queued', 'running', 'waiting_approval']);

export function isTerminalTaskStatus(status: TaskRecord['status']): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}
