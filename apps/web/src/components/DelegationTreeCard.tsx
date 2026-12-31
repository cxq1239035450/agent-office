import { useState } from "react";
import { compareCollaborationSteps } from "@agent-office/shared";
import type {
  AgentProfile,
  AgentRuntimeState,
  TaskRecord,
  EngineStates,
  RoomConfig,
} from "@agent-office/shared";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileCode2,
  FileText,
  GitBranch,
  GitMerge,
  Link2,
  Loader2,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { resolveSpriteKey } from "../game/pixelSprites";
import { useAgentRuntime } from "../store/officeStore";
import { Character } from "./Character";
import { FormattedMarkdown } from "./FormattedMarkdown";
import { isActiveTask } from "./agentFeedbackModel";
import { hasWorktree } from "./memberWorkbenchModel";
import { liveStep } from "./roleOverview";
import { extractTaskHandoff, resolveUpstreamDeps } from "./taskLineageModel";
import { ModeIcon } from "./CollaborationMode";
import {
  modeLabel,
  stepLabel,
  receiptTotal,
} from "./collaborationPresentation";
import {
  assignmentOutcome,
  reviewHandoff,
  reviewVerdict,
  taskGoal,
} from "./taskPresentation";
import { mergeBlockReason } from "./TaskReviewPanel";
import { EngineTag, PeerRows, ReassignButtons } from "./TaskFlow";

interface Props {
  parentTask: TaskRecord;
  childrenTasks: TaskRecord[];
  defaultCollapsed?: boolean;
  agentsById: ReadonlyMap<string, AgentProfile>;
  byId: ReadonlyMap<string, TaskRecord>;
  preview?: boolean;
  engines?: EngineStates;
  room?: RoomConfig;
  onTasksChanged?: () => void;
  /** Optional runtime map override (live UI subscribes via `useAgentRuntime` per child). */
  agentStates?: Record<string, AgentRuntimeState>;
  onOpenTask: (taskId: string) => void;
  onSelectAgent?: (agentId: string) => void;
  onInspectDiff?: (taskId: string) => void;
  onMergeWorktree?: (taskId: string) => Promise<void> | void;
  onRollbackMerge?: (taskId: string) => Promise<void> | void;
}

function ChildStatusBadge({ task }: { task: TaskRecord }) {
  const handoff = !isActiveTask(task) ? reviewHandoff(task) : undefined;
  if (task.status === "interrupted")
    return (
      <span className="dtree-status is-warning">
        <AlertCircle size={13} aria-hidden="true" />
        已中断
      </span>
    );
  if (task.status === "waiting_approval") {
    return (
      <span className="dtree-status is-warning">
        <AlertCircle size={13} aria-hidden="true" />
        待确认
      </span>
    );
  }
  if (task.status === "running") {
    return (
      <span className="dtree-status is-running">
        <Loader2 size={13} className="dtree-spin" aria-hidden="true" />
        {task.reworkOf ? "返工中" : "执行中"}
      </span>
    );
  }
  if (task.status === "queued") {
    return (
      <span className="dtree-status is-muted">
        <Clock size={13} aria-hidden="true" />
        {task.dependsOn?.length ? "等待依赖" : "排队中"}
      </span>
    );
  }
  if (task.status === "failed" || task.status === "stalled") {
    return (
      <span className="dtree-status is-danger">
        <XCircle size={13} aria-hidden="true" />
        {task.status === "stalled" ? "已超时" : "失败"}
      </span>
    );
  }
  if (task.status === "cancelled") {
    return (
      <span className="dtree-status is-muted">
        <XCircle size={13} aria-hidden="true" />
        已取消
      </span>
    );
  }
  if (task.review && !task.mergedAt) {
    const verdict = reviewVerdict(task.review);
    if (
      verdict === "changes_requested" ||
      verdict === "blocked" ||
      verdict === "stale"
    ) {
      return (
        <span className="dtree-status is-warning">
          <AlertCircle size={13} aria-hidden="true" />
          {handoff || "待处理"}
        </span>
      );
    }
    if (verdict === "reviewing" || verdict === "reworking") {
      return (
        <span className="dtree-status is-running">
          <Loader2 size={13} className="dtree-spin" aria-hidden="true" />
          {handoff || "复查中"}
        </span>
      );
    }
    if (verdict === "pending" || verdict === "superseded") {
      return (
        <span className="dtree-status is-muted">
          <Clock size={13} aria-hidden="true" />
          {verdict === "superseded" ? "等待新版记录" : "待复查"}
        </span>
      );
    }
  }
  return (
    <span className="dtree-status is-success">
      <CheckCircle2 size={13} aria-hidden="true" />
      {handoff || "已完成"}
    </span>
  );
}

interface ChildRowProps {
  child: TaskRecord;
  agent?: AgentProfile;
  byId: ReadonlyMap<string, TaskRecord>;
  preview?: boolean;
  engines?: EngineStates;
  room?: RoomConfig;
  onTasksChanged?: () => void;
  runtimeOverride?: AgentRuntimeState;
  onOpenTask: (taskId: string) => void;
  onSelectAgent?: (agentId: string) => void;
  onInspectDiff?: (taskId: string) => void;
  onMergeWorktree?: (taskId: string) => Promise<void> | void;
  onRollbackMerge?: (taskId: string) => Promise<void> | void;
}

function DelegationChildRow({
  child,
  agent,
  byId,
  preview,
  engines,
  room,
  onTasksChanged,
  runtimeOverride,
  onOpenTask,
  onSelectAgent,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
}: ChildRowProps) {
  const [expanded, setExpanded] = useState(false);
  const [busyAction, setBusyAction] = useState<"merge" | "rollback" | null>(
    null,
  );

  const active = isActiveTask(child);
  const liveRuntime = useAgentRuntime(
    active && !runtimeOverride ? child.roomId : undefined,
    child.agentId,
  );
  const runtime = runtimeOverride ?? liveRuntime;
  const stepHint =
    active && runtime?.taskId === child.id
      ? liveStep(child, runtime)
      : undefined;

  const sprite = resolveSpriteKey(
    agent?.avatar?.sprite,
    agent?.roleType ?? "worker",
    child.provider,
  );
  const goal = taskGoal(child, byId);
  const liveHint = stepHint && stepHint !== goal ? stepHint : undefined;
  const deps = resolveUpstreamDeps(child, byId);
  const handoff = extractTaskHandoff(child);
  const previewBody = handoff.report || handoff.summary || "";
  const hasChangedFiles = handoff.changedFiles.length > 0;
  const hasExpectedFiles = handoff.expectedFiles.length > 0;
  const hasIntegrated = handoff.integratedFrom.length > 0;
  const hasPreview = Boolean(
    previewBody ||
    child.error ||
    handoff.reviewIssue ||
    hasChangedFiles ||
    hasExpectedFiles ||
    hasIntegrated ||
    handoff.verifyCommand ||
    handoff.handoffNotes,
  );
  const outcome = assignmentOutcome(child, byId);
  const note = outcome.accepted
    ? handoff.summary
        ?.replace(/^\s*(?:\[交付报告\]\s*)?(?:结论[：:]\s*)?/, "")
        .split(/\r?\n/, 1)[0]
        .trim()
    : undefined;
  const attention =
    child.status === "waiting_approval" ||
    (outcome.settled && !outcome.accepted);
  const attentionExcerpt = !expanded
    ? child.error || handoff.reviewIssue
    : undefined;

  const settledWorktree =
    !preview && hasWorktree(child) && !child.reviewOf && !active;
  const mergeReason = settledWorktree ? mergeBlockReason(child) : undefined;

  async function handleMerge() {
    if (!onMergeWorktree || busyAction || mergeReason) return;
    setBusyAction("merge");
    try {
      await onMergeWorktree(child.id);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRollback() {
    if (!onRollbackMerge || busyAction) return;
    setBusyAction("rollback");
    try {
      await onRollbackMerge(child.id);
    } finally {
      setBusyAction(null);
    }
  }

  const peerTasks = [...byId.values()].filter(
    (task) => task.peer?.fromTaskId === child.id,
  );
  const hasActions = Boolean(
    hasPreview ||
    onSelectAgent ||
    (settledWorktree && (onInspectDiff || onMergeWorktree || onRollbackMerge)),
  );

  return (
    <li
      className={`dtree-item${attention ? " is-attention" : ""}${child.status === "running" ? " is-active" : ""}`}
    >
      <div className="dtree-row">
        <button
          type="button"
          className="dtree-row-main"
          disabled={preview && !onSelectAgent}
          onClick={() =>
            preview ? onSelectAgent?.(child.agentId) : onOpenTask(child.id)
          }
          title={`${child.agentName} · ${goal}`}
        >
          <span className="dtree-avatar" data-sprite={sprite}>
            <Character id={sprite} size={40} />
          </span>
          <span className="dtree-meta">
            <span className="dtree-line">
              <strong>
                {child.agentName}
                <EngineTag task={child} />
                {child.collaboration?.step &&
                  !goal.startsWith(stepLabel(child.collaboration.step)) && (
                    <small className="collab-step-label">
                      {stepLabel(child.collaboration.step)}
                    </small>
                  )}
              </strong>
              <span className="dtree-goal">{goal}</span>
            </span>
            {(child.worktreeBranch ||
              liveHint ||
              note ||
              handoff.changedFiles.length > 0 ||
              hasIntegrated) && (
              <span className="dtree-subline">
                {preview &&
                  (handoff.changedFiles[0]?.path ||
                    handoff.expectedFiles[0]) && (
                    <span className="dtree-branch">
                      <FileCode2 size={13} aria-hidden="true" />
                      {(
                        handoff.changedFiles[0]?.path ??
                        handoff.expectedFiles[0]
                      )
                        .split("/")
                        .pop()}
                    </span>
                  )}
                {!preview && child.worktreeBranch && (
                  <span className="dtree-branch">
                    <GitBranch size={11} aria-hidden="true" />
                    {child.worktreeBranch}
                  </span>
                )}
                {liveHint && (
                  <span className="dtree-step" title={liveHint}>
                    {liveHint}
                  </span>
                )}
                {!preview && hasIntegrated && (
                  <span
                    className="dtree-files-pill"
                    title={`工作树已自动集成 ${handoff.integratedFrom.length} 项上游通过复查的改动`}
                  >
                    <GitMerge size={11} aria-hidden="true" />
                    已集成 {handoff.integratedFrom.length} 项上游改动
                  </span>
                )}
                {!preview && handoff.changedFiles.length > 0 && (
                  <span className="dtree-files-pill">
                    <FileCode2 size={11} aria-hidden="true" />
                    {handoff.changedFiles.length} 个文件改动
                  </span>
                )}
                {note && !liveHint && (
                  <span className="dtree-note" title={note}>
                    {(child.worktreeBranch ||
                      hasChangedFiles ||
                      hasIntegrated) &&
                      "· "}
                    {note}
                  </span>
                )}
              </span>
            )}
          </span>
          <span className="dtree-state">
            <ChildStatusBadge task={child} />
            {child.completedAt && (
              <time
                dateTime={child.completedAt}
                title={new Date(child.completedAt).toLocaleString("zh-CN")}
              >
                {new Date(child.completedAt).toLocaleTimeString("zh-CN", {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
            )}
          </span>
        </button>

        {hasActions && (
          <span className="dtree-row-actions">
            {hasPreview && (
              <button
                type="button"
                className="dtree-chip-btn"
                aria-expanded={expanded}
                aria-label={`${expanded ? "收起" : "展开"}${child.agentName}的报告`}
                title={expanded ? "收起交付预览" : "展开交付报告预览"}
                onClick={() => setExpanded((v) => !v)}
              >
                <FileText size={11} aria-hidden="true" />
                报告
                {expanded ? (
                  <ChevronUp size={11} aria-hidden="true" />
                ) : (
                  <ChevronDown size={11} aria-hidden="true" />
                )}
              </button>
            )}
            {settledWorktree && onInspectDiff && (
              <button
                type="button"
                className="dtree-chip-btn"
                title={`查看 ${child.agentName} 的改动 Diff`}
                onClick={() => onInspectDiff(child.id)}
              >
                查看变更
              </button>
            )}
            {settledWorktree &&
              (child.mergedAt
                ? onRollbackMerge && (
                    <button
                      type="button"
                      className="dtree-chip-btn is-merged"
                      disabled={busyAction !== null}
                      title="从合并备份快照撤销本次合并"
                      onClick={() => void handleRollback()}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      {busyAction === "rollback" ? "撤销中…" : "撤销合并"}
                    </button>
                  )
                : onMergeWorktree && (
                    <button
                      type="button"
                      className="dtree-chip-btn is-primary"
                      disabled={Boolean(mergeReason) || busyAction !== null}
                      title={
                        mergeReason ??
                        `将 ${child.agentName} 的隔离分支改动合并回主目录`
                      }
                      onClick={() => void handleMerge()}
                    >
                      <Check size={11} aria-hidden="true" />
                      {busyAction === "merge" ? "合并中…" : "合并到主目录"}
                    </button>
                  ))}
            {onSelectAgent && (
              <button
                type="button"
                className="dtree-chip-btn"
                aria-label={`直通对话：${child.agentName}`}
                title={`直通对话：${child.agentName}`}
                onClick={() => onSelectAgent(child.agentId)}
              >
                直通
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            )}
          </span>
        )}
      </div>

      {room && !preview && (
        <ReassignButtons
          room={room}
          task={child}
          engines={engines}
          tasks={[...byId.values()]}
          onChanged={onTasksChanged}
        />
      )}
      <PeerRows tasks={peerTasks} onOpenTask={preview ? undefined : onOpenTask} />

      {deps.length > 0 && (
        <div className="dtree-subline is-deps" aria-label="前置依赖">
          {deps.map((dep) => {
            const depText = `依赖 ${dep.agentName}${dep.failed ? " · 未通过" : dep.settled ? "" : " · 等待中"}`;
            const label = `${depText} · ${dep.goal}`;
            const tone = dep.failed
              ? "is-failed"
              : dep.settled
                ? "is-settled"
                : "is-waiting";
            return preview ? (
              <span
                key={dep.id}
                className={`dtree-dep-pill ${tone}`}
                title={label}
              >
                <Link2 size={10} aria-hidden="true" />
                {depText}
              </span>
            ) : (
              <button
                key={dep.id}
                type="button"
                className={`dtree-dep-pill ${tone}`}
                title={`${label}（点击查看前置任务）`}
                onClick={() => onOpenTask(dep.id)}
              >
                <Link2 size={10} aria-hidden="true" />
                {depText}
              </button>
            );
          })}
        </div>
      )}

      {attentionExcerpt && (
        <p className="dtree-excerpt" title={attentionExcerpt}>
          {attentionExcerpt}
        </p>
      )}

      {expanded && hasPreview && (
        <div
          className="dtree-preview"
          role="region"
          aria-label={`${child.agentName} 交付预览`}
        >
          <div className="dtree-preview-head">
            <span>
              {handoff.report
                ? "交付报告"
                : child.error
                  ? "异常详情"
                  : "执行摘要"}
            </span>
            {!preview && (
              <button
                type="button"
                className="dtree-preview-link"
                onClick={() => onOpenTask(child.id)}
              >
                查看完整详情
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>
            )}
          </div>
          {(hasChangedFiles || hasExpectedFiles) && (
            <div
              className="dtree-preview-files"
              aria-label={hasChangedFiles ? "变更文件" : "目标文件范围"}
            >
              {hasChangedFiles
                ? handoff.changedFiles.slice(0, 8).map((file) => (
                    <code key={file.path} className="dtree-preview-file">
                      {file.status === "??" ? "A" : file.status} {file.path}
                    </code>
                  ))
                : handoff.expectedFiles.slice(0, 8).map((filePath) => (
                    <code key={filePath} className="dtree-preview-file">
                      {filePath}
                    </code>
                  ))}
              {(hasChangedFiles
                ? handoff.changedFiles.length
                : handoff.expectedFiles.length) > 8 && (
                <span className="dtree-preview-file">
                  +
                  {(hasChangedFiles
                    ? handoff.changedFiles.length
                    : handoff.expectedFiles.length) - 8}
                </span>
              )}
            </div>
          )}
          {handoff.verifyCommand && (
            <div className="dtree-preview-files">
              <code className="dtree-preview-file">
                验证：{handoff.verifyCommand}
              </code>
            </div>
          )}
          {handoff.handoffNotes && (
            <p className="mb-1.5 text-xs text-muted-foreground">
              交接说明：{handoff.handoffNotes}
            </p>
          )}
          {child.error && (
            <p className="dtree-excerpt" role="alert">
              {child.error}
            </p>
          )}
          {handoff.reviewIssue && handoff.reviewIssue !== child.error && (
            <p className="dtree-excerpt">复查意见：{handoff.reviewIssue}</p>
          )}
          {previewBody && <FormattedMarkdown content={previewBody} />}
        </div>
      )}
    </li>
  );
}

/**
 * Codex-style inline Delegation Progress Tree card embedded directly inside a Lead Agent's turn.
 * Displays each delegated worker, Fork-Join barrier completion ratio, live step hints,
 * upstream dependencies, expandable delivery report previews, and 1-click worktree controls.
 */
export function DelegationTreeCard({
  parentTask,
  childrenTasks,
  defaultCollapsed = false,
  agentsById,
  byId,
  preview,
  engines,
  room,
  onTasksChanged,
  agentStates,
  onOpenTask,
  onSelectAgent,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
}: Props) {
  const [manualCollapse, setCollapsed] = useState<boolean>();
  // Keep the lead's final answer in view when a multi-round team produces many reports.
  const collapsed =
    manualCollapse ??
    (defaultCollapsed ||
      Boolean(
        parentTask.collaboration &&
        childrenTasks.length > 3 &&
        parentTask.status === "completed",
      ));
  const [attentionOnly, setAttentionOnly] = useState(false);
  const assignments = childrenTasks
    .filter(
      (child) =>
        !child.reviewOf &&
        !child.reworkOf &&
        !child.peer &&
        child.roomId === parentTask.roomId &&
        child.parentTaskId === parentTask.id,
    )
    .sort(compareCollaborationSteps)
    .map((original) => {
      const outcome = assignmentOutcome(original, byId);
      const latest = outcome.task;
      return {
        child:
          latest === original
            ? original
            : {
                ...latest,
                collaboration: original.collaboration,
                dependsOn: latest.dependsOn ?? original.dependsOn,
                handoff: latest.handoff ?? original.handoff,
              },
        settled: outcome.settled,
        attention:
          latest.status === "waiting_approval" ||
          (outcome.settled && !outcome.accepted),
      };
    });
  if (!assignments.length) return null;
  const trace = parentTask.collaboration;
  const totalCount = receiptTotal(trace, parentTask.status, assignments.length);
  const settledCount = assignments.filter((item) => item.settled).length;
  const attention = assignments.filter((item) => item.attention);
  const filtering = attentionOnly && attention.length > 0;
  const allDone = settledCount === totalCount;
  const label = trace
    ? modeLabel(trace)
    : parentTask.mandate?.includes("[蜂巢模式]")
      ? "蜂巢协作"
      : "派单进度";
  const pct = Math.round((settledCount / totalCount) * 100);

  return (
    <section
      className="dtree-card"
      aria-label={`${label}（${settledCount}/${totalCount}）`}
      data-parent-task={parentTask.id}
    >
      <header className="dtree-head">
        <button
          className="dtree-title"
          type="button"
          aria-expanded={!collapsed}
          title={collapsed ? "展开协作详情" : "收起协作详情"}
          onClick={() => setCollapsed(!collapsed)}
        >
          <ModeIcon mode={parentTask.collaboration?.mode ?? "hive"} size={24} />
          <strong>{label}</strong>
          <span className="dtree-meter">
            <span className="dtree-ratio" aria-live="polite">
              {allDone
                ? `已收齐 ${totalCount}/${totalCount} 份回执`
                : `${settledCount}/${totalCount} 已回执`}
            </span>
            <span className="dtree-bar" aria-hidden="true">
              <span
                className={
                  attention.length
                    ? "has-issues"
                    : allDone
                      ? "is-complete"
                      : undefined
                }
                style={{ width: `${pct}%` }}
              />
            </span>
          </span>
          {collapsed ? (
            <ChevronDown size={16} aria-hidden="true" />
          ) : (
            <ChevronUp size={16} aria-hidden="true" />
          )}
        </button>
        {attention.length > 0 && (
          <button
            type="button"
            className="dtree-attention"
            aria-pressed={filtering}
            onClick={() => {
              setCollapsed(false);
              setAttentionOnly(!filtering);
            }}
          >
            {filtering ? "显示全部" : `${attention.length} 项需处理`}
          </button>
        )}
      </header>
      {!collapsed && (
        <ul className="dtree-list">
          {(filtering ? attention : assignments).map(({ child }) => (
            <DelegationChildRow
              key={child.id}
              child={child}
              agent={agentsById.get(child.agentId)}
              byId={byId}
              preview={preview}
              engines={engines}
              room={room}
              onTasksChanged={onTasksChanged}
              runtimeOverride={
                agentStates?.[`${child.roomId}:${child.agentId}`]
              }
              onOpenTask={onOpenTask}
              onSelectAgent={onSelectAgent}
              onInspectDiff={onInspectDiff}
              onMergeWorktree={onMergeWorktree}
              onRollbackMerge={onRollbackMerge}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
