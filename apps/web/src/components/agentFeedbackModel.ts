import type { TaskRecord, TaskStatus } from '@agent-office/shared';

const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'queued',
  'running',
  'waiting_approval',
]);

export const isActiveTask = (task: Pick<TaskRecord, 'status'>) =>
  ACTIVE_STATUSES.has(task.status);

/** One CLI conversation of an agent: every task that resumed the same CLI session. */
export interface AgentConversation {
  key: string;
  sessionId?: string;
  /** Oldest turn first, in the order the agent received them. */
  turns: TaskRecord[];
  startedAt: string;
  lastTurnAt: string;
}

const byCreatedAsc = (a: TaskRecord, b: TaskRecord) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Splits an agent's tasks into conversations by CLI `sessionId`.
 *
 * Pass-through turns resume the stored session and lead wake-ups resume the parent task's
 * session, so they share an id; "轻装新会话" clears the stored session, so the next turn
 * starts a new one. A task with no session yet (fresh run still in flight, or a failure
 * before the CLI reported one) is its own conversation.
 */
export function groupAgentConversations(
  tasks: readonly TaskRecord[],
): AgentConversation[] {
  const groups = new Map<string, AgentConversation>();
  for (const task of [...tasks].sort(byCreatedAsc)) {
    const key = task.sessionId
      ? `session:${task.sessionId}`
      : `task:${task.id}`;
    const group = groups.get(key);
    if (group) {
      group.turns.push(task);
      group.lastTurnAt = task.createdAt;
    } else {
      groups.set(key, {
        key,
        sessionId: task.sessionId,
        turns: [task],
        startedAt: task.createdAt,
        lastTurnAt: task.createdAt,
      });
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      b.lastTurnAt.localeCompare(a.lastTurnAt) || b.key.localeCompare(a.key),
  );
}

/** A new queued turn must not cover a running task or a pending approval. */
export function pickLatestFeedback(tasks: readonly TaskRecord[]): {
  latest?: TaskRecord;
  lastFinished?: TaskRecord;
  queued: TaskRecord[];
  history: TaskRecord[];
} {
  let executing: TaskRecord | undefined;
  let lastFinished: TaskRecord | undefined;
  const queued: TaskRecord[] = [];
  const history: TaskRecord[] = [];
  for (const task of tasks) {
    if (task.status === 'queued') queued.push(task);
    else if (isActiveTask(task)) executing = task;
    else if (!lastFinished || byFinishedAsc(task, lastFinished) > 0) {
      if (lastFinished) history.push(lastFinished);
      lastFinished = task;
    } else history.push(task);
  }
  queued.sort(byCreatedAsc);
  const latest = executing ?? queued.shift() ?? lastFinished;
  return { latest, lastFinished, queued, history };
}

function byFinishedAsc(a: TaskRecord, b: TaskRecord) {
  return (
    (a.completedAt ?? a.createdAt).localeCompare(
      b.completedAt ?? b.createdAt,
    ) || byCreatedAsc(a, b)
  );
}

/**
 * Assistant messages emitted before the final reply. Messages identical to the final reply
 * are dropped: some engines echo the last message again in their result frame.
 */
export function intermediateMessages(
  messages: readonly string[],
  finalReply: string,
): string[] {
  const finalText = finalReply.trim();
  const out: string[] = [];
  for (const message of messages) {
    const text = message.trim();
    if (!text || text === finalText || text === out[out.length - 1]) continue;
    out.push(text);
  }
  return out;
}

/** The room snapshot contains all active tasks. A cached history must never revive them. */
export function mergeTasks(
  fresh: readonly TaskRecord[],
  older: readonly TaskRecord[],
): TaskRecord[] {
  const merged = new Map<string, TaskRecord>();
  for (const task of older) {
    if (!isActiveTask(task)) merged.set(task.id, task);
  }
  for (const task of fresh) merged.set(task.id, task);
  return [...merged.values()];
}
