import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { OfficeSnapshot, AgentWorkStatus } from '@agent-office/shared';
import { RoomsService } from '../rooms/rooms.service';
import { StateStoreService } from '../store/state-store.service';
import { OfficeGateway } from './office.gateway';
/** Projects durable task state into reconnect snapshots, independently of transient animation events. */
@Injectable()
export class SnapshotService implements OnModuleInit, OnModuleDestroy {
 private readonly serverId = randomUUID();
 private unsubscribe?: () => void;
 constructor(private readonly rooms: RoomsService, private readonly store: StateStoreService, private readonly gateway: OfficeGateway) {}
 onModuleInit() { this.unsubscribe = this.store.onStateChange(() => this.gateway.invalidate(this.store.revision)); }
 onModuleDestroy() { this.unsubscribe?.(); }
 getSnapshot(): OfficeSnapshot {
  const rooms = this.rooms.listRooms();
  const ids = new Set(rooms.map(r => r.id));
  const all = this.store.snapshotTasks().filter(t => ids.has(t.roomId));
  const active = new Set(['queued','running','waiting_approval']);
  const counts = new Map<string, number>();
  const tasks = all.filter(t => { const count = counts.get(t.roomId) ?? 0; counts.set(t.roomId, count + 1); return active.has(t.status) || count < 50; });
  const approvals = rooms.flatMap(r => this.store.listRoomApprovals(r.id, true));
  const agentStates: OfficeSnapshot['agentStates'] = {};
  for (const room of rooms) for (const agent of room.agents) {
   const own = all.filter(t => t.roomId === room.id && t.agentId === agent.id);
   const task = own.find(t => t.status === 'running' || t.status === 'waiting_approval') ?? own.find(t => t.status === 'queued') ?? own[0];
   const children = task ? all.filter(t => t.roomId === room.id && t.parentTaskId === task.id) : [];
   const activeChildren = children.filter(c => active.has(c.status));
   const waitingOnChildren = Boolean(task && children.length > 0 && activeChildren.length > 0 && task.status !== 'cancelled');
   const doneChildren = children.length - activeChildren.length;
   const status: AgentWorkStatus = !task ? 'idle' : task.status === 'waiting_approval' ? 'waiting_approval' : waitingOnChildren ? 'delegating' : active.has(task.status) ? 'thinking' : ['failed','stalled'].includes(task.status) ? 'error' : 'idle';
   const bubbleText = waitingOnChildren ? `等待团队回执 (${doneChildren}/${children.length})…` : undefined;
   agentStates[room.id + ':' + agent.id] = {roomId: room.id, agentId: agent.id, status, taskId: task?.id, bubbleText, lastUpdated: task?.heartbeatAt ?? room.updatedAt, approvalId: approvals.find(a => a.taskId === task?.id && a.agentId === agent.id && a.roomId === room.id)?.id, worktreeBranch: task?.worktreeBranch};
  }
  return {serverId:this.serverId,revision:this.store.revision,rooms,tasks,approvals,agentStates};
 }
}
