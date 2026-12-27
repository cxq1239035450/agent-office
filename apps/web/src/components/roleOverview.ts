import type {
  OfficeEvent,
  RoomConfig,
  TaskRecord,
  TaskStatus,
} from '@agent-office/shared';
import { STATUS_LABELS } from '../game/buildingModel';
import { isActiveTask, pickLatestFeedback } from './agentFeedbackModel';
import {
  assignmentOutcome,
  getSourceReview,
  isLeadCallback,
  reviewHandoff,
  reviewSummary,
  taskGoal,
} from './taskPresentation';

export const TASK_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '待审批',
  completed: '执行完成',
  failed: '失败',
  stalled: '超时中止',
  interrupted: '已中断',
  cancelled: '已取消',
};

type Tasks = ReadonlyMap<string, TaskRecord>;

export function sanitizeSummary(raw: string | undefined): string | undefined {
  if (!raw) return raw;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Filter truncated tool-call JSON fragments stored by earlier Antigravity stream parses.
  if (
    /^[:,"{}[\]]*\s*"(?:Path|CommandLine|step_update|tool_info|conversation_id|event)"\s*:/.test(
      trimmed,
    ) ||
    (trimmed.startsWith('{') &&
      /"(?:step_update|tool_info|tool_name|conversation_id)"/.test(trimmed))
  ) {
    return '已完成分析并生成详细报告（点击查看任务详情）';
  }
  return raw;
}

export function taskResult(task: TaskRecord, tasks: Tasks) {
  if (task.error) return task.error;
  if (task.reviewOf) return reviewSummary(task, tasks);
  return task.review?.issues[0] || sanitizeSummary(task.summary);
}

function statusText(task: TaskRecord, tasks: Tasks) {
  if (task.status === 'running') {
    if (task.reviewOf) return '复查中';
    if (task.reworkOf) return '返工中';
    if (isLeadCallback(task)) return '汇总中';
  }
  if (task.status === 'completed') {
    if (task.reviewOf) {
      const source = tasks.get(task.reviewOf);
      const review = getSourceReview(task, tasks);
      if (
        source &&
        review &&
        (review.status === 'reworking' || review.decisionBy)
      ) {
        return reviewHandoff(source);
      }
      return '已提交复查结果';
    }
    return reviewHandoff(task) ?? (task.worktreePath ? '待复查' : '最近完成');
  }
  return TASK_LABELS[task.status];
}

/** Callers match event identity first. A late frame must not revive a queue or approval. */
export function liveStep(
  task: TaskRecord,
  event?: Pick<OfficeEvent, 'status' | 'bubbleText' | 'toolName'>,
) {
  if (task.status !== 'running' && task.status !== 'waiting_approval') return;
  if (!event || event.status === 'idle') return;
  if (
    (task.status === 'waiting_approval') !==
    (event.status === 'waiting_approval')
  )
    return;
  const text = event.bubbleText?.trim();
  if (text?.startsWith('已加入该成员执行队列')) return;
  if (task.reviewOf && text && /office-review|"verdict"/i.test(text))
    return '整理复查结论';
  return text || event.toolName || STATUS_LABELS[event.status];
}

/** A repair and its retest are part of the same delegated assignment. */
function isPendingAssignment(task: TaskRecord, tasks: Tasks) {
  if (task.routeMode !== 'delegated' || task.reviewOf || task.reworkOf)
    return false;
  return !assignmentOutcome(task, tasks).settled;
}

/** Select one current assignment per member, keeping the studio's seating order stable. */
export function roleOverview(
  room: RoomConfig,
  tasks: Tasks,
  events: readonly OfficeEvent[],
) {
  const byAgent = new Map<string, TaskRecord[]>();
  const pending = new Map<string, number>();
  for (const task of tasks.values()) {
    if (task.roomId !== room.id) continue;
    const own = byAgent.get(task.agentId) ?? [];
    own.push(task);
    byAgent.set(task.agentId, own);
    if (task.parentTaskId && isPendingAssignment(task, tasks)) {
      pending.set(task.parentTaskId, (pending.get(task.parentTaskId) ?? 0) + 1);
    }
  }
  const latestEvent = new Map<string, OfficeEvent>();
  for (const event of events) {
    if (event.roomId !== room.id || !event.taskId) continue;
    const task = tasks.get(event.taskId);
    if (
      !task ||
      event.agentId !== task.agentId ||
      event.timestamp < task.createdAt
    )
      continue;
    const previous = latestEvent.get(task.id);
    if (!previous || previous.timestamp < event.timestamp)
      latestEvent.set(task.id, event);
  }
  return room.agents.map((agent) => {
    const { latest: task, queued } = pickLatestFeedback(
      byAgent.get(agent.id) ?? [],
    );
    if (!task) return { agent, queued: 0, status: '近期无任务' };
    const children =
      agent.id === room.leadAgentId ? (pending.get(task.id) ?? 0) : 0;
    const coordinating =
      children > 0 &&
      (task.status === 'completed' || task.status === 'running');
    let detail: string | undefined;
    if (task.status === 'running' || task.status === 'waiting_approval') {
      detail = liveStep(task, latestEvent.get(task.id));
      if (!detail && task.reworkOf) {
        const source = tasks.get(task.reworkOf);
        if (
          source?.roomId === room.id &&
          source.review?.reworkTaskId === task.id
        )
          detail = source.review.issues[0];
      }
    } else if (!isActiveTask(task) && !coordinating) {
      detail = taskResult(task, tasks);
    }
    return {
      agent,
      task,
      queued: queued.length,
      status: coordinating ? `${children} 项协作中` : statusText(task, tasks),
      goal: taskGoal(task, tasks),
      detail,
    };
  });
}
