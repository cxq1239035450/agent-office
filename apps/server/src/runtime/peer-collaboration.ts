import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  engineBlock,
  engineName,
  type AgentProfile,
  type ApprovalRequest,
  type DispatchTaskRequest,
  type DispatchTaskResponse,
  type EngineStates,
  type PeerRequest,
  type PeerResponse,
  type RoomConfig,
  type TaskPeerLink,
  type TaskRecord,
} from '@agent-office/shared';
import { resolveApprovalPolicy } from '../common/approval-policy';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { StateStoreService } from '../store/state-store.service';
import { APPROVAL_DEFAULT_TIMEOUT_MS } from './approval.service';
import type { ClosingSummary } from './closing-summary';
import type { FanInBarrierCoordinator } from './fan-in-barrier';
import { ACTIVE_TASK_STATUSES, isTerminalTaskStatus } from './task-status';
import { stripHandoffNoise } from './team-brief';

/** Questions and handoffs one task may start, including handoffs still waiting for consent. */
export const PEER_LIMIT_PER_TASK = 2;
const PEER_PROMPT_MAX = 8_000;
const CONTEXT_MAX = 800;

interface Ports {
  store: StateStoreService;
  gateway: OfficeGateway;
  approvals: {
    requestApproval(
      room: RoomConfig,
      agent: AgentProfile,
      params: { question: string; wait?: boolean },
    ): Promise<ApprovalRequest>;
  };
  closing: Pick<ClosingSummary, 'watch' | 'hold'>;
  barriers: Pick<FanInBarrierCoordinator, 'register'>;
  currentRoom: (room: RoomConfig) => RoomConfig;
  dispatch: (
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
    peer: TaskPeerLink,
  ) => Promise<DispatchTaskResponse>;
  /** Stops one question without reporting its colleague as stopped. */
  cancel: (task: TaskRecord, note: string) => Promise<void>;
  engines?: () => EngineStates;
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max - 1) + '…';

/**
 * Specialists working together without the lead in between: a read-only question that is
 * answered at once, or a piece of work handed to a colleague's own worktree. Each request is
 * checked here before it reaches the dispatcher, which trusts the link it is given.
 */
export class PeerCollaboration {
  /** Handoffs waiting for the user's consent, per asking task. */
  private readonly awaiting = new Map<string, number>();
  private closing = false;
  private readonly stopWaiting = new AbortController();

  constructor(private readonly ports: Ports) {}

  shutdown(): void {
    this.closing = true;
    this.stopWaiting.abort();
  }

  private check(room: RoomConfig, req: PeerRequest) {
    const { store } = this.ports;
    const prompt = req.prompt?.trim();
    if (!prompt)
      throw new BadRequestException('请写明要问的问题或要转交的工作。');
    if (prompt.length > PEER_PROMPT_MAX)
      throw new BadRequestException(
        `内容过长（上限 ${PEER_PROMPT_MAX} 字），请精简后重试。`,
      );
    const from = store.getTask(req.fromTaskId);
    if (
      !from ||
      from.roomId !== room.id ||
      from.agentId !== req.fromAgentId ||
      from.status !== 'running'
    )
      throw new BadRequestException(
        '只能在自己正在执行的任务中咨询或转交同事。',
      );
    const asker = room.agents.find((a) => a.id === req.fromAgentId);
    if (!asker || asker.roleType !== 'worker' || asker.id === room.leadAgentId)
      throw new BadRequestException(
        '同事协同只适用于专员；主管请使用派单工具。',
      );
    // One level only: an answer or a handed-over task cannot pull in a third colleague.
    if (from.peer)
      throw new BadRequestException(
        '这项任务本身来自同事的咨询或转交，不能再继续咨询或转交。请在交付报告里写明需要协调的事项。',
      );
    const step = from.collaboration?.step;
    if (
      from.reviewOf ||
      step?.readOnly ||
      from.collaboration?.readOnly ||
      step?.kind === 'candidate'
    )
      throw new BadRequestException(
        '复查、只读分析和多引擎对比需要独立完成，不能咨询或转交同事。',
      );
    if (req.kind === 'handoff' && (from.reworkOf || step))
      throw new BadRequestException(
        from.reworkOf
          ? '返工任务需要由原执行人完成，不能转交。可以咨询同事。'
          : '本次协作的分工由系统管理，不能转交。可以咨询同事，或在交付报告里写明需要协调的事项。',
      );
    const target = room.agents.find((a) => a.id === req.toAgentId);
    if (!target) throw new BadRequestException('当前工作区没有这位成员。');
    if (target.id === asker.id)
      throw new BadRequestException('不能咨询或转交给自己。');
    if (target.id === room.leadAgentId || target.roleType !== 'worker')
      throw new BadRequestException(
        '同事协同只在专员之间进行。需要主管决定的事项请写入交付报告，或用 ask_user 询问用户。',
      );
    const resting = engineBlock(this.ports.engines?.()[target.provider]);
    if (resting)
      throw new BadRequestException(
        `${target.name}（${engineName(target.provider)}）暂时不能接手：${resting}。请换一位同事，或自行判断并在交付报告里写明。`,
      );
    const used =
      store.listChildTasks(room.id, from.id).filter((t) => t.peer).length +
      (this.awaiting.get(from.id) ?? 0);
    if (used >= PEER_LIMIT_PER_TASK)
      throw new BadRequestException(
        `每项任务最多咨询或转交 ${PEER_LIMIT_PER_TASK} 次，已用完。其余事项请自行判断，并在交付报告里写明。`,
      );
    return { from, asker, target, prompt };
  }

  async request(snapshot: RoomConfig, req: PeerRequest): Promise<PeerResponse> {
    if (this.closing) throw new BadRequestException('服务正在关闭。');
    if (req.kind !== 'consult' && req.kind !== 'handoff')
      throw new BadRequestException('kind 只能是 consult 或 handoff。');
    const room = this.ports.currentRoom(snapshot);
    const { from, asker, target, prompt } = this.check(room, req);
    const link: TaskPeerLink = {
      kind: req.kind,
      fromTaskId: from.id,
      fromAgentId: asker.id,
      fromAgentName: asker.name,
    };
    const context = clip(stripHandoffNoise(from.prompt), CONTEXT_MAX);

    if (req.kind === 'consult') {
      const started = await this.ports.dispatch(
        room,
        target,
        {
          prompt: [
            `[同事咨询] ${asker.name}（${asker.title}）在处理任务时向你提问。这是只读咨询：不要修改任何文件，不要派单。直接给出结论和依据（相关文件路径、需要注意的约定），控制在 400 字以内；不确定就明确说不确定。`,
            '[对方正在处理的任务]',
            context,
            '[问题]',
            prompt,
          ].join('\n'),
          routeMode: 'delegated',
          parentTaskId: from.id,
          isolateWorktree: false,
          async: true,
        },
        link,
      );
      return {
        status: 'started',
        task: started.task,
        queue: started.queue,
        message: `已向${target.name}提问。`,
      };
    }

    const dto: DispatchTaskRequest = {
      prompt: [
        `[同事转交] ${asker.name}（${asker.title}）在处理任务时把下面这部分工作交给你。你在自己的工作树里完成，改动会独立复查；结果由主管汇总给用户，不需要回复${asker.name}。`,
        prompt,
      ].join('\n'),
      routeMode: 'delegated',
      parentTaskId: from.id,
      isolateWorktree: true,
      async: true,
      expectedFiles: req.expectedFiles,
      verifyCommand: req.verifyCommand,
      handoffNotes: req.handoffNotes,
    };
    if (resolveApprovalPolicy(room) !== 'ask') {
      const started = await this.handOver(room, from, target, dto, link);
      return {
        status: 'started',
        task: started.task,
        queue: started.queue,
        message: `已转交给${target.name}。结果由主管汇总给用户，你不需要等待，继续完成自己的部分，并在交付报告里写明转交了什么。`,
      };
    }

    // The room asks before work changes hands. The asker keeps working; the handoff starts later.
    const root = this.rootOf(room, from);
    const release = root.direct
      ? this.ports.closing.hold(root.task.id)
      : undefined;
    this.awaiting.set(from.id, (this.awaiting.get(from.id) ?? 0) + 1);
    const settle = () => {
      const left = (this.awaiting.get(from.id) ?? 1) - 1;
      if (left > 0) this.awaiting.set(from.id, left);
      else this.awaiting.delete(from.id);
      release?.();
    };
    let approval: ApprovalRequest;
    try {
      approval = await this.ports.approvals.requestApproval(room, asker, {
        question: `${asker.name} 想把下面的工作转交给 ${target.name}，是否同意？\n${clip(prompt, 600)}`,
        wait: false,
      });
    } catch (error) {
      settle();
      throw error;
    }
    void this.ports.store
      .waitForApproval(
        approval.id,
        APPROVAL_DEFAULT_TIMEOUT_MS + 5_000,
        this.stopWaiting.signal,
      )
      .then(async (decided) => {
        if (this.closing) return;
        if (decided?.status !== 'approved') {
          this.note(room, asker, from.id, `用户未同意转交给${target.name}`);
          return;
        }
        const live = this.ports.currentRoom(room);
        const origin = this.ports.store.getTask(from.id);
        const member = live.agents.find((a) => a.id === target.id);
        if (!origin || origin.status === 'cancelled') {
          this.note(room, asker, from.id, '原任务已停止，转交未开始');
          return;
        }
        if (!member || member.roleType !== 'worker')
          throw new Error(`${target.name} 已不在工作区，转交未开始。`);
        await this.handOver(live, origin, member, dto, link);
      })
      .catch((error: unknown) => {
        if (this.closing) return;
        this.note(
          room,
          asker,
          from.id,
          `转交给${target.name}未能开始`,
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(settle);
    return {
      status: 'awaiting_user',
      approvalId: approval.id,
      message: `当前工作区要求先询问用户。已请用户确认是否转交给${target.name}，同意后系统自动转交。你不需要等待，继续完成自己的部分，并在交付报告的“遗留问题”里写明这项转交待用户确认。`,
    };
  }

  private note(
    room: RoomConfig,
    agent: AgentProfile,
    taskId: string,
    bubbleText: string,
    detail?: string,
  ) {
    this.ports.gateway.broadcast({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      roomId: room.id,
      agentId: agent.id,
      provider: agent.provider,
      taskId,
      status: detail ? 'error' : 'idle',
      bubbleText,
      ...(detail ? { detail } : {}),
    });
  }

  /** The request a handed-over task reports under: the lead's turn, or the direct task itself. */
  private rootOf(room: RoomConfig, from: TaskRecord) {
    const parent = from.parentTaskId
      ? this.ports.store.getTask(from.parentTaskId)
      : undefined;
    return parent?.roomId === room.id &&
      parent.agentId === room.leadAgentId &&
      parent.routeMode === 'router'
      ? { task: parent, direct: false }
      : { task: from, direct: true };
  }

  private async handOver(
    room: RoomConfig,
    from: TaskRecord,
    target: AgentProfile,
    dto: DispatchTaskRequest,
    link: TaskPeerLink,
  ) {
    const started = await this.ports.dispatch(room, target, dto, link);
    const root = this.rootOf(room, from);
    if (root.direct) this.ports.closing.watch(room, root.task.id);
    // A lead turn that already ended without this task still owes the user its result.
    else if (
      isTerminalTaskStatus(root.task.status) &&
      root.task.status !== 'cancelled'
    )
      this.ports.barriers.register(room, root.task.id);
    return started;
  }

  /** The asker stops waiting for one answer, for example after its own time budget ran out. */
  async cancelConsult(
    room: RoomConfig,
    taskId: string,
    fromTaskId: string,
  ): Promise<{ cancelled: boolean }> {
    const task = this.ports.store.getTask(taskId);
    if (
      !task ||
      task.roomId !== room.id ||
      task.peer?.kind !== 'consult' ||
      task.peer.fromTaskId !== fromTaskId
    )
      throw new BadRequestException('只能取消自己发起的咨询。');
    if (!ACTIVE_TASK_STATUSES.has(task.status)) return { cancelled: false };
    await this.ports.cancel(task, '提问方不再等待，咨询已取消。');
    return { cancelled: true };
  }

  /** Nobody reads an answer once the asking task has ended. */
  async releaseConsults(from: TaskRecord): Promise<void> {
    if (from.peer) return;
    const open = this.ports.store
      .listChildTasks(from.roomId, from.id)
      .filter(
        (t) => t.peer?.kind === 'consult' && ACTIVE_TASK_STATUSES.has(t.status),
      );
    await Promise.allSettled(
      open.map((t) => this.ports.cancel(t, '提问方的任务已结束，咨询已取消。')),
    );
  }
}
