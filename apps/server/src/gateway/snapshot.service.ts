import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { OfficeSnapshot, AgentWorkStatus, ApprovalRequest, RoomConfig, TaskRecord } from '@agent-office/shared';
import { RoomsService } from '../rooms/rooms.service';
import { StateStoreService } from '../store/state-store.service';
import { OfficeGateway } from './office.gateway';

const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting_approval']);
const RECENT_TASKS_PER_ROOM = 50;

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
 private cache?: { key: string; rooms: RoomConfig[]; snapshot: OfficeSnapshot };
 constructor(private readonly rooms: RoomsService, private readonly store: StateStoreService, private readonly gateway: OfficeGateway) {}
 onModuleInit() { this.unsubscribe = this.store.onStateChange(() => this.gateway.invalidate(this.store.revision)); }
 onModuleDestroy() { this.unsubscribe?.(); }

 getSnapshot(): OfficeSnapshot {
  const rooms = this.rooms.listRooms();
  const revision = this.store.revision;
  const key = `${revision}|${rooms.map(r => `${r.id}@${r.updatedAt}:${r.agents.map(a => a.id).join('+')}`).join(',')}`;
  const cached = this.cache;
  if (cached && cached.key === key && cached.rooms.length === rooms.length && cached.rooms.every((r, i) => r === rooms[i])) {
   return cached.snapshot;
  }
  const snapshot = this.buildSnapshot(rooms, revision);
  this.cache = { key, rooms, snapshot };
  return snapshot;
 }

 private buildSnapshot(rooms: RoomConfig[], revision: number): OfficeSnapshot {
  const ids = new Set(rooms.map(r => r.id));
  const all = this.store.snapshotTasks().filter(t => ids.has(t.roomId));
  const perRoomCount = new Map<string, number>();
  const byAgent = new Map<string, TaskRecord[]>();
  const byParent = new Map<string, TaskRecord[]>();
  const tasks: TaskRecord[] = [];
  for (const t of all) {
   const count = perRoomCount.get(t.roomId) ?? 0;
   perRoomCount.set(t.roomId, count + 1);
   if (ACTIVE_STATUSES.has(t.status) || count < RECENT_TASKS_PER_ROOM) tasks.push(t);
   pushTo(byAgent, `${t.roomId}:${t.agentId}`, t);
   if (t.parentTaskId) pushTo(byParent, `${t.roomId}:${t.parentTaskId}`, t);
  }

  const approvalsByRoom = new Map<string, ApprovalRequest[]>();
  for (const a of this.store.listPendingApprovals()) if (ids.has(a.roomId)) pushTo(approvalsByRoom, a.roomId, a);
  const approvals = rooms.flatMap(r => approvalsByRoom.get(r.id) ?? []);
  const approvalByTask = new Map<string, ApprovalRequest>();
  for (const a of approvals) {
   const k = `${a.roomId}:${a.agentId}:${a.taskId ?? ''}`;
   if (!approvalByTask.has(k)) approvalByTask.set(k, a);
  }

  const agentStates: OfficeSnapshot['agentStates'] = {};
  for (const room of rooms) for (const agent of room.agents) {
   const own = byAgent.get(`${room.id}:${agent.id}`) ?? [];
   const task = own.find(t => t.status === 'running' || t.status === 'waiting_approval') ?? own.find(t => t.status === 'queued') ?? own[0];
   const children = task ? byParent.get(`${room.id}:${task.id}`) ?? [] : [];
   const activeChildren = children.filter(c => ACTIVE_STATUSES.has(c.status));
   const waitingOnChildren = Boolean(task && children.length > 0 && activeChildren.length > 0 && task.status !== 'cancelled');
   const doneChildren = children.length - activeChildren.length;
   const status: AgentWorkStatus = !task ? 'idle' : task.status === 'waiting_approval' ? 'waiting_approval' : waitingOnChildren ? 'delegating' : ACTIVE_STATUSES.has(task.status) ? 'thinking' : ['failed','stalled'].includes(task.status) ? 'error' : 'idle';
   const bubbleText = waitingOnChildren ? `等待团队回执 (${doneChildren}/${children.length})…` : undefined;
   const approvalId = approvalByTask.get(`${room.id}:${agent.id}:${task?.id ?? ''}`)?.id;
   agentStates[room.id + ':' + agent.id] = {roomId: room.id, agentId: agent.id, status, taskId: task?.id, bubbleText, lastUpdated: task?.heartbeatAt ?? room.updatedAt, approvalId, worktreeBranch: task?.worktreeBranch};
  }
  return {serverId:this.serverId,revision,rooms,tasks,approvals,agentStates};
 }
}

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
 const list = map.get(key);
 if (list) list.push(value); else map.set(key, [value]);
}
