import type {
  TaskRecord,
  WaitForTasksResult,
  WorktreeDiffFile,
} from '@agent-office/shared';

const BRIEF_MAX = 160;
const EXCERPT_MAX = 240;

export function brief(text?: string, max = BRIEF_MAX): string | undefined {
  const line = text?.trim().replace(/\s+/g, ' ');
  if (!line) return undefined;
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

export function formatChangedFilesSummary(
  files?: readonly WorktreeDiffFile[],
  maxFiles = 8,
): string | undefined {
  if (!files?.length) return undefined;
  const shown = files
    .slice(0, maxFiles)
    .map((f) => `${f.status} ${f.path}`)
    .join(', ');
  return files.length > maxFiles
    ? `${files.length} files: ${shown} (+${files.length - maxFiles} more)`
    : `${files.length} files: ${shown}`;
}

export function extractDeliveryExcerpt(
  report?: string,
  summary?: string,
): string | undefined {
  const source = report?.trim();
  if (source) {
    const conclusion = source.match(
      /(?:^|\n)\s*(?:[-*•]\s*)?(?:\*\*)?(?:结论|总结|交付结论|conclusion|summary)(?:\*\*)?\s*[:：]\s*(.+)/i,
    );
    if (conclusion?.[1]?.trim()) {
      return brief(conclusion[1], EXCERPT_MAX);
    }
    const cleaned = source
      .replace(/\[交付报告\]\s*/g, '')
      .replace(/\n\[变更文件 \([\s\S]*\]\s*$/, '')
      .trim();
    if (cleaned) return brief(cleaned, EXCERPT_MAX);
  }
  return brief(summary, EXCERPT_MAX);
}

/** Keep list payloads small while surfacing key handoff receipts (branch, review, changed files, excerpt). */
export function formatTaskPreview(task: TaskRecord) {
  const {
    id,
    agentId,
    agentName,
    status,
    createdAt,
    parentTaskId,
    reviewOf,
    reworkOf,
    review,
  } = task;
  const prompt = reviewOf
    ? '独立复查'
    : reworkOf
      ? '按复查意见返工'
      : task.routeMode === 'router' && parentTaskId
        ? '汇总团队回执'
        : brief(task.prompt);
  const changedFilesSummary = formatChangedFilesSummary(task.changedFiles);
  const deliveryExcerpt = reviewOf
    ? undefined
    : task.report
      ? extractDeliveryExcerpt(task.report)
      : undefined;
  return {
    id,
    agentId,
    agentName,
    status,
    createdAt,
    parentTaskId,
    reviewOf,
    reworkOf,
    prompt,
    summary: reviewOf ? undefined : brief(task.summary),
    ...(deliveryExcerpt ? { deliveryExcerpt } : {}),
    ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
    ...(changedFilesSummary ? { changedFilesSummary } : {}),
    ...(task.dependsOn?.length ? { dependsOn: task.dependsOn } : {}),
    ...(task.mergedAt ? { mergedAt: task.mergedAt } : {}),
    review: review && {
      status: review.status,
      round: review.round,
      reviewerId: review.reviewerId,
      decisionBy: review.decisionBy,
      reviewTaskId: review.reviewTaskId,
      reworkTaskId: review.reworkTaskId,
    },
  };
}

/** Enriches a single-task `check_task_status` receipt with concise derived handoff fields without dropping raw data. */
export function enrichTaskStatusReceipt(task: TaskRecord) {
  const changedFilesSummary = formatChangedFilesSummary(task.changedFiles, 12);
  const deliveryExcerpt = task.reviewOf
    ? undefined
    : task.report
      ? extractDeliveryExcerpt(task.report)
      : undefined;
  return {
    ...task,
    ...(changedFilesSummary ? { changedFilesSummary } : {}),
    ...(deliveryExcerpt ? { deliveryExcerpt } : {}),
  };
}

/** Adds concise changed-file summaries and delivery excerpts to `wait_for_tasks` receipts without inflating tokens. */
export function enrichWaitResult(result: WaitForTasksResult) {
  if (!result || !Array.isArray(result.tasks)) return result;
  return {
    ...result,
    tasks: result.tasks.map((item) => {
      const changedFilesSummary = formatChangedFilesSummary(
        item.changedFiles,
        10,
      );
      const deliveryExcerpt =
        item.conclusion ??
        (item.report ? extractDeliveryExcerpt(item.report) : undefined);
      return {
        ...item,
        ...(changedFilesSummary ? { changedFilesSummary } : {}),
        ...(deliveryExcerpt && !item.conclusion ? { deliveryExcerpt } : {}),
      };
    }),
  };
}
