import { BadRequestException } from '@nestjs/common';
import type {
  AgentProfile,
  CollaborationTrace,
  DispatchTaskRequest,
  RoomConfig,
  TaskPeerLink,
  TaskRecord,
} from '@agent-office/shared';
import type { StateStoreService } from '../store/state-store.service';
import type { CollaborationCoordinator } from './collaboration-coordinator';
import type { ReviewDispatch } from './quality-review';
import { requireGoal } from './goal-thread';
import { engineLimit } from './engine-health';
import { roomWorkerLimit } from './task-scheduler';
import { MAX_PROMPT_LENGTH } from './fan-in-barrier';
import { normalizeHandoffMetadata } from './team-brief';

/** The scheduler only accepts a validated plan. Internal fields never come from an HTTP DTO. */
export interface DispatchPlan {
  room: RoomConfig;
  agent: AgentProfile;
  dto: DispatchTaskRequest & { routeMode: TaskRecord['routeMode'] };
  taskId: string;
  parentTaskId?: string;
  /** Inherited by child work, never accepted from a client. */
  goalTurnId?: string;
  internal?: ReviewDispatch;
  existing?: TaskRecord;
  collaboration?: CollaborationTrace;
  handoff?: TaskRecord['handoff'];
  /** A colleague started this task; the peer controller has already checked the request. */
  peer?: TaskPeerLink;
  continuing: boolean;
  now: string;
}

export class DispatchPlanner {
  constructor(
    private readonly stateStore: StateStoreService,
    private readonly collaborations: CollaborationCoordinator,
  ) {}

  prepare(
    room: RoomConfig,
    profile: AgentProfile,
    dto: DispatchTaskRequest,
    taskId: string,
    internal?: ReviewDispatch,
    /** Placeholder record of a task that waited for its dependencies. */
    existing?: TaskRecord,
    /** Private controller metadata, never copied from the HTTP request. */
    stepTrace?: CollaborationTrace,
    continuing = false,
    peerLink?: TaskPeerLink,
  ): DispatchPlan {
    const peer = existing?.peer ?? peerLink;
    // A profile may change while this task is awaiting its execution slot.
    const agent = { ...profile };
    const cleanPrompt = dto.prompt?.trim();
    if (!cleanPrompt) {
      throw new BadRequestException('prompt is required');
    }
    if (cleanPrompt.length > MAX_PROMPT_LENGTH) {
      throw new BadRequestException(
        `prompt exceeds maximum length (${MAX_PROMPT_LENGTH} chars)`,
      );
    }

    const now = new Date().toISOString();
    const routeMode =
      dto.routeMode ??
      (agent.id === room.leadAgentId ? 'router' : 'pass_through');
    if (
      routeMode === 'delegated' &&
      (agent.id === room.leadAgentId || agent.roleType !== 'worker')
    ) {
      throw new BadRequestException(
        '主管只能派单给专员，不能将子任务排在自己的队列中。',
      );
    }
    const goalId = existing?.goalId ?? dto.goalId;
    if (goalId !== undefined || dto.newGoal) {
      if (
        (goalId !== undefined && (typeof goalId !== 'string' || dto.newGoal)) ||
        routeMode === 'delegated' ||
        (routeMode === 'router') !== (agent.id === room.leadAgentId) ||
        dto.parentTaskId ||
        (!existing && dto.sessionId) ||
        stepTrace ||
        internal ||
        peer
      ) {
        throw new BadRequestException(
          '新目标和追问只能选择一种，且仅适用于当前工作区内不指定上级任务或会话的主管任务或直接派发。',
        );
      }
      if (goalId !== undefined) requireGoal(this.stateStore, room.id, goalId);
    }
    const collaboration =
      existing?.collaboration ??
      stepTrace ??
      this.collaborations.prepare(
        room,
        agent,
        dto,
        Boolean(internal || existing),
      );
    const step = collaboration?.step;
    if (step) this.collaborations.assertParent(dto.parentTaskId);
    if (dto.hive) {
      if (
        routeMode !== 'router' ||
        agent.id !== room.leadAgentId ||
        agent.roleType !== 'lead' ||
        dto.parentTaskId ||
        internal
      ) {
        throw new BadRequestException('蜂巢模式仅适用于发给主管的新任务。');
      }
      const workers = room.agents.filter(
        (a) => a.roleType === 'worker' && a.id !== agent.id,
      );
      if (workers.length < 2)
        throw new BadRequestException(
          '蜂巢模式需要至少两名专员。请补充团队或切回常规模式。',
        );
      dto = {
        ...dto,
        mandate: [
          dto.mandate,
          '[蜂巢模式]',
          `先用 list_room_agents 核对成员和在途任务。当前有 ${workers.length} 名专员，工作室并发上限 ${roomWorkerLimit()}，每个引擎并发上限 ${engineLimit()}。职责相当时把任务分散到不同引擎。不重复派发在途工作。`,
          '可独立执行的部分优先用 delegate_batch 一次派给 2–8 名不同专员，分别写清职责、互不重叠的 expectedFiles、验收方法和交接信息。工具不可用时用 delegate_task(wait=false, isolateWorktree=true) 分别派发。简单问题直接答复，不为凑人数拆单。',
          '有依赖的部分用 delegate_task(dependsOn) 串联。批次部分受理时保留已返回的任务 ID，核实缺项后再处理。立即用 wait_for_tasks 等待已受理的全部 ID。汇总最新返工版本、验证证据及待处理问题，保留人工审批和合并边界。',
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }
    const resolvedParentTaskId = existing
      ? existing.parentTaskId
      : this.resolveParentTaskId(room, dto, routeMode);
    if (
      resolvedParentTaskId &&
      !step &&
      !internal &&
      !peer &&
      routeMode === 'delegated'
    ) {
      const parent = this.stateStore.getTask(resolvedParentTaskId);
      if (parent?.collaboration && parent.collaboration.mode !== 'supervisor') {
        throw new BadRequestException(
          '本次协作的分工由系统管理，不能额外派单。',
        );
      }
    }
    const handoff = existing?.handoff ?? normalizeHandoffMetadata(dto);
    const sourceId = internal?.source.id ?? resolvedParentTaskId;
    const goalTurnId =
      dto.newGoal || goalId
        ? taskId
        : sourceId
          ? this.stateStore.enclosingGoalTurn(room.id, sourceId)
          : undefined;
    // A lead callback can resume its own turn, never the general session
    // passed as a fallback by a summary or a fan-in notification.
    let sessionId = dto.sessionId;
    if (sessionId && goalTurnId && !existing) {
      const owner = this.stateStore.getTask(goalTurnId);
      if (
        owner?.agentId !== agent.id ||
        owner.provider !== agent.provider ||
        owner.sessionId !== sessionId
      )
        sessionId = undefined;
    }
    return {
      room,
      agent,
      taskId,
      dto: { ...dto, prompt: cleanPrompt, routeMode, goalId, sessionId },
      parentTaskId: resolvedParentTaskId,
      goalTurnId,
      internal,
      existing,
      collaboration,
      handoff,
      peer,
      now,
      continuing,
    };
  }
  /** Uses an explicit parent; otherwise links to the lead's running task only when it is unambiguous. */
  private resolveParentTaskId(
    room: RoomConfig,
    dto: DispatchTaskRequest,
    routeMode: TaskRecord['routeMode'],
  ): string | undefined {
    if (dto.parentTaskId) {
      const parent = this.stateStore.getTask(dto.parentTaskId);
      if (!parent || parent.roomId !== room.id) {
        throw new BadRequestException('关联的上级任务不在当前工作室。');
      }
      return parent.id;
    }
    if (routeMode !== 'delegated') return undefined;
    const active = this.stateStore
      .listRoomTasks(room.id, 25)
      .filter(
        (t) =>
          t.agentId === room.leadAgentId &&
          (t.status === 'running' || t.status === 'waiting_approval'),
      );
    return active.length === 1 ? active[0].id : undefined;
  }
}
