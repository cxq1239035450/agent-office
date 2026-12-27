import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  DispatchTaskResponse,
  RoomConfig,
  TaskRecord,
} from '@agent-office/shared';
import type { StateStoreService } from '../store/state-store.service';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { QualityReview, ReviewDispatch } from './quality-review';
import type { CollaborationCoordinator } from './collaboration-coordinator';
import { isBlockedUpstreamDelivery } from './team-brief';
import { isDeliverySettled, isTerminalTaskStatus } from './task-status';
import type { DispatchPlan } from './dispatch-plan';
import { saveDispatch } from './dispatch-restart';

const MAX_DEPENDENCIES = 20;

/** Dependency waits have no agent slot. An interrupted upstream stays unresolved until continued or cancelled. */
export class DispatchDependencies {
  private readonly dependencyWaits = new Set<() => void>();
  private closing = false;
  constructor(
    private readonly stateStore: StateStoreService,
    private readonly gateway: OfficeGateway,
    private readonly quality: QualityReview,
    private readonly collaborations: CollaborationCoordinator,
    private readonly resolveLatestRoom: (room: RoomConfig) => RoomConfig,
    private readonly enqueue: (
      plan: DispatchPlan,
    ) => Promise<DispatchTaskResponse>,
  ) {}

  close() {
    this.closing = true;
    for (const release of Array.from(this.dependencyWaits)) release();
  }

  private settled(dep: TaskRecord) {
    return isDeliverySettled(this.quality.latest(dep));
  }

  private validateDependencies(
    room: RoomConfig,
    ids: string[],
    routeMode: TaskRecord['routeMode'],
    internal?: ReviewDispatch,
    selfTaskId?: string,
  ): TaskRecord[] {
    if (routeMode !== 'delegated' || internal)
      throw new BadRequestException('只有主管派给专员的任务可以设置依赖。');
    const unique = Array.from(
      new Set(ids.map((id) => id.trim()).filter(Boolean)),
    );
    if (selfTaskId && unique.includes(selfTaskId)) {
      throw new BadRequestException('任务不能依赖自身。');
    }
    if (unique.length > MAX_DEPENDENCIES)
      throw new BadRequestException(
        `一个任务最多依赖 ${MAX_DEPENDENCIES} 个任务。`,
      );
    const found = new Map(
      this.stateStore.getTasksByIds(unique).map((t) => [t.id, t] as const),
    );
    return unique.map((id) => {
      const task = found.get(id);
      if (!task || task.roomId !== room.id)
        throw new BadRequestException(`依赖的任务 ${id} 不在当前工作室。`);
      if (
        task.agentId === room.leadAgentId &&
        !isTerminalTaskStatus(task.status)
      ) {
        throw new BadRequestException(
          '不能依赖尚未结束的主管任务，否则主管和专员会互相等待。',
        );
      }
      return task;
    });
  }

  private async record(
    plan: DispatchPlan,
    waitingText: string,
    dependencies: TaskRecord[],
  ) {
    const {
      room,
      agent,
      dto,
      taskId,
      parentTaskId,
      handoff,
      collaboration,
      now,
    } = plan;
    const placeholder: TaskRecord = {
      collaboration,
      id: taskId,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      provider: agent.provider,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      routeMode: dto.routeMode,
      parentTaskId,
      mandate: dto.mandate,
      handoff,
      prompt: dto.prompt,
      status: 'queued',
      summary: waitingText,
      dependsOn: dependencies.map((d) => d.id),
      heartbeatAt: now,
      createdAt: now,
    };
    placeholder.logPath = await this.stateStore.initTaskSpillLog(
      room.folderPath,
      placeholder,
      agent.model,
    );
    if (collaboration?.step) this.collaborations.assertParent(parentTaskId);
    this.stateStore.createTask(placeholder, saveDispatch(plan));
    const lead = room.agents.find((a) => a.id === room.leadAgentId);
    if (lead)
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: now,
        roomId: room.id,
        agentId: lead.id,
        provider: lead.provider,
        taskId: parentTaskId,
        status: 'delegating',
        targetAgentId: agent.id,
        bubbleText: `派发任务 → ${agent.name}（等待上游）`,
      });
    return placeholder;
  }

  async defer(plan: DispatchPlan): Promise<DispatchTaskResponse> {
    const { room, agent, dto, taskId, internal } = plan;
    const dependencies = this.validateDependencies(
      room,
      dto.dependsOn ?? [],
      dto.routeMode,
      internal,
      taskId,
    );
    const pending = dependencies.filter((dep) => !this.settled(dep));
    const waitingText = pending.length
      ? `等待上游任务完成：${pending.map((d) => d.agentName).join('、')}`
      : '正在核对上游任务结果';
    const placeholder =
      plan.existing ?? (await this.record(plan, waitingText, dependencies));

    const started = this.awaitDependencies(placeholder).then(
      async (blocker): Promise<DispatchTaskResponse | undefined> => {
        if (this.closing) return;
        const current = this.stateStore.getTask(taskId);
        if (!current || current.status !== 'queued') return undefined;
        if (blocker) {
          const failedAt = new Date().toISOString();
          this.stateStore.updateTask(taskId, {
            status: 'failed',
            error: blocker,
            summary: blocker,
            heartbeatAt: failedAt,
            completedAt: failedAt,
          });
          this.gateway.broadcast({
            id: randomUUID(),
            timestamp: failedAt,
            roomId: room.id,
            agentId: agent.id,
            provider: agent.provider,
            taskId,
            status: 'error',
            bubbleText: '上游任务未通过，本任务未启动',
            detail: blocker,
          });
          return undefined;
        }
        const live = this.resolveLatestRoom(room);
        const profile = live.agents.find((member) => member.id === agent.id);
        // Keep the recorded execution identity trustworthy for independent review.
        if (
          !profile ||
          profile.roleType !== 'worker' ||
          profile.provider !== current.provider ||
          profile.model !== current.model ||
          profile.reasoningEffort !== current.reasoningEffort
        ) {
          throw new BadRequestException(
            '等待依赖期间执行人或模型已变化，请核对后重新派单。',
          );
        }
        return this.enqueue({
          ...plan,
          room: live,
          agent: { ...profile },
          existing: current,
        });
      },
    );
    const failSafely = (error: unknown) => {
      if (this.closing) return;
      const latest = this.stateStore.getTask(taskId);
      if (!latest || isTerminalTaskStatus(latest.status)) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      const failedAt = new Date().toISOString();
      this.stateStore.updateTask(taskId, {
        status: 'failed',
        error: errMsg,
        summary: errMsg,
        heartbeatAt: failedAt,
        completedAt: failedAt,
      });
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: failedAt,
        roomId: room.id,
        agentId: agent.id,
        provider: agent.provider,
        taskId,
        status: 'error',
        bubbleText: `下游启动失败: ${errMsg.slice(0, 36)}`,
        detail: errMsg,
      });
    };
    if (!dto.async) {
      const result = await started.catch((error: unknown) => {
        failSafely(error);
        return undefined;
      });
      return result ?? { task: this.stateStore.getTask(taskId) ?? placeholder };
    }
    started.catch(failSafely);
    if (!pending.length) return { task: placeholder };
    return {
      task: placeholder,
      queue: {
        reason: 'dependencies',
        ahead: pending.length,
        message: `${waitingText}。上游全部完成并通过复查后自动开始，并附上它们的交付报告。`,
      },
    };
  }

  /**
   * Resolves once every dependency settles: undefined when all were accepted, otherwise the reason
   * the task must not start. Also resolves (with no effect) when the task stops waiting.
   */
  private awaitDependencies(task: TaskRecord): Promise<string | undefined> {
    const ids = task.dependsOn ?? [];
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: string | undefined) => {
        if (done) return;
        done = true;
        unsubscribe();
        this.dependencyWaits.delete(release);
        resolve(value);
      };
      const release = () => finish('服务正在关闭，任务未启动。');
      const check = () => {
        if (done) return;
        const self = this.stateStore.getTask(task.id);
        if (!self || self.status !== 'queued') return finish(undefined);
        const deps = this.stateStore.getTasksByIds(ids);
        if (deps.length !== ids.length)
          return finish('依赖的任务已不存在，本任务未启动。');
        const settledDeps = deps.filter((dep) => this.settled(dep));
        // Fail fast as soon as any settled dependency is rejected instead of waiting on unrelated peers.
        for (const rawDep of settledDeps) {
          const dep = this.quality.latest(rawDep);
          if (
            dep.status !== 'completed' ||
            (dep.review !== undefined && dep.review.status !== 'passed')
          ) {
            return finish(
              `上游任务「${dep.agentName}」未通过（${dep.status}${dep.review ? '，复查 ' + dep.review.status : ''}），本任务未启动。请主管确认后重新派单。`,
            );
          }
          const blockedDelivery = isBlockedUpstreamDelivery(dep);
          if (blockedDelivery.blocked) {
            return finish(
              `上游任务「${dep.agentName}」交付结论为受阻且无业务改动（${blockedDelivery.reason ?? '受阻'}），本任务未启动。请主管确认后重新派单。`,
            );
          }
        }
        if (settledDeps.length < deps.length) return;
        finish(undefined);
      };
      this.dependencyWaits.add(release);
      const unsubscribe = this.stateStore.onStateChange(check);
      check();
    });
  }
}
