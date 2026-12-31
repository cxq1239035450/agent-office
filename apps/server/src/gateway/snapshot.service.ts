import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  OfficeSnapshot,
  AgentWorkStatus,
  ApprovalRequest,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import { RoomsService } from '../rooms/rooms.service';
import { StateStoreService } from '../store/state-store.service';
import { latestTask } from '../runtime/quality-review';
import { OfficeGateway } from './office.gateway';

const executing = (task: TaskRecord) =>
  task.status === 'running' || task.status === 'waiting_approval';

/**
 * Projects durable task state into reconnect snapshots, independently of transient animation events.
 *
 * Every connected client refetches after each `snapshot-invalidated` frame, so the built snapshot is
 * cached until the store revision or the room roster changes. Room mutations do not bump the store
 * revision, hence the cache key also covers room identity, `updatedAt`, and agent ids.
 */
@Injectable()
export class SnapshotService implements OnModuleInit, OnModuleDestroy {
  private readonly serverId = randomUUID();
  private unsubscribe?: () => void;
  private cache?: {
    key: string;
    rooms: RoomConfig[];
    snapshot: OfficeSnapshot;
  };

  constructor(
    private readonly rooms: RoomsService,
    private readonly store: StateStoreService,
    private readonly gateway: OfficeGateway,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.store.onStateChange(() =>
      this.gateway.invalidate(this.store.revision),
    );
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  getSnapshot(): OfficeSnapshot {
    const rooms = this.rooms.listRooms();
    const revision = this.store.revision;
    const key = `${revision}|${rooms.map((r) => `${r.id}@${r.updatedAt}:${r.agents.map((a) => a.id).join('+')}`).join(',')}`;
    const cached = this.cache;
    if (
      cached &&
      cached.key === key &&
      cached.rooms.length === rooms.length &&
      cached.rooms.every((r, i) => r === rooms[i])
    ) {
      return cached.snapshot;
    }
    const snapshot = this.buildSnapshot(rooms, revision);
    this.cache = { key, rooms, snapshot };
    return snapshot;
  }

  /** The store already limits room history and keeps each member's last task plus unfinished reviews. */
  private buildSnapshot(rooms: RoomConfig[], revision: number): OfficeSnapshot {
    const ids = new Set(rooms.map((room) => room.id));
    const tasks = this.store
      .snapshotTasks()
      .filter((task) => ids.has(task.roomId));
    const byId = new Map(tasks.map((task) => [task.id, task]));
    // A quiet reviewer's latest task can point outside the 50 most recent turns.
    // Include the reviewed version and its original assignment for the usual one repair.
    for (const task of tasks.slice()) {
      // A follow-up should remain discoverable even if its original goal predates the window.
      if (task.goalId && !byId.has(task.goalId)) {
        const goal = this.store.getTask(task.goalId);
        if (goal?.roomId === task.roomId && !goal.goalId) {
          byId.set(goal.id, goal);
          tasks.push(goal);
        }
      }
      let source = task;
      for (let depth = 0; depth < 2; depth++) {
        const id = source.reviewOf ?? source.reworkOf;
        if (!id) break;
        const parent = byId.get(id) ?? this.store.getTask(id);
        if (!parent || parent.roomId !== task.roomId) break;
        if (!byId.has(id)) {
          byId.set(id, parent);
          tasks.push(parent);
        }
        source = parent;
      }
    }
    const current = new Map<string, TaskRecord>();
    const children = new Map<string, TaskRecord[]>();
    for (const task of tasks) {
      const key = task.roomId + ':' + task.agentId;
      const previous = current.get(key);
      // Newest first. A queued task must never hide live work, and the queue is FIFO.
      if (
        !previous ||
        (!executing(previous) && (executing(task) || task.status === 'queued'))
      ) {
        current.set(key, task);
      }
      if (
        task.parentTaskId &&
        task.routeMode === 'delegated' &&
        !task.reviewOf &&
        !task.reworkOf
      ) {
        pushTo(children, task.parentTaskId, task);
      }
    }

    const approvalsByRoom = new Map<string, ApprovalRequest[]>();
    for (const a of this.store.listPendingApprovals())
      if (ids.has(a.roomId)) pushTo(approvalsByRoom, a.roomId, a);
    const approvals = rooms.flatMap((r) => approvalsByRoom.get(r.id) ?? []);
    const approvalByTask = new Map<string, ApprovalRequest>();
    for (const a of approvals) {
      const k = `${a.roomId}:${a.agentId}:${a.taskId ?? ''}`;
      if (!approvalByTask.has(k)) approvalByTask.set(k, a);
    }

    const agentStates: OfficeSnapshot['agentStates'] = {};
    for (const room of rooms)
      for (const agent of room.agents) {
        const key = room.id + ':' + agent.id;
        const task = current.get(key);
        const assigned =
          task && agent.id === room.leadAgentId && task.status !== 'cancelled'
            ? (children
                .get(task.id)
                ?.filter((child) => child.roomId === room.id) ?? [])
            : [];
        const pending = assigned.filter((child) => {
          const latest = latestTask(child, { getTask: (id) => byId.get(id) });
          return (
            executing(latest) ||
            latest.status === 'queued' ||
            ['pending', 'reviewing', 'reworking'].includes(
              latest.review?.status ?? '',
            )
          );
        }).length;
        let status: AgentWorkStatus = 'idle';
        let bubbleText: string | undefined;
        if (task?.status === 'waiting_approval') status = 'waiting_approval';
        else if (pending) {
          status = 'delegating';
          bubbleText = `等待团队回执 (${assigned.length - pending}/${assigned.length})…`;
        } else if (task?.status === 'queued') {
          status = 'queued';
          bubbleText = task.summary || '排队等待执行…';
        } else if (task?.status === 'running') {
          status = 'thinking';
        } else if (task?.status === 'failed' || task?.status === 'stalled')
          status = 'error';
        agentStates[key] = {
          roomId: room.id,
          agentId: agent.id,
          status,
          taskId: task?.id,
          bubbleText,
          lastUpdated: task?.heartbeatAt ?? room.updatedAt,
          worktreeBranch: task?.worktreeBranch,
          approvalId: approvalByTask.get(
            `${room.id}:${agent.id}:${task?.id ?? ''}`,
          )?.id,
        };
      }
    return {
      serverId: this.serverId,
      revision,
      rooms,
      tasks,
      approvals,
      agentStates,
    };
  }
}

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
