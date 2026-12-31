import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { RoomConfig, TaskRecord } from '@agent-office/shared';
import type {
  StateStoreService,
  AgentSessionRecord,
} from '../store/state-store.service';
import type { OfficeGateway } from '../gateway/office.gateway';
import { hasReviewRole, type QualityReview } from './quality-review';
import { runProjectEnvironment } from './project-environment';
import type {
  WorktreeService,
  UpstreamWorktreeSource,
  PreparedWorkspace,
} from './worktree.service';
import type { DispatchPlan } from './dispatch-plan';

/** Owns checkout selection, version guards, and the opt-in project setup stage. */
export class DispatchWorkspace {
  private readonly preparing = new Map<string, AbortController>();
  constructor(
    private readonly stateStore: StateStoreService,
    private readonly gateway: OfficeGateway,
    private readonly worktreeService: WorktreeService,
    private readonly quality: QualityReview,
    private readonly resolveLatestRoom: (room: RoomConfig) => RoomConfig,
  ) {}

  abort(id?: string) {
    if (id) this.preparing.get(id)?.abort();
    else for (const controller of this.preparing.values()) controller.abort();
  }

  async prepare(
    plan: DispatchPlan,
    session?: AgentSessionRecord,
  ): Promise<PreparedWorkspace> {
    const { agent, room, taskId, dto, existing, internal } = plan;
    const { routeMode } = dto;
    const step = plan.collaboration?.step;
    if (plan.continuing && existing?.worktreePath) {
      if (this.quality.busy(existing.worktreePath))
        throw new BadRequestException('工作树正在复查或合并。');
      return this.worktreeService.reopenWorkerWorkspace(room, agent, existing);
    }
    if (plan.peer?.kind === 'consult') {
      // The colleague answers about the asker's work in progress, so read that checkout.
      const asked = this.stateStore.getTask(plan.peer.fromTaskId);
      const dir =
        asked?.roomId === room.id &&
        asked.worktreePath &&
        existsSync(asked.worktreePath)
          ? asked.worktreePath
          : room.folderPath;
      return { workingDir: dir, isolated: false };
    }
    const hasReviewer = room.agents.some(hasReviewRole);
    const shouldIsolate =
      !step?.readOnly &&
      agent.roleType === 'worker' &&
      (dto.isolateWorktree !== false ||
        hasReviewer ||
        room.projectEnvironment === true);
    if (internal) {
      const { source, kind, fingerprint } = internal;
      const workingDir = source.worktreePath!;
      if (
        (await this.worktreeService.reviewFingerprint(
          room.folderPath,
          workingDir,
        )) !== fingerprint
      ) {
        throw new BadRequestException(
          '复查版本已变化，已停止执行，请重新复查。',
        );
      }
      return {
        workingDir,
        isolated: true,
        worktreePath: kind === 'rework' ? workingDir : undefined,
        worktreeBranch: kind === 'rework' ? source.worktreeBranch : undefined,
        integratedFrom: kind === 'rework' ? source.integratedFrom : undefined,
      };
    }
    if (!shouldIsolate) return { workingDir: room.folderPath, isolated: false };
    const reuse =
      routeMode === 'pass_through' &&
      session?.worktreePath &&
      !this.quality.busy(session.worktreePath);
    const dependencyIds = existing?.dependsOn ?? dto.dependsOn ?? [];
    const upstreamSources =
      routeMode === 'delegated' && !reuse && dependencyIds.length
        ? this.upstream(room, dependencyIds)
        : [];
    const prepared = await this.worktreeService.prepareWorkerWorkspace(
      room,
      agent,
      taskId,
      reuse
        ? { path: session.worktreePath, branch: session.worktreeBranch }
        : undefined,
      upstreamSources.length > 0 ? upstreamSources : undefined,
    );
    if (
      step?.kind === 'candidate' &&
      (!prepared.isolated ||
        !prepared.worktreePath ||
        prepared.workingDir === room.folderPath)
    ) {
      throw new BadRequestException(
        '代码竞争需要独立 Git 工作树。请先完成 Git 初始化和首次提交，或选择只读方案。',
      );
    }
    if (!prepared.worktreePath && room.projectEnvironment) {
      throw new BadRequestException(
        '自动准备环境需要独立 Git 工作树，未在主目录执行项目脚本。',
      );
    }
    if (
      !prepared.worktreePath &&
      hasReviewer &&
      room.agents.some((a) => hasReviewRole(a) && a.model)
    ) {
      throw new BadRequestException(
        '独立复查需要可用的 Git 工作树。请确认项目已初始化 Git、至少有一次提交且当前用户可访问仓库。',
      );
    }
    if (prepared.nonIsolatedReason && dto.isolateWorktree === false) {
      return {
        ...prepared,
        nonIsolatedReason:
          '当前工作区尚未初始化 Git 提交，将按请求在共享主目录执行。',
      };
    }
    return prepared;
  }

  // Only independently accepted, still unmerged versions may enter the synthetic baseline.
  private upstream(room: RoomConfig, dependencyIds: string[]) {
    const upstreamSources: UpstreamWorktreeSource[] = [];
    const visited = new Set<string>();
    const collectUpstream = (ids: string[]) => {
      for (const rawDep of this.stateStore.getTasksByIds(ids)) {
        if (rawDep.roomId !== room.id) continue;
        const dep = this.quality.latest(rawDep);
        if (visited.has(dep.id)) continue;
        visited.add(dep.id);
        if (
          dep.status !== 'completed' ||
          dep.review?.status !== 'passed' ||
          dep.mergedAt ||
          !dep.worktreePath ||
          !existsSync(dep.worktreePath)
        ) {
          continue;
        }
        if (dep.integratedFrom?.length) {
          collectUpstream(dep.integratedFrom);
        }
        upstreamSources.push({
          taskId: dep.id,
          agentName: dep.agentName,
          worktreePath: dep.worktreePath,
        });
      }
    };
    collectUpstream(dependencyIds);
    return upstreamSources;
  }

  checkAssignment(
    { internal, room, agent, collaboration, peer }: DispatchPlan,
    workingDir: string,
  ) {
    if (
      !internal &&
      !collaboration?.readOnly &&
      peer?.kind !== 'consult' &&
      this.quality.busy(workingDir)
    ) {
      throw new BadRequestException('该目录正在复查或合并，暂时不能修改。');
    }
    if (internal) {
      // Review and queue waits can outlive the assignment or a member's model selection.
      const live = this.resolveLatestRoom(room).agents.find(
        (member) => member.id === agent.id,
      );
      const liveModelMismatch =
        internal.kind === 'rework' && live?.model === undefined
          ? !internal.source.model
          : live?.model !== agent.model;
      const reviewerRoleInvalid =
        internal.kind === 'review' &&
        !(
          (live && hasReviewRole(live)) ||
          (internal.fallbackReviewer === true &&
            live &&
            live.roleType === 'worker' &&
            live.id !== room.leadAgentId &&
            live.id !== internal.source.agentId)
        );
      if (
        !live ||
        live.roleType !== 'worker' ||
        live.provider !== agent.provider ||
        liveModelMismatch ||
        live.reasoningEffort !== agent.reasoningEffort ||
        reviewerRoleInvalid
      ) {
        throw new BadRequestException(
          '执行人或模型配置已变化，已停止自动处理，请核对成员配置。',
        );
      }
    }
  }

  async setup(
    { room, agent, taskId, internal }: DispatchPlan,
    activeTask: TaskRecord,
    workingDir: string,
  ) {
    let baseline = '';
    if (
      room.projectEnvironment === true &&
      activeTask.worktreePath &&
      internal?.kind !== 'review'
    ) {
      const controller = new AbortController();
      this.preparing.set(taskId, controller);
      const progress = (message: string) => {
        if (controller.signal.aborted) return;
        const timestamp = new Date().toISOString();
        this.stateStore.updateTask(taskId, {
          heartbeatAt: timestamp,
          summary: message,
        });
        this.gateway.broadcast({
          id: randomUUID(),
          timestamp,
          roomId: room.id,
          agentId: agent.id,
          taskId,
          provider: agent.provider,
          status: 'thinking',
          bubbleText: message,
        });
        if (activeTask.logPath)
          void this.stateStore
            .appendTaskSpillLog(
              activeTask.logPath,
              '[开发环境] ' + message + '\n',
              'stdout',
            )
            .catch(() => {});
      };
      try {
        baseline = await this.worktreeService.describeBaseline(
          room.folderPath,
          workingDir,
        );
        progress(baseline);
        const setup = await runProjectEnvironment(
          workingDir,
          'setup',
          controller.signal,
          progress,
        );
        const failed = setup.find((c) => c.status === 'failed');
        if (failed)
          throw new Error(
            '开发环境准备失败：' + failed.name + ' ' + failed.evidence,
          );
        if (controller.signal.aborted) throw new Error('环境准备已取消');
        progress('环境就绪 · ' + setup.map((c) => c.name).join('、'));
      } finally {
        this.preparing.delete(taskId);
      }
    }
    return baseline;
  }
}
