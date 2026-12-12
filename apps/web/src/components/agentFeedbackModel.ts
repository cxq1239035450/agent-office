import type { TaskRecord, TaskStatus } from "@agent-office/shared";

const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "queued",
  "running",
  "waiting_approval",
]);

export const isActiveTask = (task: Pick<TaskRecord, "status">) =>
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
    const key = task.sessionId ? `session:${task.sessionId}` : `task:${task.id}`;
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
    (a, b) => b.lastTurnAt.localeCompare(a.lastTurnAt) || b.key.localeCompare(a.key),
  );
}

/** Newest task overall, plus the newest one that already produced a final reply. */
export function pickLatestFeedback(tasks: readonly TaskRecord[]): {
  latest?: TaskRecord;
  lastFinished?: TaskRecord;
} {
  const sorted = [...tasks].sort(byCreatedAsc).reverse();
  return {
    latest: sorted[0],
    lastFinished: sorted.find((task) => !isActiveTask(task)),
  };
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

/** Merges two task lists by id, preferring entries from `fresh`. */
export function mergeTasks(
  fresh: readonly TaskRecord[],
  older: readonly TaskRecord[],
): TaskRecord[] {
  const merged = new Map<string, TaskRecord>();
  for (const task of older) merged.set(task.id, task);
  for (const task of fresh) merged.set(task.id, task);
  return [...merged.values()];
}
