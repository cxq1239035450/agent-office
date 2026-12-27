import type {
  StartWorkflowRequest,
  TaskRecord,
  WorkflowRun,
} from '@agent-office/shared';

export const WORKFLOW_ID = 'office-dispatch';
export const APPROVAL_STEP = 'approve-dispatch';
export interface WorkflowInput extends StartWorkflowRequest {
  roomId: string;
}

export type WorkflowOutcome = Pick<WorkflowRun, 'status' | 'summary' | 'error'>;

/** The root CLI result is durable. Acceptance is a live projection of the task records, not a second verdict. */
export function executionOutcome(task: TaskRecord): WorkflowOutcome {
  switch (task.status) {
    case 'interrupted':
      return {
        status: 'running',
        summary: '任务已中断，请在任务详情中确认是否继续。',
      };
    case 'queued':
    case 'running':
    case 'waiting_approval':
      return { status: 'running' };
    case 'completed':
      return { status: 'completed', summary: task.summary };
    default:
      return {
        status: 'failed',
        error: task.error || `任务状态为 ${task.status}`,
      };
  }
}

/** Never report acceptance while another contributor is still working, blocked, or awaiting changes. */
export function projectTasks(
  run: WorkflowRun,
  tasks: TaskRecord[],
): WorkflowRun {
  const failed = tasks.find(
    (task) => executionOutcome(task).status === 'failed',
  );
  if (failed)
    return {
      ...run,
      ...executionOutcome(failed),
      taskId: failed.id,
      summary: undefined,
    };
  const busy = tasks.find(
    (task) => executionOutcome(task).status === 'running',
  );
  if (busy)
    return { ...run, status: 'running', taskId: busy.id, summary: undefined };

  const blocked = tasks.find((task) =>
    ['blocked', 'stale', 'superseded'].includes(task.review?.status ?? ''),
  );
  const changes = tasks.find(
    (task) => task.review?.status === 'changes_requested',
  );
  const pending = tasks.find((task) =>
    ['pending', 'reviewing', 'reworking'].includes(task.review?.status ?? ''),
  );
  const current =
    blocked ??
    changes ??
    pending ??
    tasks.find((task) => task.review) ??
    tasks[0];
  let review = current.review;
  if (review?.status === 'superseded') {
    // A broken replacement link must not turn a superseded verdict into a pass.
    review = {
      ...review,
      status: 'blocked',
      issues: ['无法确认本工作室的最新返工任务，请核查任务记录。'],
    };
  }
  return {
    ...run,
    review,
    taskId: current.id,
    summary: current.summary,
    error: undefined,
    status: blocked
      ? 'blocked'
      : changes
        ? 'changes_requested'
        : pending
          ? 'reviewing'
          : 'completed',
    updatedAt:
      review && review.updatedAt > run.updatedAt
        ? review.updatedAt
        : run.updatedAt,
  };
}
