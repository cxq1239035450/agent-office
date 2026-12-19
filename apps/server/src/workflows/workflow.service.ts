import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import type {
  ResumeWorkflowRequest,
  StartWorkflowRequest,
  WorkflowAvailability,
  WorkflowRun,
} from '@agent-office/shared';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';

import { RoomsService } from '../rooms/rooms.service';
import { latestTask } from '../runtime/quality-review';
import { RuntimeService } from '../runtime/runtime.service';
import { StateStoreService } from '../store/state-store.service';

import {
  executionOutcome,
  projectTasks,
  WorkflowInput,
  WorkflowOutcome,
} from './office-workflow';
import { WorkflowIndex } from './workflow-index';

function message(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error)
    return String(error.message);
  return String(error ?? '工作流执行失败');
}

@Injectable()
export class WorkflowService implements OnModuleDestroy {
  private readonly index: WorkflowIndex;
  private readonly logger = new Logger(WorkflowService.name);
  private readonly active = new Set<string>();
  private closed = false;

  constructor(
    private readonly rooms: RoomsService,
    private readonly runtime: RuntimeService,
    private readonly state: StateStoreService,
  ) {
    this.index = new WorkflowIndex(state.dbPath);
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    this.index.close();
  }

  async availability(roomId: string): Promise<WorkflowAvailability> {
    this.rooms.getRoom(roomId);
    return { available: true };
  }

  async start(
    roomId: string,
    request: StartWorkflowRequest,
  ): Promise<WorkflowRun> {
    const prompt =
      typeof request?.prompt === 'string' ? request.prompt.trim() : '';
    if (!prompt || prompt.length > 64_000)
      throw new BadRequestException('目标需为 1 到 64000 个字符');
    if (
      request.requireApproval !== undefined &&
      typeof request.requireApproval !== 'boolean'
    ) {
      throw new BadRequestException('requireApproval 必须为布尔值');
    }
    if (
      request.workerId !== undefined &&
      (typeof request.workerId !== 'string' || !request.workerId.trim())
    ) {
      throw new BadRequestException('workerId 必须为有效成员 ID');
    }
    if (
      request.parentTaskId !== undefined &&
      (typeof request.parentTaskId !== 'string' || !request.parentTaskId.trim())
    ) {
      throw new BadRequestException('parentTaskId 必须为有效任务 ID');
    }
    const input: WorkflowInput = {
      roomId,
      prompt,
      workerId: request.workerId?.trim(),
      requireApproval: request.requireApproval ?? false,
      parentTaskId: request.parentTaskId?.trim(),
    };
    const { agent } = this.target(input);
    const record = this.index.create(randomUUID(), input, agent.name);
    if (!input.requireApproval) this.launch(record, input);
    return record;
  }

  async resume(
    roomId: string,
    id: string,
    request: ResumeWorkflowRequest,
  ): Promise<WorkflowRun> {
    if (
      typeof request?.approved !== 'boolean' ||
      (request.comment !== undefined &&
        (typeof request.comment !== 'string' || request.comment.length > 4000))
    ) {
      throw new BadRequestException(
        '需要布尔类型的审批结果，备注最多 4000 个字符',
      );
    }
    const record = await this.get(roomId, id);
    if (record.status !== 'suspended')
      throw new ConflictException('仅等待审批的工作流可以恢复');
    const input = this.index.getInput(id);
    if (
      !input ||
      input.roomId !== roomId ||
      input.prompt !== record.prompt ||
      input.workerId !== record.workerId
    ) {
      throw new ConflictException('无法核实原审批内容，请重新发起工作流');
    }
    if (
      !this.index.decide(roomId, id, request.approved, request.comment?.trim())
    ) {
      throw new ConflictException('此审批已经处理');
    }
    const decided = this.record(roomId, id);
    if (request.approved) this.launch(decided, input);
    return decided;
  }

  async list(roomId: string): Promise<WorkflowRun[]> {
    this.rooms.getRoom(roomId);
    return this.index.list(roomId).map((record) => this.reconcile(record));
  }

  async get(roomId: string, id: string): Promise<WorkflowRun> {
    this.rooms.getRoom(roomId);
    return this.reconcile(this.record(roomId, id));
  }

  private record(roomId: string, id: string): WorkflowRun {
    const record = this.index.get(roomId, id);
    if (!record) throw new NotFoundException('工作流不存在');
    return record;
  }

  private target(input: WorkflowInput) {
    const room = this.rooms.getRoom(input.roomId);
    if (input.parentTaskId) {
      const parent = this.state.getTask(input.parentTaskId);
      if (
        !input.workerId ||
        parent?.roomId !== room.id ||
        parent.agentId !== room.leadAgentId
      ) {
        throw new BadRequestException(
          '主管派发的工作流必须引用本工作室的主管任务，并指定执行专员',
        );
      }
    }
    const agent = room.agents.find(
      (candidate) => candidate.id === (input.workerId ?? room.leadAgentId),
    );
    if (!agent || (input.workerId && agent.roleType !== 'worker')) {
      throw new BadRequestException('工作室内找不到对应的执行成员');
    }
    return { room, agent };
  }

  private async dispatch(
    id: string,
    input: WorkflowInput,
  ): Promise<WorkflowOutcome> {
    const folderPath = this.rooms.getRoom(input.roomId).folderPath;
    if (!(await stat(folderPath)).isDirectory())
      throw new Error('工作室目录不可用');
    if (this.closed) throw new Error('工作流服务已停止');
    const { room, agent } = this.target(input);
    // Persist the exact runtime task ID before executing. Recovery must never repeat a write.
    if (!this.index.claimTask(room.id, id))
      throw new ConflictException('任务已派发或工作流已结束');
    const routeMode = input.parentTaskId
      ? 'delegated'
      : input.workerId
        ? 'pass_through'
        : 'router';
    const { task } = await this.runtime.dispatchTask(
      room,
      agent,
      {
        prompt: input.prompt,
        routeMode,
        parentTaskId: input.parentTaskId,
        async: false,
        autoWakeLead: false,
      },
      id,
    );
    if (task.id !== id || (task.roomId && task.roomId !== room.id))
      throw new Error('派发的任务与工作流不匹配');
    return executionOutcome(task);
  }

  private launch(record: WorkflowRun, input: WorkflowInput): void {
    this.active.add(record.id);
    void this.dispatch(record.id, input)
      .catch((error): WorkflowOutcome => ({
        status: 'failed',
        error: message(error),
      }))
      .then((result) => {
        if (!this.closed) this.index.settle(record.roomId, record.id, result);
      })
      .catch((error) => this.logger.error(message(error)))
      .finally(() => this.active.delete(record.id));
  }

  private reconcile(record: WorkflowRun): WorkflowRun {
    if (record.status !== 'running' && record.status !== 'completed')
      return record;
    const task = record.taskId
      ? this.state.getTask?.(record.taskId)
      : undefined;
    const root = task?.roomId === record.roomId ? task : undefined;
    if (record.status === 'running' && !this.active.has(record.id)) {
      // Recover a lost settlement from the existing task, never by re-dispatching it.
      const outcome: WorkflowOutcome = root
        ? executionOutcome(root)
        : { status: 'failed', error: '服务在派发任务时中断，请重新发起工作流' };
      if (outcome.status !== 'running') {
        this.index.settle(record.roomId, record.id, outcome);
        record = this.record(record.roomId, record.id);
      }
    }
    if (!root) return record;
    const children = this.state.listChildTasks?.(record.roomId, root.id) ?? [];
    // QA calls are evidence, not deliverables. Rework is followed through its source only:
    // an abandoned attempt or a previous failed review cannot override the latest verdict.
    const contributors = [
      root,
      ...children.filter(
        (child) =>
          child.roomId === record.roomId && !child.reviewOf && !child.reworkOf,
      ),
    ];
    return projectTasks(
      record,
      contributors.map((source) => latestTask(source, this.state)),
    );
  }
}
