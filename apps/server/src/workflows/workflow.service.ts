import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy,
} from '@nestjs/common';
import type {
  ResumeWorkflowRequest, StartWorkflowRequest, TaskRecord, WorkflowAvailability, WorkflowRun,
} from '@agent-office/shared';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';

import { RoomsService } from '../rooms/rooms.service';
import { RuntimeService } from '../runtime/runtime.service';
import { StateStoreService } from '../store/state-store.service';

import {
  WorkflowInput, WorkflowOutcome,
} from './office-workflow';
import { WorkflowIndex } from './workflow-index';

interface ExecutionResult {
  status: string;
  result?: WorkflowOutcome;
  error?: unknown;
}

function message(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error ?? '工作流执行失败');
}

function fromTask(task: TaskRecord): WorkflowOutcome {
  return task.status === 'completed'
    ? { status: 'completed', taskId: task.id, summary: task.summary }
    : { status: 'failed', taskId: task.id, error: task.error || `任务状态为 ${task.status}` };
}

function fromResult(result: ExecutionResult): WorkflowOutcome | { status: 'suspended' } {
  if (result.status === 'suspended') return { status: 'suspended' };
  if (result.status === 'success' && result.result) return result.result;
  return { status: 'failed', error: message(result.error ?? `工作流状态为 ${result.status}`) };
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
  async availability(roomId: string): Promise<WorkflowAvailability> { this.rooms.getRoom(roomId); return { available: true }; }
  private async runInput(id: string, input: WorkflowInput): Promise<ExecutionResult> {
    const { room } = this.target(input);
    if (!(await stat(room.folderPath)).isDirectory()) throw new Error('工作室目录不可用');
    return { status: 'success', result: await this.dispatch(id, input) };
  }
  async start(roomId: string, request: StartWorkflowRequest): Promise<WorkflowRun> {
    const prompt = typeof request?.prompt === 'string' ? request.prompt.trim() : '';
    if (!prompt || prompt.length > 64_000) throw new BadRequestException('目标需为 1 到 64000 个字符');
    if (request.requireApproval !== undefined && typeof request.requireApproval !== 'boolean') {
      throw new BadRequestException('requireApproval 必须为布尔值');
    }
    if (request.workerId !== undefined && (typeof request.workerId !== 'string' || !request.workerId.trim())) {
      throw new BadRequestException('workerId 必须为有效成员 ID');
    }
    if (request.parentTaskId !== undefined && (typeof request.parentTaskId !== 'string' || !request.parentTaskId.trim())) {
      throw new BadRequestException('parentTaskId 必须为有效任务 ID');
    }
    const input: WorkflowInput = {
      roomId, prompt, workerId: request.workerId?.trim(), requireApproval: request.requireApproval ?? false,
      parentTaskId: request.parentTaskId?.trim(),
    };
    const { agent } = this.target(input);
    const id = randomUUID();
    const record = this.index.create(id, roomId, prompt, agent.name, input.workerId);
    this.index.saveInput(id, input);
    if (input.requireApproval) { this.index.settle(roomId, id, { status: 'suspended' }); return this.record(roomId, id); }
    return this.execute(record, () => this.runInput(id, input), false);
  }

  async resume(roomId: string, id: string, request: ResumeWorkflowRequest): Promise<WorkflowRun> {
    if (typeof request?.approved !== 'boolean' ||
        (request.comment !== undefined && (typeof request.comment !== 'string' || request.comment.length > 4000))) {
      throw new BadRequestException('需要布尔类型的审批结果，备注最多 4000 个字符');
    }
    const record = await this.get(roomId, id);
    if (record.status !== 'suspended') throw new ConflictException('仅等待审批的工作流可以恢复');
    const input = this.index.getInput(id);
    if (!input) throw new ConflictException('旧工作流需重新发起');
    if (!this.index.claimResume(roomId, id)) throw new ConflictException('此审批已经处理');
    const decision = { approved: request.approved, comment: request.comment?.trim() };
    return this.execute(this.record(roomId, id), () =>
      decision.approved ? this.runInput(id, input) : Promise.resolve({ status: 'success', result: { status: 'rejected', summary: decision.comment || '审批已拒绝' } }), !decision.approved);
  }

  async list(roomId: string): Promise<WorkflowRun[]> {
    this.rooms.getRoom(roomId);
    return Promise.all(this.index.list(roomId).map(record => this.reconcile(record)));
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
      if (!input.workerId || parent?.roomId !== room.id || parent.agentId !== room.leadAgentId) {
        throw new BadRequestException('主管派发的工作流必须引用本工作室的主管任务，并指定执行专员');
      }
    }
    const agent = room.agents.find(candidate => candidate.id === (input.workerId ?? room.leadAgentId));
    if (!agent || (input.workerId && agent.roleType !== 'worker')) {
      throw new BadRequestException('工作室内找不到对应的执行成员');
    }
    return { room, agent };
  }

  private async dispatch(id: string, input: WorkflowInput): Promise<WorkflowOutcome> {
    const { room, agent } = this.target(input);
    // Committing this claim first prevents SDK replays and concurrent resumes from spawning a second task.
    if (!this.index.claimTask(room.id, id)) throw new ConflictException('任务已派发或工作流已结束');
    const routeMode = input.parentTaskId ? 'delegated' : (input.workerId ? 'pass_through' : 'router');
    const { task } = await this.runtime.dispatchTask(room, agent, {
      prompt: input.prompt, routeMode, parentTaskId: input.parentTaskId,
      async: false, autoWakeLead: false,
    }, id);
    return fromTask(task);
  }

  private async execute(
    record: WorkflowRun, work: () => Promise<ExecutionResult>, wait: boolean,
  ): Promise<WorkflowRun> {
    this.active.add(record.id);
    const settle = async () => {
      let result: WorkflowOutcome | { status: 'suspended' };
      try {
        result = fromResult(await work());
      } catch (error) {
        result = { status: 'failed', error: message(error) };
      }
      if (!this.closed) this.index.settle(record.roomId, record.id, result);
    };
    const done = settle().finally(() => this.active.delete(record.id));
    if (wait) {
      await done;
      return this.record(record.roomId, record.id);
    }
    void done.catch(error => this.logger.error(message(error)));
    return record;
  }

  private async reconcile(record: WorkflowRun): Promise<WorkflowRun> {
    if (record.status !== 'running' || this.active.has(record.id)) return record;
    // The previous process may have stopped between writing a task/checkpoint and updating the index.
    let outcome: WorkflowOutcome | { status: 'suspended' };
    if (record.taskId) {
      const task = this.state.getTask(record.taskId);
      outcome = task && task.roomId === record.roomId ? fromTask(task) :
        { status: 'failed', error: '服务在派发任务时中断' };
    } else {
      outcome = { status: 'failed', error: '服务中断，请重新发起工作流' };
    }
    if (!this.active.has(record.id)) this.index.settle(record.roomId, record.id, outcome);
    return this.record(record.roomId, record.id);
  }
}
