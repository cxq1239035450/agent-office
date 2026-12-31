import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { goalBrief } from './goal-thread';
import {
  MODE_LABELS,
  isCollaborationOptions,
  planCollaboration,
  type AgentProfile,
  type CliProvider,
  type CliRuntimeAdapter,
  type CollaborationOptions,
  type CollaborationTrace,
  type DispatchTaskRequest,
  type DispatchTaskResponse,
  type EngineStates,
  type RoomConfig,
  type TaskRecord,
} from '@agent-office/shared';
import type { OfficeGateway } from '../gateway/office.gateway';
import type { StateStoreService } from '../store/state-store.service';
import type { ApprovalService } from './approval.service';
import type { QualityReview } from './quality-review';
import type { WatchdogService } from './watchdog.service';
import { ACTIVE_TASK_STATUSES, isDeliverySettled } from './task-status';
import {
  executeStrategy,
  type Receipt,
  type WorkItem,
} from './collaboration-strategies';
import { extractFinalMessage, stripHandoffNoise } from './team-brief';

type Ports = {
  store: StateStoreService;
  gateway: OfficeGateway;
  quality: QualityReview;
  approvals: ApprovalService;
  watchdog: WatchdogService;
  adapter: (provider: CliProvider) => CliRuntimeAdapter;
  currentRoom: (room: RoomConfig) => RoomConfig;
  fingerprint: (room: RoomConfig, path: string) => Promise<string>;
  dispatch: (
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
    trace: CollaborationTrace,
  ) => Promise<DispatchTaskResponse>;
  stop: (task: TaskRecord) => Promise<void>;
  /** Engine states for automatic routing; absent in harnesses that plan without them. */
  engines?: () => EngineStates;
};

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const now = () => new Date().toISOString();

export function interruptedTrace(
  trace: CollaborationTrace,
  stage = '已停止',
): CollaborationTrace {
  return {
    ...trace,
    stage,
    board: trace.board?.map((card) =>
      card.status === 'running' || card.status === 'claimed'
        ? { ...card, status: 'blocked' }
        : card,
    ),
  };
}

export function isManagedGoal(task: TaskRecord) {
  const plan = task.collaboration;
  return Boolean(
    plan &&
    !plan.step &&
    plan.mode !== 'supervisor' &&
    !(plan.mode === 'solo' && plan.memberIds[0] === task.agentId),
  );
}

/**
 * A collaboration occupies one lead queue slot. Each work item independently enters
 * the normal worker scheduler, checkout, approval and quality-review machinery.
 */
export class CollaborationCoordinator {
  private readonly active = new Map<string, AbortController>();
  private closing = false;
  constructor(private readonly ports: Ports) {}

  prepare(
    room: RoomConfig,
    agent: AgentProfile,
    dto: DispatchTaskRequest,
    internal: boolean,
  ): CollaborationTrace | undefined {
    if (dto.collaboration === undefined) return;
    if (
      internal ||
      dto.parentTaskId ||
      dto.hive ||
      dto.dependsOn?.length ||
      dto.sessionId ||
      (dto.routeMode && dto.routeMode !== 'router') ||
      agent.roleType !== 'lead' ||
      agent.id !== room.leadAgentId
    )
      throw new BadRequestException(
        '协作模式只适用于发给本工作区主管的新目标。',
      );
    let options = dto.collaboration;
    if (!isCollaborationOptions(options))
      throw new BadRequestException('协作设置无效，请检查模式、成员和数量。');
    if (options.resumeFrom) {
      const previous = this.ports.store.getTask(options.resumeFrom);
      const saved = previous?.collaboration?.pipeline;
      if (
        !previous ||
        previous.roomId !== room.id ||
        previous.agentId !== agent.id ||
        previous.parentTaskId ||
        previous.collaboration?.mode !== 'pipeline' ||
        !['failed', 'cancelled', 'stalled', 'interrupted'].includes(
          previous.status,
        ) ||
        previous.prompt !== dto.prompt.trim() ||
        !isCollaborationOptions(saved) ||
        saved.mode !== 'pipeline' ||
        !saved.memberIds?.length
      )
        throw new BadRequestException(
          '只能从当前工作区内同一目标未完成的流水线继续。',
        );
      this.assertCanResume(room.id, previous.id);
      options = { ...saved, resumeFrom: previous.id };
    }
    try {
      const plan = planCollaboration(
        room,
        dto.prompt.trim(),
        options,
        this.ports.store.listRoomTasks(room.id, 50),
        this.ports.engines?.(),
      );
      const pipeline: CollaborationOptions | undefined =
        plan.mode === 'pipeline'
          ? { ...options, mode: 'pipeline', memberIds: plan.memberIds }
          : undefined;
      return {
        ...plan,
        pipeline,
      };
    } catch (e) {
      throw new BadRequestException(errorText(e));
    }
  }

  assertCanResume(roomId: string, previousId?: string) {
    if (!previousId) return;
    if (
      this.ports.store
        .listActiveTasks()
        .some(
          (t) =>
            t.roomId === roomId &&
            t.collaboration?.pipeline?.resumeFrom === previousId,
        )
    )
      throw new BadRequestException('这条流水线已在继续执行。');
  }

  cancel(id: string) {
    this.active.get(id)?.abort(new Error('协作已停止。'));
  }

  shutdown() {
    this.closing = true;
    for (const ctl of this.active.values())
      ctl.abort(new Error('服务正在关闭。'));
  }

  /** Called again after asynchronous worktree preparation; a stopped run cannot start a late child. */
  assertParent(id?: string) {
    const signal = id ? this.active.get(id)?.signal : undefined;
    if (!signal || signal.aborted || this.closing)
      throw new BadRequestException('协作任务已结束，未继续派单。');
  }

  private receipt(original: TaskRecord): Receipt {
    const task = this.ports.quality.latest(original);
    const accepted =
      task.status === 'completed' &&
      (!task.review ||
        (task.review.status === 'passed' &&
          Boolean(this.ports.quality.reviewedFingerprint(task))));
    return {
      id: original.id,
      task,
      accepted,
      text: stripHandoffNoise(task.report || task.summary || task.error),
    };
  }

  private settled(id: string, signal: AbortSignal): Promise<Receipt> {
    const { store } = this.ports;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        unsubscribe();
        signal.removeEventListener('abort', aborted);
      };
      const aborted = () => {
        cleanup();
        reject(signal.reason);
      };
      const check = () => {
        try {
          const task = store.getTask(id);
          if (!task) throw new Error('协作任务不存在。');
          const latest = this.ports.quality.latest(task);
          if (!isDeliverySettled(latest)) return;
          cleanup();
          resolve(this.receipt(task));
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      const unsubscribe = store.onStateChange(check);
      if (signal.aborted) return aborted();
      signal.addEventListener('abort', aborted, { once: true });
      check();
    });
  }

  private async stopChildren(roomId: string, rootId: string) {
    const { store, quality, stop } = this.ports;
    const owned = store
      .listChildTasks(roomId, rootId)
      .filter((t) => t.collaboration?.step);
    const ids = new Set(owned.map((t) => t.id));
    for (const source of owned) {
      const latest = quality.latest(source);
      if (latest.roomId !== roomId) continue;
      ids.add(latest.id);
      quality.cancelVerification(roomId, latest.agentId, latest.id);
    }
    const targets = store
      .listActiveTasks()
      .filter(
        (t) =>
          t.roomId === roomId &&
          (ids.has(t.id) ||
            (t.reviewOf && ids.has(t.reviewOf)) ||
            (t.reworkOf && ids.has(t.reworkOf))),
      );
    await Promise.allSettled(targets.map((t) => stop(t)));
  }

  async run(
    room: RoomConfig,
    lead: AgentProfile,
    root: TaskRecord,
    settings: CollaborationOptions,
  ) {
    const { gateway, store, approvals, watchdog } = this.ports;
    const trace: CollaborationTrace = { ...root.collaboration! };
    const options = trace.pipeline ?? settings;
    const ctl = new AbortController();
    const signal = ctl.signal;
    this.active.set(root.id, ctl);
    const timeoutMs = (options.timeoutMinutes ?? 30) * 60000;
    const expires = Date.now() + timeoutMs;
    const timer = setTimeout(
      () => ctl.abort(new Error('协作已达到时间上限，剩余任务已停止。')),
      timeoutMs,
    );
    timer.unref?.();
    const assertActive = () => {
      signal.throwIfAborted();
      if (
        this.closing ||
        !ACTIVE_TASK_STATUSES.has(store.getTask(root.id)?.status ?? 'cancelled')
      )
        throw new Error('协作任务已结束。');
    };
    const broadcast = (
      status: 'delegating' | 'idle' | 'error',
      text: string,
    ) => {
      gateway.broadcast({
        id: randomUUID(),
        timestamp: now(),
        roomId: room.id,
        agentId: lead.id,
        provider: lead.provider,
        taskId: root.id,
        status,
        bubbleText: text.slice(0, 150),
      });
    };
    const update = (
      stage: string,
      progress: Partial<CollaborationTrace> = {},
    ) => {
      assertActive();
      Object.assign(trace, progress, { stage });
      store.updateTask(root.id, {
        summary: stage,
        collaboration: trace,
        heartbeatAt: now(),
      });
      broadcast('delegating', stage);
    };
    const profile = (agent: AgentProfile) => {
      const live = this.ports.currentRoom(room);
      const found = live.agents.find((a) => a.id === agent.id);
      if (
        live.leadAgentId !== lead.id ||
        !found ||
        found.roleType !== agent.roleType ||
        found.provider !== agent.provider ||
        found.model !== agent.model ||
        found.reasoningEffort !== agent.reasoningEffort
      )
        throw new Error('成员或模型配置已变化，请重新选择协作成员。');
      return { live, found };
    };
    // Promise.all rejects as soon as a single checkout fails. Drain its peers before completing
    // the parent so a sibling cannot acquire a worktree or enqueue after cancellation.
    const starting = new Set<Promise<DispatchTaskResponse>>();
    const assign = async (item: WorkItem) => {
      assertActive();
      const { live, found } = profile(item.agent);
      const step = trace.readOnly
        ? { ...item.step, readOnly: true }
        : item.step;
      const restricted = step.readOnly || step.kind === 'candidate';
      const mandate = [
        root.mandate,
        '[' + MODE_LABELS[trace.mode] + ']',
        item.scope,
        step.readOnly &&
          '本次只读，不得修改文件、派发任务或执行有副作用的操作。',
        restricted && '本次用户目标：\n' + root.prompt,
      ]
        .filter(Boolean)
        .join('\n\n');
      const pending = this.ports.dispatch(
        live,
        found,
        {
          prompt: item.title,
          routeMode: 'delegated',
          parentTaskId: root.id,
          async: true,
          isolateWorktree: true,
          autoWakeLead: false,
          mandate,
          dependsOn: item.dependsOn,
        },
        {
          requestedMode: trace.requestedMode,
          mode: trace.mode,
          reason: trace.reason,
          memberIds: trace.memberIds,
          readOnly: step.readOnly,
          step,
          round: step.round,
          rounds: trace.rounds,
        },
      );
      starting.add(pending);
      const { task } = await pending.finally(() => starting.delete(pending));
      if (signal.aborted && !this.closing) await this.ports.stop(task);
      assertActive();
      return this.settled(task.id, signal);
    };
    const analyse = async (instructions: string) => {
      assertActive();
      const { live, found } = profile(lead);
      const adapter = this.ports.adapter(found.provider);
      const onStop = () => {
        void adapter.stopTask(room.id, lead.id, root.id).catch(() => {});
      };
      signal.addEventListener('abort', onStop, { once: true });
      watchdog.register({
        taskId: root.id,
        roomId: room.id,
        agentId: lead.id,
        provider: lead.provider,
        onStall: onStop,
      });
      try {
        const result = await adapter.runTask(
          {
            room: live,
            agent: {
              ...found,
              instructions:
                '本次仅做只读汇总或评审。不可派单、写文件或执行命令。',
            },
            workingDir: room.folderPath,
            taskId: root.id,
            routeMode: 'router',
            readOnlyReview: true,
            prompt: [
              goalBrief(store, root),
              '[用户目标]\n' + root.prompt,
              '[协作汇总]\n' + instructions,
            ]
              .filter(Boolean)
              .join('\n\n'),
            mandate: root.mandate,
          },
          (event) => {
            if (!signal.aborted)
              gateway.broadcast({ ...event, taskId: root.id });
          },
          (chunk, stream) => {
            if (!signal.aborted) watchdog.observeOutput(root.id, chunk, stream);
          },
        );
        assertActive();
        const answer = stripHandoffNoise(
          extractFinalMessage(result.output || ''),
        );
        if (!result.success || !answer)
          throw new Error(
            result.error || '主管没有返回有效的汇总结论，请查看成员报告。',
          );
        return answer;
      } finally {
        signal.removeEventListener('abort', onStop);
        watchdog.unregister(root.id);
      }
    };
    const checkpoint = async (question: string) => {
      assertActive();
      const result = await approvals.requestApproval(room, lead, {
        taskId: root.id,
        question,
        wait: true,
        timeoutMs: expires - Date.now(),
      });
      assertActive();
      if (result.status !== 'approved')
        throw new Error(
          result.status === 'rejected'
            ? '用户未同意继续，本次协作已停止。'
            : '等待确认已过期，未继续执行。',
        );
      return result.responseText?.trim().slice(0, 1200) ?? '';
    };
    const priorStage = async (index: number): Promise<Receipt | undefined> => {
      if (!options.resumeFrom) return;
      const previous = store.getTask(options.resumeFrom);
      const record = previous?.collaboration?.board?.find(
        (t) => t.id === index && t.status === 'done',
      );
      if (!record?.taskId) return;
      const task = store.getTask(record.taskId);
      if (
        !task ||
        task.roomId !== root.roomId ||
        task.collaboration?.step?.kind !== 'stage' ||
        task.collaboration.step.index !== index ||
        task.agentId !== record.memberId
      )
        return;
      const receipt = this.receipt(task);
      if (
        !receipt.accepted ||
        receipt.task.mergedAt ||
        !receipt.task.changedFiles?.length
      )
        return receipt;
      const expected = this.ports.quality.reviewedFingerprint(receipt.task);
      const path = receipt.task.worktreePath;
      if (
        !expected ||
        !path ||
        (await this.ports.fingerprint(room, path).catch(() => null)) !==
          expected
      )
        throw new Error(`第 ${index} 步的工作树已变化，请重新复查后再继续。`);
      return receipt;
    };
    const done = async (output: string, error?: string) => {
      if (this.closing) return { finalTask: root, rawOutput: '' };
      const before = store.getTask(root.id);
      if (!before || !ACTIVE_TASK_STATUSES.has(before.status))
        return { finalTask: before ?? root, rawOutput: '' };
      const body = output || error || '暂无结论。';
      if (root.logPath)
        await store
          .appendTaskSpillLog(
            root.logPath,
            JSON.stringify({ type: 'completion', finalText: body }) + '\n',
            'stdout',
          )
          .catch(() => {});
      if (this.closing) return { finalTask: root, rawOutput: '' };
      const current = store.getTask(root.id);
      if (!current || !ACTIVE_TASK_STATUSES.has(current.status))
        return { finalTask: current ?? root, rawOutput: '' };
      const at = now();
      const finalTask =
        store.updateTask(root.id, {
          status: error ? 'failed' : 'completed',
          completedAt: at,
          heartbeatAt: at,
          summary: store.buildInlineSummary(body),
          report: body.slice(0, 12000),
          error,
          collaboration: error
            ? interruptedTrace(trace, '需处理')
            : { ...trace, stage: '已完成' },
        }) ?? current;
      broadcast(
        error ? 'error' : 'idle',
        error || MODE_LABELS[trace.mode] + '已完成',
      );
      return { finalTask, rawOutput: body };
    };
    let notifyAbort: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      notifyAbort = () => reject(signal.reason);
      signal.addEventListener('abort', notifyAbort, { once: true });
    });
    try {
      const members = trace.memberIds.map((id) => {
        const member = room.agents.find(
          (a) => a.id === id && a.roleType === 'worker' && a.id !== lead.id,
        );
        if (!member) throw new Error('协作成员不在当前工作区，请重新选择。');
        return member;
      });
      const result = await Promise.race([
        executeStrategy({
          room,
          root,
          members,
          options,
          trace,
          update,
          assign,
          analyse,
          checkpoint,
          priorStage,
        }),
        interrupted,
      ]);
      assertActive();
      clearTimeout(timer);
      return await done(result.output, result.error);
    } catch (e) {
      ctl.abort(e);
      if (this.closing) return { finalTask: root, rawOutput: '' };
      await Promise.allSettled(starting);
      if (this.closing) return { finalTask: root, rawOutput: '' };
      await this.stopChildren(room.id, root.id);
      if (this.closing) return { finalTask: root, rawOutput: '' };
      approvals.closePendingApprovals(room.id, '协作已结束，审批已关闭', [
        root.id,
      ]);
      return await done('', errorText(e));
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', notifyAbort);
      this.active.delete(root.id);
    }
  }
}
