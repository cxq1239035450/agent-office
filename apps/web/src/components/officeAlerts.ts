import type {
  AlertPreferences,
  OfficeAlert,
  OfficeSnapshot,
  TaskRecord,
} from '@agent-office/shared';
import { assignmentOutcome, reviewVerdict } from './taskPresentation';

export type AlertEntry = { key: string; alert: OfficeAlert; task?: TaskRecord };

/** Cross-room queue from the authoritative snapshot. Internal review attempts point back to their source. */
export function officeAlerts(snapshot: OfficeSnapshot): AlertEntry[] {
  const result: AlertEntry[] = snapshot.approvals
    .filter((a) => a.status === 'pending')
    .map((a) => ({
      key: 'approval:' + a.id,
      alert: {
        kind: 'approval',
        roomId: a.roomId,
        approvalId: a.id,
        taskId: a.taskId,
      },
    }));
  const byId = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const pendingParents = new Set<string>();
  for (const task of snapshot.tasks) {
    if (
      task.parentTaskId &&
      !task.reviewOf &&
      !task.reworkOf &&
      !assignmentOutcome(task, byId).accepted
    )
      pendingParents.add(task.parentTaskId);
  }
  for (const task of snapshot.tasks) {
    if (task.reviewOf || task.status === 'cancelled' || task.mergedAt) continue;
    const status = task.review && reviewVerdict(task.review);
    const kind =
      task.status === 'interrupted'
        ? task.reworkOf || task.collaboration?.step
          ? undefined
          : 'interrupted'
        : task.status === 'failed' || task.status === 'stalled'
          ? 'failed'
          : status && ['blocked', 'stale', 'changes_requested'].includes(status)
            ? 'review'
            : task.status === 'completed' &&
                (!status || status === 'passed') &&
                !task.parentTaskId &&
                !task.reworkOf &&
                !pendingParents.has(task.id)
              ? 'completed'
              : undefined;
    if (!kind) continue;
    const stamp =
      kind === 'review'
        ? task.review?.updatedAt
        : kind === 'interrupted'
          ? task.heartbeatAt
          : (task.completedAt ?? task.createdAt);
    result.push({
      key: kind + ':' + task.id + ':' + stamp,
      alert: { kind, roomId: task.roomId, taskId: task.id },
      task,
    });
  }
  return result;
}

/** A cold start establishes the baseline without replaying historical results. */
export function newAlerts(
  previous: ReadonlySet<string> | undefined,
  entries: AlertEntry[],
) {
  return previous ? entries.filter((entry) => !previous.has(entry.key)) : [];
}

/** A reconnect can briefly drop older rows. Keep a small bounded history so they never replay as new. */
export function rememberAlerts(
  previous: ReadonlySet<string> | undefined,
  entries: AlertEntry[],
) {
  const keys = new Set(previous);
  for (const { key } of entries) {
    keys.delete(key);
    keys.add(key);
  }
  const limit = Math.max(entries.length, 2048);
  while (keys.size > limit) keys.delete(keys.values().next().value!);
  return keys;
}

export function shouldNotify(
  prefs: AlertPreferences,
  kind: OfficeAlert['kind'],
  now: Date,
) {
  if (!prefs.enabled || prefs.muted.includes(kind)) return false;
  if (!prefs.quiet || prefs.from === prefs.until) return true;
  const hm =
    String(now.getHours()).padStart(2, '0') +
    ':' +
    String(now.getMinutes()).padStart(2, '0');
  return prefs.from < prefs.until
    ? hm < prefs.from || hm >= prefs.until
    : hm < prefs.from && hm >= prefs.until;
}
