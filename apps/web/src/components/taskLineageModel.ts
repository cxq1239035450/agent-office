import type {
  ParsedDeliveryReport,
  TaskHandoffLineage,
  TaskLineageNode as SharedLineageNode,
  TaskRecord,
  TaskReview,
  TaskStatus,
  WorktreeDiffFile,
} from '@agent-office/shared';
import { isActiveTask } from './agentFeedbackModel';
import { sanitizeSummary, TASK_LABELS } from './roleOverview';
import { assignmentOutcome, isLeadCallback, reviewHandoff, taskGoal } from './taskPresentation';

export type LineageRelation =
  | 'parent'
  | 'review_source'
  | 'rework_source'
  | 'upstream'
  | 'current'
  | 'child'
  | 'dependent'
  | 'review'
  | 'rework'
  | 'callback';

export interface LineageDisplayNode {
  id: string;
  task?: TaskRecord;
  relation: LineageRelation;
  relationLabel: string;
  agentName: string;
  goal: string;
  status?: TaskStatus;
  statusLabel: string;
  worktreeBranch?: string;
  changedFilesCount?: number;
  integratedFromCount?: number;
  attention: boolean;
}

export interface TaskLineage {
  origins: LineageDisplayNode[];
  upstreams: LineageDisplayNode[];
  current: LineageDisplayNode;
  followUps: LineageDisplayNode[];
  hasLinks: boolean;
}

export interface UpstreamDepSummary {
  id: string;
  agentName: string;
  goal: string;
  settled: boolean;
  failed: boolean;
  task?: TaskRecord;
}

export interface ExtractedTaskHandoff {
  expectedFiles: string[];
  changedFiles: WorktreeDiffFile[];
  integratedFrom: string[];
  verifyCommand?: string;
  handoffNotes?: string;
  report?: string;
  summary?: string;
  reviewIssue?: string;
  reviewEvidence: string[];
}

const REVIEW_STATUS_LABELS: Partial<Record<TaskReview['status'], string>> = {
  pending: '待复查',
  reviewing: '复查中',
  passed: '复查通过',
  changes_requested: '需要返工',
  blocked: '复查受阻',
  stale: '改动已变更',
  reworking: '返工中',
  superseded: '已有新版',
};

function nonEmptyString(value: string | undefined): string | undefined {
  return value && value.trim() ? value.trim() : undefined;
}

export function extractTaskHandoff(task: TaskRecord): ExtractedTaskHandoff {
  const expectedFiles = (task.handoff?.expectedFiles ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean);
  const changedFiles = (task.changedFiles ?? []).filter(
    (entry) => Boolean(entry?.path?.trim()),
  );
  const integratedFrom = (task.integratedFrom ?? [])
    .map((id) => id.trim())
    .filter(Boolean);
  return {
    expectedFiles,
    changedFiles,
    integratedFrom,
    verifyCommand: nonEmptyString(task.handoff?.verifyCommand),
    handoffNotes: nonEmptyString(task.handoff?.handoffNotes),
    report: nonEmptyString(task.report),
    summary: sanitizeSummary(task.summary),
    reviewIssue: nonEmptyString(task.review?.issues[0]),
    reviewEvidence: (task.review?.evidence ?? []).filter(Boolean),
  };
}

export function hasStructuredDeliveryReport(
  report: ParsedDeliveryReport | undefined,
): boolean {
  if (!report) return false;
  return Boolean(
    nonEmptyString(report.conclusion) ||
      nonEmptyString(report.changes) ||
      nonEmptyString(report.verification) ||
      nonEmptyString(report.risks),
  );
}

function nodeFromShared(
  node: SharedLineageNode,
  relation: LineageRelation,
  relationLabel: string,
  localTask?: TaskRecord,
  byId?: ReadonlyMap<string, TaskRecord>,
): LineageDisplayNode {
  const attention =
    node.status === 'failed' ||
    node.status === 'stalled' ||
    node.status === 'waiting_approval' ||
    node.reviewStatus === 'changes_requested' ||
    node.reviewStatus === 'blocked';
  const reviewLabel = node.mergedAt
    ? '已合并'
    : node.reviewStatus && node.status === 'completed'
      ? REVIEW_STATUS_LABELS[node.reviewStatus]
      : undefined;
  return {
    id: node.id,
    task: localTask,
    relation,
    relationLabel,
    agentName: node.agentName,
    goal:
      localTask && byId
        ? taskGoal(localTask, byId)
        : node.promptPreview || node.summaryPreview || `任务 #${node.id.slice(0, 8)}`,
    status: node.status,
    statusLabel: reviewLabel || TASK_LABELS[node.status] || node.status,
    worktreeBranch: node.worktreeBranch ?? localTask?.worktreeBranch,
    changedFilesCount:
      node.changedFilesCount ?? localTask?.changedFiles?.length,
    integratedFromCount:
      node.integratedFromCount ?? localTask?.integratedFrom?.length,
    attention,
  };
}

function makeNode(
  id: string,
  relation: LineageRelation,
  relationLabel: string,
  byId: ReadonlyMap<string, TaskRecord>,
  serverNodes: ReadonlyMap<string, SharedLineageNode>,
): LineageDisplayNode {
  const found = byId.get(id);
  const serverNode = serverNodes.get(id);
  if (serverNode && !found) {
    return nodeFromShared(serverNode, relation, relationLabel, found, byId);
  }
  if (!found) {
    return {
      id,
      relation,
      relationLabel,
      agentName: `任务 #${id.slice(0, 8)}`,
      goal: '点击加载任务详情',
      statusLabel: '外部记录',
      attention: false,
    };
  }
  const handoff = !isActiveTask(found) ? reviewHandoff(found) : undefined;
  const attention =
    found.status === 'failed' ||
    found.status === 'stalled' ||
    found.status === 'waiting_approval' ||
    found.review?.status === 'changes_requested' ||
    found.review?.status === 'blocked';
  return {
    id: found.id,
    task: found,
    relation,
    relationLabel,
    agentName: found.agentName,
    goal: taskGoal(found, byId),
    status: found.status,
    statusLabel: handoff || TASK_LABELS[found.status] || found.status,
    worktreeBranch: found.worktreeBranch,
    changedFilesCount: found.changedFiles?.length,
    integratedFromCount: found.integratedFrom?.length,
    attention,
  };
}

export function resolveUpstreamDeps(
  task: TaskRecord,
  byId: ReadonlyMap<string, TaskRecord>,
): UpstreamDepSummary[] {
  if (!task.dependsOn?.length) return [];
  const seen = new Set<string>();
  const out: UpstreamDepSummary[] = [];
  for (const depId of task.dependsOn) {
    if (!depId || depId === task.id || seen.has(depId)) continue;
    seen.add(depId);
    const dep = byId.get(depId);
    if (!dep || dep.roomId !== task.roomId) {
      out.push({
        id: depId,
        agentName: `#${depId.slice(0, 6)}`,
        goal: '前置任务',
        settled: false,
        failed: false,
      });
      continue;
    }
    const result = assignmentOutcome(dep, byId);
    out.push({
      id: result.task.id,
      agentName: result.task.agentName,
      goal: taskGoal(dep, byId),
      settled: result.accepted,
      failed: result.settled && !result.accepted,
      task: result.task,
    });
  }
  return out;
}

function indexServerLineage(
  lineage?: TaskHandoffLineage,
): Map<string, SharedLineageNode> {
  const map = new Map<string, SharedLineageNode>();
  if (!lineage) return map;
  const add = (node?: SharedLineageNode) => {
    if (node) map.set(node.id, node);
  };
  add(lineage.parent);
  add(lineage.reviewOf);
  add(lineage.reworkOf);
  add(lineage.rework);
  for (const n of lineage.upstream) add(n);
  for (const n of lineage.children) add(n);
  for (const n of lineage.reviews) add(n);
  return map;
}

/**
 * Builds the complete clickable handoff lineage around a task by combining
 * server-resolved `TaskHandoffLineage` (covers older history outside snapshot)
 * with live room tasks (covers downstream dependents and lead callbacks).
 */
export function buildTaskLineage(
  task: TaskRecord,
  tasks: readonly TaskRecord[] | ReadonlyMap<string, TaskRecord>,
  serverLineage?: TaskHandoffLineage,
): TaskLineage {
  const byId = new Map<string, TaskRecord>();
  const iterable = 'values' in tasks ? tasks.values() : tasks;
  for (const item of iterable) {
    if (item.roomId === task.roomId) byId.set(item.id, item);
  }
  byId.set(task.id, task);
  const serverNodes = indexServerLineage(serverLineage);

  const origins: LineageDisplayNode[] = [];
  const seenOrigins = new Set<string>([task.id]);
  const addOrigin = (
    id: string | undefined,
    relation: LineageRelation,
    label: string,
  ) => {
    if (!id || seenOrigins.has(id)) return;
    seenOrigins.add(id);
    origins.push(makeNode(id, relation, label, byId, serverNodes));
  };

  if (serverLineage?.reviewOf) {
    addOrigin(serverLineage.reviewOf.id, 'review_source', '原任务');
  } else if (task.reviewOf) {
    addOrigin(task.reviewOf, 'review_source', '原任务');
  }

  if (serverLineage?.reworkOf) {
    addOrigin(serverLineage.reworkOf.id, 'rework_source', '返工原任务');
  } else if (task.reworkOf) {
    addOrigin(task.reworkOf, 'rework_source', '返工原任务');
  }

  const parentId = serverLineage?.parent?.id ?? task.parentTaskId;
  if (parentId) {
    addOrigin(
      parentId,
      'parent',
      isLeadCallback(task) ? '主管原任务' : '上级主管任务',
    );
  }

  const upstreams: LineageDisplayNode[] = [];
  const seenUpstreams = new Set<string>([task.id]);
  const addUpstream = (id: string | undefined) => {
    if (!id || seenUpstreams.has(id)) return;
    seenUpstreams.add(id);
    upstreams.push(makeNode(id, 'upstream', '前置依赖', byId, serverNodes));
  };
  for (const node of serverLineage?.upstream ?? []) addUpstream(node.id);
  for (const depId of task.dependsOn ?? []) addUpstream(depId);

  const currentRelationLabel = task.reviewOf
    ? '独立复查'
    : task.reworkOf
      ? '返工修复'
      : isLeadCallback(task)
        ? '团队回执汇总'
        : task.routeMode === 'delegated'
          ? '主管拆单'
          : task.routeMode === 'pass_through'
            ? '直通指令'
            : '主管统筹';
  const current = makeNode(
    task.id,
    'current',
    currentRelationLabel,
    byId,
    serverNodes,
  );

  const allRoomTasks = [...byId.values()].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  const followUps: LineageDisplayNode[] = [];
  const seenFollowUps = new Set<string>([task.id]);
  const addFollowUp = (
    id: string | undefined,
    relation: LineageRelation,
    label: string,
  ) => {
    if (!id || seenFollowUps.has(id)) return;
    seenFollowUps.add(id);
    followUps.push(makeNode(id, relation, label, byId, serverNodes));
  };

  for (const child of serverLineage?.children ?? []) {
    addFollowUp(child.id, 'child', '派发子任务');
  }
  for (const candidate of allRoomTasks) {
    if (
      candidate.parentTaskId === task.id &&
      candidate.routeMode === 'delegated' &&
      !candidate.reviewOf && !candidate.reworkOf
    ) {
      addFollowUp(candidate.id, 'child', '派发子任务');
    }
  }
  for (const candidate of allRoomTasks) {
    if (candidate.dependsOn?.includes(task.id)) {
      addFollowUp(candidate.id, 'dependent', '下游依赖');
    }
  }
  for (const rev of serverLineage?.reviews ?? []) {
    addFollowUp(rev.id, 'review', '独立复查');
  }
  if (task.review?.reviewTaskId) {
    addFollowUp(task.review.reviewTaskId, 'review', '独立复查');
  }
  for (const candidate of allRoomTasks) {
    if (candidate.reviewOf === task.id) {
      addFollowUp(candidate.id, 'review', '独立复查');
    }
  }
  if (serverLineage?.rework) {
    addFollowUp(serverLineage.rework.id, 'rework', '返工修复');
  }
  if (task.review?.reworkTaskId) {
    addFollowUp(task.review.reworkTaskId, 'rework', '返工修复');
  }
  for (const candidate of allRoomTasks) {
    if (candidate.reworkOf === task.id) {
      addFollowUp(candidate.id, 'rework', '返工修复');
    }
  }
  for (const candidate of allRoomTasks) {
    if (candidate.parentTaskId === task.id && isLeadCallback(candidate)) {
      addFollowUp(candidate.id, 'callback', '团队回执汇总');
    }
  }

  return {
    origins,
    upstreams,
    current,
    followUps,
    hasLinks: origins.length > 0 || upstreams.length > 0 || followUps.length > 0,
  };
}
