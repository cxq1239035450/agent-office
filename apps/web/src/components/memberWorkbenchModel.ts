import type {
  ApprovalRequest,
  OfficeEvent,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import { isActiveTask } from './agentFeedbackModel';
import { liveStep, taskResult } from './roleOverview';
import {
  assignmentOutcome,
  isLeadCallback,
  reviewVerdict,
  taskGoal,
} from './taskPresentation';

type Tasks = ReadonlyMap<string, TaskRecord>;

export type TurnFilter = 'all' | 'active' | 'attention' | 'worktree';

export const TURN_FILTERS: ReadonlyArray<readonly [TurnFilter, string]> = [
  ['all', '全部'],
  ['active', '进行中'],
  ['attention', '需处理'],
  ['worktree', '隔离分支'],
];

/** Who started the turn. Empty when the user typed the instruction. */
export function turnOrigin(task: TaskRecord): string {
  if (task.reviewOf) return '独立复查';
  if (task.peer) return task.peer.kind === 'consult' ? '同事咨询' : '同事转交';
  if (task.reworkOf) return '返工修复';
  if (isLeadCallback(task)) return '团队回执';
  if (task.routeMode === 'delegated') return '主管派发';
  return '';
}

/** A turn the user has to act on: a failure, a pending approval or an unresolved review. */
export function needsAttention(task: TaskRecord): boolean {
  if (
    task.status === 'failed' ||
    task.status === 'stalled' ||
    task.status === 'interrupted' ||
    task.status === 'waiting_approval'
  )
    return true;
  if (!task.review || task.mergedAt) return false;
  const verdict = reviewVerdict(task.review);
  return (
    verdict === 'changes_requested' ||
    verdict === 'blocked' ||
    verdict === 'stale'
  );
}

/** The goal and its latest worker/repair states drive the sidebar, filters and conversation badge. */
export function turnProgress(
  root: TaskRecord,
  children: readonly TaskRecord[] | undefined,
  byId: Tasks,
) {
  const members = (children ?? []).filter(
    (child) =>
      child.parentTaskId === root.id &&
      child.roomId === root.roomId &&
      !child.reviewOf &&
      !child.reworkOf,
  );
  const entries = [root, ...members].map((task) =>
    assignmentOutcome(task, byId),
  );
  const waiting = entries.some(
    (entry) => entry.task.status === 'waiting_approval',
  );
  const attention = entries.some(
    (entry) => entry.incomplete || needsAttention(entry.task),
  );
  const active = entries.some((entry) => !entry.settled && !entry.incomplete);
  const cancelled = entries.some((entry) => entry.task.status === 'cancelled');
  const status = waiting
    ? '待审批'
    : attention
      ? '需处理'
      : active
        ? '进行中'
        : cancelled
          ? '已取消'
          : '已完成';
  return {
    entries,
    active,
    attention,
    status,
    coordinating:
      root.status === 'completed' &&
      entries.slice(1).some((entry) => !entry.settled && !entry.incomplete),
  };
}

/** One recent entry per user goal, with replies and rework attributed to their source. */
export function recentGoals(
  rooms: readonly RoomConfig[],
  tasks: readonly TaskRecord[],
) {
  const roomById = new Map(rooms.map((room) => [room.id, room]));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const children = new Map<string, TaskRecord[]>();
  const goals: TaskRecord[] = [];
  for (const task of tasks) {
    if (task.reviewOf || task.reworkOf) continue;
    if (task.parentTaskId) {
      const parent = byId.get(task.parentTaskId);
      if (
        parent?.roomId !== task.roomId ||
        (task.routeMode !== 'delegated' && !isLeadCallback(task))
      )
        continue;
      const list = children.get(parent.id) ?? [];
      list.push(task);
      children.set(parent.id, list);
    } else if (
      task.routeMode !== 'delegated' &&
      roomById
        .get(task.roomId)
        ?.agents.some((agent) => agent.id === task.agentId)
    ) {
      goals.push(task);
    }
  }
  return goals
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((task) => {
      const { status } = turnProgress(task, children.get(task.id), byId);
      return { task, state: status, roomName: roomById.get(task.roomId)?.name };
    });
}

/** The isolated checkout can be inspected once the member stops writing to it. */
export const hasWorktree = (task: TaskRecord) =>
  Boolean(task.worktreePath) && task.status !== 'running';

/** Search covers the text a turn displays, never hidden system prompts. */
export function filterTurns(
  turns: readonly TaskRecord[],
  tasks: Tasks,
  { query, filter }: { query: string; filter: TurnFilter },
  children?: ReadonlyMap<string, readonly TaskRecord[]>,
): TaskRecord[] {
  const q = query.trim().toLocaleLowerCase();
  return turns.filter((task) => {
    const { entries, active, attention } = turnProgress(
      task,
      children?.get(task.id),
      tasks,
    );
    if (filter === 'active' && !active) return false;
    if (filter === 'attention' && !attention) return false;
    if (
      filter === 'worktree' &&
      !entries.some((entry) => entry.task.worktreePath)
    )
      return false;
    if (!q) return true;
    return entries.some(({ task: entry }) =>
      [
        turnOrigin(entry),
        taskGoal(entry, tasks),
        taskResult(entry, tasks),
        entry.agentName,
        entry.worktreeBranch,
        ...(entry.changedFiles?.map((file) => file.path) ?? []),
      ]
        .filter(Boolean)
        .join('\n')
        .toLocaleLowerCase()
        .includes(q),
    );
  });
}

/** Recall only human turns for a member or an explicit goal, across its recipients. */
export function promptHistory(
  tasks: readonly TaskRecord[],
  roomId: string,
  target: string | { goalId: string },
  limit = 30,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const own = tasks
    .filter(
      (task) =>
        task.roomId === roomId &&
        !turnOrigin(task) &&
        (typeof target === 'string'
          ? task.agentId === target
          : !task.parentTaskId && (task.goalId ?? task.id) === target.goalId),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const task of own) {
    const prompt = task.prompt.trim();
    if (!prompt || seen.has(prompt)) continue;
    seen.add(prompt);
    out.push(prompt);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Next position for shell-style recall, where -1 is the empty draft. Returns `null` when the
 * arrow key must keep its normal meaning: the user edited the text, or there is nothing further.
 */
export function recallCursor(
  history: readonly string[],
  cursor: number,
  draft: string,
  direction: 'older' | 'newer',
): number | null {
  // A draft cleared elsewhere (after sending, or on a member switch) restarts the recall.
  if (!draft.trim()) cursor = -1;
  else if (history[cursor] !== draft) return null;
  if (direction === 'older')
    return cursor + 1 < history.length ? cursor + 1 : null;
  return cursor >= 0 ? cursor - 1 : null;
}

/** The latest distinct steps of one running task, oldest first. `events` is newest first. */
export function stepTrail(
  task: TaskRecord,
  events: readonly OfficeEvent[],
  limit = 4,
): string[] {
  const steps: string[] = [];
  for (const event of events) {
    if (
      event.taskId !== task.id ||
      event.roomId !== task.roomId ||
      event.agentId !== task.agentId
    )
      continue;
    const step = liveStep(task, event);
    if (!step || step === steps[steps.length - 1]) continue;
    steps.push(step);
    if (steps.length >= limit) break;
  }
  return steps.reverse();
}

/** Time since dispatch for an unfinished turn, otherwise the time it took. */
export function turnDuration(
  task: TaskRecord,
  now: number,
): number | undefined {
  const end = isActiveTask(task)
    ? now
    : task.completedAt
      ? Date.parse(task.completedAt)
      : NaN;
  const ms = end - Date.parse(task.createdAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours} 小时 ${String(minutes).padStart(2, '0')} 分`;
  if (minutes) return `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒`;
  return `${seconds} 秒`;
}

/**
 * Places each pending approval under the turn that asked for it. A request whose task is not
 * displayed falls back to the member's current turn, then to the `''` key (end of the feed),
 * so a question is never hidden by paging or filtering.
 */
export function assignApprovals(
  approvals: readonly ApprovalRequest[],
  turns: readonly TaskRecord[],
  agentId: string,
): Map<string, ApprovalRequest[]> {
  const shown = new Set(turns.map((task) => task.id));
  let current = '';
  for (const task of turns) {
    if (task.status === 'waiting_approval') current = task.id;
  }
  const out = new Map<string, ApprovalRequest[]>();
  for (const approval of approvals) {
    if (
      (agentId && approval.agentId !== agentId) ||
      approval.status !== 'pending'
    )
      continue;
    const key =
      approval.taskId && shown.has(approval.taskId) ? approval.taskId : current;
    const list = out.get(key);
    if (list) list.push(approval);
    else out.set(key, [approval]);
  }
  return out;
}
