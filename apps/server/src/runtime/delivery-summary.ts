import { compareCollaborationSteps } from '@agent-office/shared';
import type {
  DeliveryAssignment,
  DeliverySummary,
  TaskRecord,
} from '@agent-office/shared';
import type { StateStoreService } from '../store/state-store.service';
import type { QualityReview } from './quality-review';
import { isDeliverySettled } from './task-status';
import { parseDeliveryReport, stripHandoffNoise } from './team-brief';

const MAX_ASSIGNMENTS = 64;
const MAX_FILES = 20;

function excerpt(raw?: string, limit = 600): string | undefined {
  const clean = stripHandoffNoise(raw);
  if (!clean) return;
  return clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean;
}

function reported(task: TaskRecord): DeliveryAssignment['reported'] {
  if (task.status !== 'completed' && !task.report) return {};
  const parsed = parseDeliveryReport(task.report ?? task.summary);
  return {
    conclusion: excerpt(
      parsed?.conclusion ??
        (parsed ? undefined : (task.summary ?? task.report)),
    ),
    changes: excerpt(parsed?.changes),
    verification: excerpt(parsed?.verification),
    risks: excerpt(parsed?.risks),
  };
}

function isCallback(task: TaskRecord) {
  return (
    task.routeMode === 'router' &&
    !!task.parentTaskId &&
    /^\[团队任务全部回执汇总 \(\d+\/\d+\)\]/.test(task.prompt)
  );
}

/** Follow only same-room machine-generated links. Direct member instructions keep their own goal. */
function deliverySource(
  task: TaskRecord,
  store: Pick<StateStoreService, 'getTask'>,
) {
  const seen = new Set<string>();
  while (!seen.has(task.id)) {
    seen.add(task.id);
    const id =
      task.reviewOf ??
      task.reworkOf ??
      (isCallback(task) ? task.parentTaskId : undefined);
    if (!id) break;
    const source = store.getTask(id);
    if (!source || seen.has(id) || source.roomId !== task.roomId) break;
    if (
      task.reviewOf
        ? source.review?.reviewTaskId !== task.id
        : source.agentId !== task.agentId
    )
      break;
    if (task.reworkOf && source.review?.reworkTaskId !== task.id) break;
    task = source;
  }
  return task;
}

function goalText(task: TaskRecord, limit: number) {
  if (task.reviewOf) return '独立复查';
  if (task.reworkOf) return '返工修复';
  if (isCallback(task)) return '汇总团队执行结果';
  return excerpt(task.prompt, limit) ?? '';
}

/**
 * Rebuild on demand from the same records as wait_for_tasks. Count work once, even across
 * replacements. Only explicit, bounded display fields leave this read model.
 */
export function buildDeliverySummary(
  task: TaskRecord,
  store: Pick<
    StateStoreService,
    'listChildTasks' | 'getTasksByIds' | 'getTask'
  >,
  quality: Pick<QualityReview, 'latest' | 'reviewedFingerprint'>,
): DeliverySummary {
  const root = deliverySource(task, store);
  const children = store
    .listChildTasks(root.roomId, root.id)
    .filter(
      (child) => child.roomId === root.roomId && child.parentTaskId === root.id,
    );
  const delegated = children.filter(
    (child) =>
      child.routeMode === 'delegated' && !child.reviewOf && !child.reworkOf,
  );
  delegated.sort(compareCollaborationSteps);
  const originals = delegated.length ? delegated : [root];
  const attempts = originals.map((source) => ({
    source,
    latest: quality.latest(source),
  }));
  const shown = attempts.slice(0, MAX_ASSIGNMENTS);
  const dependencyIds = shown.flatMap(
    ({ source }) => source.dependsOn?.slice(0, 20) ?? [],
  );
  const dependencies = new Map(
    store
      .getTasksByIds(dependencyIds)
      .filter((task) => task.roomId === root.roomId)
      .map((task) => [task.id, task.agentName]),
  );
  const assignments = shown.map(({ source, latest }): DeliveryAssignment => {
    const review = latest.review;
    const unverified =
      review?.status === 'passed' && !quality.reviewedFingerprint(latest);
    const files = latest.changedFiles ?? [];
    return {
      step: source.collaboration?.step,
      id: source.id,
      effectiveTaskId: latest.id,
      agentName: latest.agentName,
      goal: goalText(source, 360),
      status: latest.status,
      settled: isDeliverySettled(latest),
      error: excerpt(latest.error),
      dependencies: (source.dependsOn ?? [])
        .slice(0, 20)
        .map((id) => dependencies.get(id) ?? '未知成员'),
      reported: reported(latest),
      files: files.slice(0, MAX_FILES).map(({ status, path }) => ({
        status,
        path: excerpt(path, 320) ?? '',
      })),
      fileCount: files.length,
      mergedAt: latest.mergedAt,
      checks: (review?.checks ?? [])
        .slice(0, 12)
        .map(({ name, status, evidence, inconclusive }) => ({
          name: excerpt(name, 100) ?? '',
          status,
          evidence: excerpt(evidence, 320) ?? '',
          inconclusive,
        })),
      review: review
        ? {
            status: unverified ? 'blocked' : review.status,
            reviewerName: review.reviewerName,
            round: review.round,
            issues: [
              ...(unverified ? ['复查记录缺少可核对的独立证据。'] : []),
              ...(review.issues ?? []),
            ]
              .slice(0, 6)
              .map((issue) => excerpt(issue, 320) ?? ''),
            evidence: (review.evidence ?? [])
              .slice(0, 6)
              .map((entry) => excerpt(entry, 320) ?? ''),
          }
        : undefined,
    };
  });
  // A delayed lead callback belongs to the initiating turn, never to another room or member.
  const reply = [...children]
    .reverse()
    .find(
      (child) =>
        isCallback(child) &&
        child.agentId === root.agentId &&
        child.status === 'completed' &&
        child.summary?.trim(),
    );
  const trace: DeliverySummary['collaboration'] = root.collaboration && {
    requestedMode: root.collaboration.requestedMode,
    mode: root.collaboration.mode,
    readOnly: root.collaboration.readOnly,
    memberIds: root.collaboration.memberIds,
    reason: root.collaboration.reason,
    rounds: root.collaboration.rounds,
    round: root.collaboration.round,
    stage: root.collaboration.stage,
    board: root.collaboration.board,
    winnerTaskId: root.collaboration.winnerTaskId,
    decision: root.collaboration.decision,
    planned: root.collaboration.planned,
  };
  return {
    collaboration: trace,
    roomId: root.roomId,
    taskId: root.id,
    goal: goalText(root, 1000),
    agentName: root.agentName,
    routeMode: root.routeMode,
    status: root.status,
    summary: delegated.length
      ? excerpt(reply?.summary ?? root.summary, 1000)
      : undefined,
    delegated: delegated.length > 0,
    hive: root.collaboration
      ? root.collaboration.mode === 'hive'
      : (root.mandate?.includes('[蜂巢模式]') ?? false),
    total: attempts.length,
    settled: attempts.filter(({ latest }) => isDeliverySettled(latest)).length,
    assignments,
  };
}
