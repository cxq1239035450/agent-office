import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AgentProfile,
  DispatchTaskResponse,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { StateStoreService } from '../store/state-store.service';
import {
  buildLeadWakeupPrompt,
  listTeamAssignments,
  type FanInBarrierCoordinator,
} from './fan-in-barrier';
import type { TaskSettlement } from './task-status';

interface Ports {
  store: StateStoreService;
  gateway: OfficeGateway;
  settlement: TaskSettlement;
  barriers: Pick<FanInBarrierCoordinator, 'isDelivered' | 'markDelivered'>;
  currentRoom: (room: RoomConfig) => RoomConfig;
  wakeLead: (
    room: RoomConfig,
    lead: AgentProfile,
    request: { prompt: string; parentTaskId: string; sessionId?: string },
  ) => Promise<DispatchTaskResponse>;
}

/**
 * Closing report for work the user gave a specialist directly. The lead never saw that request,
 * so once the task and everything handed on from it have settled, the lead is started once with
 * all receipts. One specialist working alone reports back directly unless the room asks otherwise.
 * State lives in memory only, like the fan-in barrier.
 */
export class ClosingSummary {
  private readonly pending = new Map<string, RoomConfig>();
  /** Handoffs still waiting for the user's consent, per directly assigned task. */
  private readonly held = new Map<string, number>();
  private readonly starting = new Set<string>();
  private scheduled = false;

  constructor(private readonly ports: Ports) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Follow a directly assigned task until it and the work handed on from it have settled. */
  watch(room: RoomConfig, rootTaskId: string): void {
    this.pending.set(rootTaskId, room);
    this.scheduleEvaluation();
  }

  /** A handoff that waits for the user's consent keeps the summary open. */
  hold(rootTaskId: string): () => void {
    this.held.set(rootTaskId, (this.held.get(rootTaskId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.held.get(rootTaskId) ?? 1) - 1;
      if (left > 0) this.held.set(rootTaskId, left);
      else this.held.delete(rootTaskId);
      this.scheduleEvaluation();
    };
  }

  drop(rootTaskId: string): void {
    this.pending.delete(rootTaskId);
  }

  dropRoom(roomId: string): void {
    for (const [id, room] of Array.from(this.pending))
      if (room.id === roomId) this.pending.delete(id);
  }

  clear(): void {
    this.pending.clear();
    this.held.clear();
  }

  scheduleEvaluation(): void {
    if (this.pending.size === 0 || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      try {
        this.evaluate();
      } catch {
        // The store may already be closed during shutdown.
      }
    });
  }

  private group(root: TaskRecord): TaskRecord[] {
    return [
      root,
      ...listTeamAssignments(this.ports.store, root.roomId, root.id).filter(
        (t) => t.peer?.kind === 'handoff',
      ),
    ];
  }

  evaluate(): void {
    const { store, settlement, barriers } = this.ports;
    for (const [rootId, snapshot] of Array.from(this.pending)) {
      if (this.held.get(rootId)) continue;
      const root = store.getTask(rootId);
      // A task the user stopped gets no report on top.
      if (!root || root.status === 'cancelled') {
        this.pending.delete(rootId);
        continue;
      }
      const group = this.group(root);
      if (group.some((t) => !settlement.settled(t))) continue;
      this.pending.delete(rootId);
      const room = this.ports.currentRoom(snapshot);
      if (group.length < 2 && room.closingSummary !== 'always') continue;
      if (group.every((t) => barriers.isDelivered(t.id))) continue;
      const lead = room.agents.find((a) => a.id === room.leadAgentId);
      if (!lead || lead.id === root.agentId) continue;
      void this.start(room, lead, root, group).catch((err: unknown) => {
        this.ports.gateway.broadcast({
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          roomId: room.id,
          agentId: lead.id,
          provider: lead.provider,
          status: 'error',
          bubbleText: '成员结果已收齐，主管汇总启动失败，请手动请求汇总',
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  private async start(
    room: RoomConfig,
    lead: AgentProfile,
    root: TaskRecord,
    group: TaskRecord[],
  ): Promise<DispatchTaskResponse | undefined> {
    if (this.starting.has(root.id)) return undefined;
    this.starting.add(root.id);
    try {
      const { store, settlement } = this.ports;
      const byLead = root.agentId === lead.id;
      const result = await this.ports.wakeLead(room, lead, {
        prompt: buildLeadWakeupPrompt({
          entries: group.map((original) => ({
            original,
            latest: settlement.latest(original),
          })),
          ...(byLead ? { parentTask: root } : { direct: root }),
        }),
        parentTaskId: root.id,
        // A specialist's CLI session must never be resumed as the lead's.
        sessionId:
          (byLead ? root.sessionId : undefined) ??
          store.getAgentSession(room.id, lead.id)?.sessionId,
      });
      this.ports.barriers.markDelivered(group.map((t) => t.id));
      return result;
    } finally {
      this.starting.delete(root.id);
    }
  }

  /**
   * The user asks the lead for a summary of settled work, whatever was reported before. Accepts
   * any task of the piece of work and resolves it to the request the summary belongs to.
   */
  async summarize(
    snapshot: RoomConfig,
    task: TaskRecord,
  ): Promise<DispatchTaskResponse> {
    const { store, settlement } = this.ports;
    const room = this.ports.currentRoom(snapshot);
    const lead = room.agents.find((a) => a.id === room.leadAgentId);
    if (!lead) throw new BadRequestException('当前工作区没有主管。');
    if (task.reviewOf || task.reworkOf)
      throw new BadRequestException('请在原任务上请求汇总。');
    let root = task;
    if (task.peer) root = store.getTask(task.peer.fromTaskId) ?? task;
    const parent = root.parentTaskId
      ? store.getTask(root.parentTaskId)
      : undefined;
    if (
      root.agentId !== lead.id &&
      root.routeMode === 'delegated' &&
      parent?.roomId === room.id &&
      parent.agentId === lead.id &&
      parent.routeMode === 'router'
    )
      root = parent;
    const byLead = root.agentId === lead.id;
    const group = byLead
      ? listTeamAssignments(store, room.id, root.id)
      : this.group(root);
    if (!group.length)
      throw new BadRequestException('这项任务没有可汇总的成员结果。');
    if (
      group.some((t) => !settlement.settled(t)) ||
      (byLead && !settlement.settled(root)) ||
      this.held.get(root.id)
    )
      throw new BadRequestException('仍有任务未结束，结束后再请主管汇总。');
    if (this.starting.has(root.id))
      throw new BadRequestException('主管汇总正在启动。');
    this.pending.delete(root.id);
    const result = await this.start(room, lead, root, group);
    if (!result) throw new BadRequestException('主管汇总正在启动。');
    return result;
  }
}
