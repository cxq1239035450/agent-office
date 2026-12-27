import type { TaskRecord, TaskReview } from '@agent-office/shared';

import { isActiveTask } from './agentFeedbackModel';

/** Count original assignments only. Review and repair attempts stay attached to their source. */
export function groupDelegations(tasks: readonly TaskRecord[], roomId: string) {
  const groups = new Map<string, TaskRecord[]>();
  for (const task of tasks) {
    if (
      task.roomId !== roomId ||
      !task.parentTaskId ||
      task.routeMode !== 'delegated' ||
      task.reviewOf ||
      task.reworkOf
    )
      continue;
    const list = groups.get(task.parentTaskId) ?? [];
    list.push(task);
    groups.set(task.parentTaskId, list);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  return groups;
}

/** Mirror the router's barrier without treating a missing repair as a success. */
export function assignmentOutcome(
  original: TaskRecord,
  tasks: ReadonlyMap<string, TaskRecord>,
) {
  let task = original;
  const seen = new Set<string>();
  while (task.review?.status === 'superseded' && task.review.reworkTaskId) {
    seen.add(task.id);
    const next = tasks.get(task.review.reworkTaskId);
    if (
      !next ||
      seen.has(next.id) ||
      next.reworkOf !== task.id ||
      next.roomId !== original.roomId ||
      next.agentId !== original.agentId
    )
      break;
    task = next;
  }
  const review = task.review && reviewVerdict(task.review);
  const incomplete = review === 'superseded';
  const settled =
    task.status !== 'interrupted' &&
    !isActiveTask(task) &&
    !incomplete &&
    review !== 'pending' &&
    review !== 'reviewing' &&
    review !== 'reworking';
  const accepted =
    settled && task.status === 'completed' && (!review || review === 'passed');
  return { task, settled, accepted, incomplete };
}

type Task = Pick<
  TaskRecord,
  | 'id'
  | 'agentName'
  | 'prompt'
  | 'review'
  | 'reviewOf'
  | 'reworkOf'
  | 'mergedAt'
> &
  Partial<Pick<TaskRecord, 'roomId' | 'routeMode' | 'parentTaskId'>>;
type Tasks = readonly Task[] | ReadonlyMap<string, Task>;

function related(task: Task, id: string | undefined, tasks: Tasks) {
  if (!id) return;
  const match =
    'get' in tasks ? tasks.get(id) : tasks.find((entry) => entry.id === id);
  if (match && match.roomId === task.roomId) return match;
}

export function isLeadCallback(task: Task) {
  return (
    task.routeMode === 'router' &&
    Boolean(task.parentTaskId) &&
    /^\[团队任务全部回执汇总 \(\d+\/\d+\)\]/.test(task.prompt)
  );
}

/** Follow only system-generated links. Ordinary assignments have their own goals. */
export function taskGoal(task: Task, tasks: Tasks): string {
  const seen = new Set<string>();
  while (task.reviewOf || task.reworkOf || isLeadCallback(task)) {
    seen.add(task.id);
    const source = related(
      task,
      task.reviewOf ?? task.reworkOf ?? task.parentTaskId,
      tasks,
    );
    if (!source || seen.has(source.id)) {
      return task.reviewOf
        ? '独立核对改动与需求'
        : task.reworkOf
          ? '按复查意见修复'
          : '汇总团队执行结果';
    }
    task = source;
  }
  return task.prompt;
}

export function reviewVerdict(review: TaskReview): TaskReview['status'] {
  // Incomplete legacy records cannot be presented as verified versions.
  if (
    review.status === 'passed' &&
    (!review.fingerprint ||
      !review.reviewTaskId ||
      !review.evidence?.length ||
      review.issues?.length ||
      review.checks?.some((check) => check.status === 'failed'))
  ) {
    return 'blocked';
  }
  return review.status;
}

export function reviewHandoff(task: Task): string | undefined {
  if (task.mergedAt) return '已合并';
  if (!task.review) return;
  switch (reviewVerdict(task.review)) {
    case 'pending':
      return '待复查';
    case 'reviewing':
      return (task.review.reviewerName || '测试人员') + '复查中';
    case 'reworking':
      return '已退回' + task.agentName + '修复';
    case 'superseded':
      return '已有返工版本';
    case 'passed':
      return '复查通过';
    case 'changes_requested':
    case 'blocked':
    case 'stale':
      if (task.review.decisionBy)
        return task.review.decisionBy === 'lead' ? '待主管处理' : '待你处理';
      return '待处理';
  }
}

/** A later, possibly successful retry must never change a previous reviewer's report. */
export function getSourceReview(
  task: Task,
  tasks: Tasks,
): TaskReview | undefined {
  const review = related(task, task.reviewOf, tasks)?.review;
  return review?.reviewTaskId === task.id ? review : undefined;
}

export function reviewSummary(task: Task, tasks: Tasks): string | undefined {
  const review = getSourceReview(task, tasks);
  if (!review) return;
  switch (reviewVerdict(review)) {
    case 'passed':
      return ['复查通过', review.evidence[0]].filter(Boolean).join(' · ');
    case 'reworking':
    case 'superseded':
    case 'changes_requested':
      return ['需要返工', review.issues[0]].filter(Boolean).join(' · ');
    case 'blocked':
      return ['复查受阻', review.issues[0]].filter(Boolean).join(' · ');
    case 'stale':
      return '版本已变化，需重新复查';
  }
}
