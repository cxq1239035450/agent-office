import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  isCollaborationOptions,
  type AgentProfile,
  type DispatchTaskRequest,
  type DispatchTaskResponse,
  type RoomConfig,
  type TaskRecord,
} from '@agent-office/shared';
import type {
  SavedDispatch,
  StateStoreService,
} from '../store/state-store.service';
import { isManagedGoal, interruptedTrace } from './collaboration-coordinator';
import type { DispatchPlan } from './dispatch-plan';

function signature(
  room: RoomConfig,
  agent: AgentProfile,
  collaboration?: TaskRecord['collaboration'],
) {
  // Never copy MCP arguments, credentials or instructions into a task row. Verify their digest before running work after a restart.
  const { folderPath, leadAgentId, approvalPolicy, projectEnvironment } = room;
  const members = [
    agent,
    ...(collaboration?.memberIds ?? [])
      .filter((id) => id !== agent.id)
      .map((id) => room.agents.find((a) => a.id === id)),
  ];
  const assignment = members.map(
    (member) =>
      member && [
        member.id,
        member.provider,
        member.model,
        member.reasoningEffort,
        member.roleType,
        member.title,
        member.instructions,
        (member.skills ?? []).map((id) => [
          id,
          room.skills?.find((s) => s.id === id),
        ]),
        (member.mcpServers ?? []).map((name) => [
          name,
          room.mcpServers?.find((s) => s.name === name),
        ]),
      ],
  );
  return createHash('sha256')
    .update(
      JSON.stringify([
        folderPath,
        leadAgentId,
        approvalPolicy ?? 'auto',
        !!projectEnvironment,
        assignment,
      ]),
    )
    .digest('hex');
}

export function saveDispatch({
  room,
  agent,
  dto,
  collaboration,
}: DispatchPlan): SavedDispatch {
  return {
    signature: signature(room, agent, collaboration),
    isolateWorktree: dto.isolateWorktree,
    newGoal: dto.newGoal,
    autoWakeLead: dto.autoWakeLead,
    collaboration: dto.collaboration,
  };
}

type Requeue = (
  room: RoomConfig,
  agent: AgentProfile,
  dto: DispatchTaskRequest,
  existing?: TaskRecord,
  continuing?: boolean,
) => Promise<DispatchTaskResponse>;

/** Cold start only re-arms never-started rows. An explicit human action is required for any previous execution. */
export class DispatchRestart {
  private started = false;
  private readonly resuming = new Set<string>();
  constructor(
    private readonly store: StateStoreService,
    private readonly requeue: Requeue,
  ) {}

  async start(rooms: RoomConfig[]) {
    if (this.started) return;
    this.started = true;
    const byId = new Map(rooms.map((room) => [room.id, room]));
    // Each dispatch reserves the agent synchronously. Do not block other rooms or wait on an upstream here.
    const queued = this.store.listQueuedTasks();
    await Promise.all(
      queued.map(async (task) => {
        try {
          if (task.peer?.kind === 'consult') {
            // The asker's run ended with the previous process, so nobody is waiting for the answer.
            this.store.updateTask(task.id, {
              status: 'cancelled',
              summary: '服务重启，咨询未开始。',
              completedAt: new Date().toISOString(),
            });
            return;
          }
          const room = byId.get(task.roomId);
          if (!room) throw new Error('原工作区当前不可用，请重新打开后继续。');
          const { agent, dto } = this.restore(room, task);
          await this.requeue(room, agent, dto, task, false);
        } catch (error) {
          this.pause(task, error);
        }
      }),
    );
  }

  private pause(task: TaskRecord, error: unknown) {
    if (this.store.getTask(task.id)?.status !== 'queued') return;
    this.store.updateTask(task.id, {
      status: 'interrupted',
      summary: '任务未启动，请核对后继续。',
      error: error instanceof Error ? error.message : String(error),
      heartbeatAt: new Date().toISOString(),
    });
  }

  private restore(room: RoomConfig, task: TaskRecord) {
    const agent = room.agents.find((member) => member.id === task.agentId);
    const saved = this.store.dispatchSettings(task.id);
    if (
      task.roomId !== room.id ||
      !agent ||
      agent.provider !== task.provider ||
      agent.model !== task.model ||
      agent.reasoningEffort !== task.reasoningEffort ||
      (task.routeMode === 'delegated' && agent.roleType !== 'worker') ||
      (task.routeMode === 'router' && agent.id !== room.leadAgentId) ||
      (saved && saved.signature !== signature(room, agent, task.collaboration))
    ) {
      throw new BadRequestException(
        '工作区、成员、模型或授权已变化。请核对原配置后继续，或重新派单。',
      );
    }
    if (
      task.reviewOf ||
      task.reworkOf ||
      task.collaboration?.step ||
      task.mergedAt
    )
      throw new BadRequestException('请从原任务处理复查、返工或协作步骤。');
    if (task.peer?.kind === 'consult')
      throw new BadRequestException(
        '咨询随提问方的任务结束，请结束此项后由提问方重新发起。',
      );
    const collaboration = saved?.collaboration ?? task.collaboration?.pipeline;
    if (
      (isManagedGoal(task) && !collaboration) ||
      (collaboration && !isCollaborationOptions(collaboration))
    )
      throw new BadRequestException('缺少原协作设置，请核对后重新发起。');
    const dto: DispatchTaskRequest = {
      prompt: task.prompt,
      mandate: task.mandate,
      routeMode: task.routeMode,
      parentTaskId: task.parentTaskId,
      goalId: task.goalId,
      newGoal: saved?.newGoal,
      ...task.handoff,
      dependsOn: task.dependsOn,
      collaboration,
      async: true,
      isolateWorktree: saved?.isolateWorktree,
      autoWakeLead: saved?.autoWakeLead,
      sessionId: task.sessionId,
    };
    return { agent, dto };
  }

  assertPaused(task: TaskRecord) {
    if (this.resuming.has(task.id) || task.status !== 'interrupted')
      throw new ConflictException('任务已在继续执行或已被处理。');
  }

  async resume(room: RoomConfig, task: TaskRecord) {
    this.assertPaused(task);
    const { agent, dto } = this.restore(room, task);
    const managed = isManagedGoal(task);
    if (
      managed &&
      this.store
        .listChildTasks(room.id, task.id)
        .some((t) =>
          ['queued', 'running', 'waiting_approval'].includes(t.status),
        )
    )
      throw new ConflictException('仍有执行中的协作步骤，请稍后再试。');
    if (!this.store.claimInterrupted(task.id, room.id))
      throw new ConflictException('该任务已处理。');
    this.resuming.add(task.id);
    try {
      if (managed) {
        // A controller cannot simply repeat its last write. Use a new trace. Pipelines validate each previously accepted stage.
        const archived = this.store.updateTask(task.id, {
          status: 'interrupted',
          collaboration: interruptedTrace(task.collaboration!, '已中断'),
        })!;
        const pipeline = archived.collaboration?.pipeline;
        const result = await this.requeue(room, agent, {
          ...dto,
          // A replacement controller starts a new execution, not a second goal.
          goalId: task.goalId ?? (dto.newGoal ? task.id : undefined),
          newGoal: undefined,
          sessionId: undefined,
          collaboration: pipeline
            ? { ...pipeline, resumeFrom: task.id }
            : dto.collaboration,
        });
        this.store.updateTask(task.id, {
          status: 'cancelled',
          summary: '已转入新协作任务 ' + result.task.id,
          completedAt: new Date().toISOString(),
        });
        return result;
      }
      return await this.requeue(room, agent, dto, task, true);
    } catch (error) {
      this.pause(task, error);
      throw error;
    } finally {
      this.resuming.delete(task.id);
    }
  }
}
