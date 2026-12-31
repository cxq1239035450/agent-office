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

function cleanExcerptValue(raw: string): string {
  let text = raw.trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(/^\*\*([^*\n]+?)\*\*(?=$|[\s。.!！,，;；:：()（）[\]【】—-])/, '$1')
      .replace(/^__([^_\n]+?)__(?=$|[\s。.!！,，;；:：()（）[\]【】—-])/, '$1')
      .replace(
        /^\*([^*\s\n](?:[^*\n]*?[^*\s\n])?)\*(?=$|[\s。.!！,，;；:：()（）[\]【】—-])/,
        '$1',
      )
      .trim();
    if (next === text) break;
    text = next;
  }
  const stripUnmatched = (marker: string) => {
    const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const count = (text.match(new RegExp(escaped, 'g')) ?? []).length;
    if (count % 2 !== 1) return;
    if (text.startsWith(marker)) {
      text = text.slice(marker.length).trim();
    } else if (text.endsWith(marker)) {
      text = text.slice(0, -marker.length).trim();
    } else {
      text = text
        .replace(
          new RegExp(
            `(?<=\\S)${escaped}(?=$|[\\s。.!！,，;；:：()（）\\[\\]【】—-])`,
          ),
          '',
        )
        .trim();
    }
  };
  stripUnmatched('**');
  stripUnmatched('__');
  stripUnmatched('*');
  return text;
}

export function extractDeliveryExcerpt(
  report?: string,
  summary?: string,
): string | undefined {
  const source = report?.trim();
  if (source) {
    const conclusion = source.match(
      /(?:^|\n)\s*(?:[-*•]\s*)?(?:\*\*|__|\*)?(?:结论|总结|交付结论|conclusion|summary)(?:\*\*|__|\*)?\s*[:：](?:(?:\*\*|__|\*)(?=\s|$))?\s*(.+)/i,
    );
    if (conclusion?.[1]?.trim()) {
      return brief(cleanExcerptValue(conclusion[1]), EXCERPT_MAX);
    }
    const cleaned = source
      .replace(/\[交付报告\]\s*/g, '')
      .replace(/\n\[变更文件 \([\s\S]*\]\s*$/, '')
      .trim();
    if (cleaned) return brief(cleanExcerptValue(cleaned), EXCERPT_MAX);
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
    ...(task.integratedFrom?.length
      ? { integratedFrom: task.integratedFrom }
      : {}),
    ...(task.mergedAt ? { mergedAt: task.mergedAt } : {}),
    ...(task.engineFailure ? { engineFailure: task.engineFailure } : {}),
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
      // The engine failed, not the work: the same instruction can go to another engine.
      const reassignHint =
        item.status === 'failed' &&
        item.engineFailure &&
        !item.engineFailure.reassignedTo &&
        !item.changedFiles?.length
          ? `Engine failure (${item.engineFailure.kind}), no files changed. Check list_room_agents and delegate the same instruction to a member on another available engine instead of retrying this one.`
          : undefined;
      return {
        ...item,
        ...(changedFilesSummary ? { changedFilesSummary } : {}),
        ...(deliveryExcerpt && !item.conclusion ? { deliveryExcerpt } : {}),
        ...(reassignHint ? { reassignHint } : {}),
      };
    }),
  };
}
