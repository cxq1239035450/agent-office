import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  GoalListItem,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import { api } from '../api/client';
import { recentGoals } from '../components/memberWorkbenchModel';
import { useEventCallback } from './useEventCallback';

type Page<T> = { items: T[]; before?: string };
interface History<T> extends Page<T> {
  key: string;
  loading?: boolean;
  error?: boolean;
}

/** Keep a stable snapshot while paging. A reply for a previous search or room must never win. */
function useGoalPages<T extends { id: string }>(
  key: string,
  read: (before: string | undefined, signal: AbortSignal) => Promise<Page<T>>,
  delay = 0,
  revision = 0,
) {
  const [page, setPage] = useState<History<T>>();
  const request = useRef<AbortController | undefined>(undefined);
  const current = key && page?.key === key ? page : undefined;
  const load = useEventCallback(async (before?: string) => {
    if (!key) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (current) setPage({ ...current, loading: true, error: false });
    try {
      const merged = new Map<string, T>();
      if (before)
        for (const item of current?.items ?? []) merged.set(item.id, item);
      // A manual merge, rollback or reconnect can change a task outside the live
      // snapshot. Refresh the visible pages without dropping the user's position.
      const targetSize = before ? 0 : (current?.items.length ?? 0);
      let cursor = before;
      do {
        const next = await read(cursor, controller.signal);
        if (controller.signal.aborted) return;
        for (const item of next.items)
          if (!merged.has(item.id)) merged.set(item.id, item);
        if (next.before && next.before === cursor)
          throw new Error('重复的历史记录位置');
        cursor = next.before;
      } while (cursor && merged.size < targetSize);
      setPage({ key, items: [...merged.values()], before: cursor });
    } catch {
      if (!controller.signal.aborted)
        setPage({ key, items: current?.items ?? [], before, error: true });
    }
  });
  useEffect(() => {
    if (!key) return;
    const timer = window.setTimeout(() => void load(), delay);
    return () => {
      window.clearTimeout(timer);
      request.current?.abort();
    };
  }, [key, delay, load, revision]);
  return {
    items: current?.items,
    loading: !!key && (!current || !!current.loading),
    error: !!current?.error,
    hasMore: !!current?.before,
    loadMore: () => void load(current?.before),
  };
}

const title = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 240);

/** The index contains only root instructions. Live snapshots supply the latest execution state. */
export function useGoalIndex(
  rooms: RoomConfig[],
  tasks: TaskRecord[],
  query: string,
  preview: boolean,
) {
  const scope = rooms
    .map((r) => r.id)
    .sort()
    .join(',');
  const term = query.trim().toLowerCase();
  const history = useGoalPages<GoalListItem>(
    preview || !scope ? '' : JSON.stringify([scope, term]),
    (before, signal) => api.listGoals(term, before, signal),
    term ? 180 : 0,
  );
  const { groups, latestRoomId } = useMemo(() => {
    const owners = new Map(rooms.map((r) => [r.id, r]));
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const index = new Map<string, GoalListItem>();
    const counts = new Map<string, number>();
    const statuses = new Map<string, string>();
    const matches = new Set<string>();
    const server = new Map(history.items?.map((item) => [item.id, item]));
    for (const item of server.values()) {
      if (owners.has(item.roomId)) index.set(item.id, item);
    }
    // A new task can arrive on the socket before the history request resolves.
    // Do not depend on the response order, or on the 50-task snapshot retaining a root.
    for (const { task, state } of recentGoals(rooms, tasks)) {
      const rootId = task.goalId ?? task.id;
      const root = byId.get(rootId) ?? server.get(rootId);
      if (!root || root.roomId !== task.roomId) continue;
      const stored = server.get(rootId);
      const additional =
        !stored ||
        task.createdAt > stored.latestAt ||
        (task.createdAt === stored.latestAt &&
          task.id !== stored.latestId &&
          !statuses.has(rootId));
      if (additional) counts.set(rootId, (counts.get(rootId) ?? 0) + 1);
      const owner = owners.get(task.roomId);
      const recipient = owner?.agents.find((a) => a.id === task.agentId);
      if (
        !term ||
        [
          task.prompt,
          task.agentName,
          owner?.name,
          recipient?.name,
          recipient?.title,
        ].some((s) => s?.toLowerCase().includes(term))
      )
        matches.add(rootId);
      if (statuses.has(rootId)) continue;
      if (stored && stored.latestAt > task.createdAt) continue;
      statuses.set(rootId, state);
      index.set(rootId, {
        id: rootId,
        roomId: root.roomId,
        agentId: root.agentId,
        agentName: root.agentName,
        prompt: title(root.prompt),
        latestId: task.id,
        latestAt: task.createdAt,
        status: task.status,
        turnCount: stored?.turnCount ?? 0,
      });
    }
    const byRoom = new Map<
      string,
      Array<{ goal: GoalListItem; state: string }>
    >();
    for (const goal of [...index.values()].sort((a, b) =>
      b.latestAt.localeCompare(a.latestAt),
    )) {
      if (term && !matches.has(goal.id) && !server.has(goal.id)) continue;
      const room = owners.get(goal.roomId);
      if (!room) continue;
      const rows = byRoom.get(room.id) ?? [];
      const state =
        statuses.get(goal.id) ??
        (goal.status === 'completed'
          ? '已完成'
          : goal.status === 'cancelled'
            ? '已取消'
            : goal.status === 'waiting_approval'
              ? '待审批'
              : goal.status === 'running' || goal.status === 'queued'
                ? '进行中'
                : '需处理');
      rows.push({
        goal: {
          ...goal,
          turnCount: Math.max(1, goal.turnCount + (counts.get(goal.id) ?? 0)),
        },
        state,
      });
      byRoom.set(room.id, rows);
    }
    return { groups: byRoom, latestRoomId: byRoom.keys().next().value };
  }, [rooms, tasks, history.items, term]);
  return { ...history, groups, latestRoomId };
}

export function useGoalThread(
  goal: { roomId: string; id: string | null } | undefined,
  tasks: TaskRecord[],
  preview: boolean,
  revision: number,
) {
  const roomId = goal?.roomId;
  const id = goal?.id;
  const page = useGoalPages<TaskRecord>(
    !preview && roomId && id ? JSON.stringify([roomId, id]) : '',
    async (before, signal) => {
      if (!roomId || !id) return { items: [] };
      const result = await api.getGoalHistory(roomId, id, before, signal);
      return { items: result.tasks, before: result.before };
    },
    0,
    revision,
  );
  const related = useMemo(() => {
    if (id === null) return [];
    if (!id || !roomId) return tasks;
    const byId = new Map<string, TaskRecord>();
    const children = new Map<string, string[]>();
    for (const t of [...(page.items ?? []), ...tasks]) {
      if (t.roomId === roomId) byId.set(t.id, t);
    }
    for (const t of byId.values()) {
      const source = t.reviewOf ?? t.reworkOf ?? t.parentTaskId ?? t.goalId;
      if (!source) continue;
      const list = children.get(source) ?? [];
      list.push(t.id);
      children.set(source, list);
    }
    // Server pages can include records whose intermediate parent is on an older page.
    const ids = new Set([id, ...(page.items ?? []).map((t) => t.id)]);
    for (const key of ids)
      for (const child of children.get(key) ?? []) ids.add(child);
    return [...byId.values()].filter((t) => ids.has(t.id));
  }, [id, roomId, page.items, tasks]);
  return {
    tasks: related,
    newGoal: id === null,
    loading: page.loading,
    error: page.error,
    hasMore: page.hasMore,
    loadMore: page.loadMore,
  };
}
