import { useState, type ReactNode } from "react";
import type { RoomConfig, TaskRecord } from "@agent-office/shared";
import { ListChecks, UserRound } from "lucide-react";
import { ENGINE_LABELS } from "../engines";
import { sampleTasks, type TaskRow } from "../game/preview";
import { resolveSpriteKey } from "../game/pixelSprites";
import { Character } from "./Character";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { useRoomEvents } from "../store/officeStore";
import { isActiveTask } from "./agentFeedbackModel";
import { roleOverview, taskResult, TASK_LABELS } from "./roleOverview";
import {
  assignmentOutcome,
  getSourceReview,
  reviewHandoff,
  reviewVerdict,
  taskGoal,
} from "./taskPresentation";
import { resolveUpstreamDeps } from "./taskLineageModel";
import { mergeBlockReason, ReviewBadge, reviewStatus } from "./TaskReviewPanel";
import "../styles/studioTaskPanel.css";

interface Props {
  room: RoomConfig;
  tasks: TaskRecord[];
  selectedAgentId?: string;
  loading: boolean;
  error: string;
  preview: boolean;
  onRetry: () => void;
  onTasks: () => void;
  onAgent: (id: string) => void;
  onInspectDiff?: (taskId: string) => void;
  onMergeWorktree?: (taskId: string) => void;
  onRollbackMerge?: (taskId: string) => void;
  onOpenTaskDetail?: (taskId: string) => void;
  children?: ReactNode;
}

const REVIEW_FILTERS = {
  pending: "待复查",
  processing: "复查或返工中",
  attention: "需处理",
  passed: "已通过",
};
const taskTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function reviewGroup(task: TaskRow): keyof typeof REVIEW_FILTERS | undefined {
  const status = reviewStatus(task);
  if (!status || status === "superseded") return;
  if (status === "pending" || status === "passed") return status;
  if (status === "reviewing" || status === "reworking") return "processing";
  return "attention";
}

function MemberProgress({
  rows,
  selectedAgentId,
  onOpen,
  onAgent,
}: {
  rows: ReturnType<typeof roleOverview>;
  selectedAgentId?: string;
  onOpen?: (id: string) => void;
  onAgent: (id: string) => void;
}) {
  const assigned = rows.filter(({ task }) => task);
  const idle = rows.filter(({ task }) => !task);
  const listed = assigned.length ? assigned : idle;
  const active = assigned.filter(
    ({ task, status }) =>
      task &&
      (isActiveTask(task) ||
        status?.includes("协作中") ||
        reviewGroup(task) === "processing"),
  ).length;
  return (
    <details className="role-progress" open>
      <summary>
        <Icon name="chevron-right" size={14} />
        <strong>成员进度</strong>
        <span className={active ? "has-active" : undefined}>
          {active
            ? `${active} / ${rows.length} 人进行中`
            : `${rows.length} 名成员`}
        </span>
      </summary>
      {listed.length > 0 && (
        <ul>
          {listed.map(({ agent, task, queued, status, goal, detail }) => {
            const group = task && reviewGroup(task);
            const attention =
              task &&
              (group === "attention" ||
                [
                  "waiting_approval",
                  "failed",
                  "stalled",
                  "interrupted",
                ].includes(task.status));
            const busy =
              task &&
              (isActiveTask(task) ||
                group === "processing" ||
                status?.includes("协作中"));
            const label =
              agent.title && agent.title !== agent.name
                ? `${agent.name} · ${agent.title}`
                : agent.name;
            const content = (
              <>
                <Character
                  size={38}
                  id={resolveSpriteKey(
                    agent.avatar?.sprite,
                    agent.roleType,
                    agent.provider,
                  )}
                />
                <span className="role-progress-text">
                  <span className="role-progress-head">
                    <strong title={label}>
                      {agent.name}
                      {task && label !== agent.name && (
                        <small> · {agent.title}</small>
                      )}
                    </strong>
                    <span
                      className="role-status"
                      title={status}
                      data-review={group}
                    >
                      {status}
                    </span>
                  </span>
                  {(goal || (!task && agent.title)) && (
                    <span
                      className="role-progress-goal"
                      title={goal || agent.title}
                    >
                      {goal || agent.title}
                    </span>
                  )}
                  {detail && (busy || attention || !goal) && (
                    <span className="role-progress-step" title={detail}>
                      {detail}
                    </span>
                  )}
                  {queued > 0 && <small>另有 {queued} 项排队</small>}
                </span>
              </>
            );
            const isSelected = agent.id === selectedAgentId;
            return (
              <li
                key={agent.id}
                data-status={task?.status}
                className={[
                  attention ? "is-attention" : busy ? "is-busy" : "",
                  isSelected ? "is-selected" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                {task && onOpen ? (
                  <button
                    type="button"
                    onClick={() => onOpen(task.id)}
                    title={`查看${agent.name}的任务详情`}
                  >
                    {content}
                    <Icon name="chevron-right" size={13} />
                  </button>
                ) : (
                  <button
                    type="button"
                    title={`切换到 ${agent.name}`}
                    aria-pressed={isSelected}
                    onClick={() => onAgent(agent.id)}
                  >
                    {content}
                    <Icon name="chevron-right" size={13} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {assigned.length > 0 && idle.length > 0 && (
        <div className="role-idle">
          <span>近期无任务</span>
          <div className="flex min-w-0 flex-wrap gap-x-1">
            {idle.map(({ agent }) => (
              <button
                type="button"
                key={agent.id}
                onClick={() => onAgent(agent.id)}
                title={`切换到 ${agent.name}`}
              >
                {agent.name}
              </button>
            ))}
          </div>
        </div>
      )}
    </details>
  );
}

export function StudioTaskPanel({
  room,
  tasks,
  selectedAgentId,
  loading,
  error,
  preview,
  onRetry,
  onTasks,
  onAgent,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
  onOpenTaskDetail,
  children,
}: Props) {
  const [filter, setFilter] = useState<
    "active" | "all" | keyof typeof REVIEW_FILTERS
  >("all");
  const events = useRoomEvents(preview ? null : room.id);

  const roomTasks: TaskRow[] = preview
    ? sampleTasks(room)
    : tasks.filter((task) => task.roomId === room.id);

  const counts = { pending: 0, processing: 0, attention: 0, passed: 0 };
  const tasksById = new Map(roomTasks.map((task) => [task.id, task]));
  const members = roleOverview(room, tasksById, preview ? [] : events);
  const focusedMember = selectedAgentId
    ? members.find((m) => m.agent.id === selectedAgentId)
    : undefined;
  const focusedTask = focusedMember?.task;
  const focusedSprite = focusedMember
    ? resolveSpriteKey(
        focusedMember.agent.avatar?.sprite,
        focusedMember.agent.roleType,
        focusedMember.agent.provider,
      )
    : undefined;
  const focusedMergeReason = focusedTask ? mergeBlockReason(focusedTask) : null;
  for (const task of roomTasks) {
    const group = reviewGroup(task);
    if (group) counts[group]++;
  }
  const byReview = filter !== "all" && filter !== "active";
  const coordinating = new Set(
    roomTasks
      .filter(
        (task) =>
          task.parentTaskId &&
          task.routeMode === "delegated" &&
          !task.reviewOf &&
          !task.reworkOf &&
          !assignmentOutcome(task, tasksById).settled,
      )
      .map((task) => task.parentTaskId),
  );
  const filtered = roomTasks.filter((task) => {
    if (preview && task.agentId === room.leadAgentId) return false;
    if (filter === "all") return true;
    if (filter === "active")
      return (
        isActiveTask(task) ||
        coordinating.has(task.id) ||
        reviewGroup(task) === "processing" ||
        reviewGroup(task) === "pending"
      );
    return reviewGroup(task) === filter;
  });

  return (
    <section className="studio-task-panel" aria-label="团队任务">
      {children}

      {!preview && error && (
        <div className="studio-task-error" role="alert">
          <span>加载失败：{error}</span>
          <button type="button" onClick={onRetry} disabled={loading}>
            重试
          </button>
        </div>
      )}

      {!preview &&
        focusedMember &&
        focusedSprite &&
        focusedTask?.worktreePath && (
          <div className="focus-member-card" aria-label="当前焦点成员">
            <div className="focus-member-head">
              <span className="focus-member-avatar" data-sprite={focusedSprite}>
                <Character size={36} id={focusedSprite} />
              </span>
              <div className="focus-member-meta">
                <div className="focus-member-title">
                  <strong>{focusedMember.agent.name}</strong>
                  {focusedMember.agent.title &&
                    focusedMember.agent.title !== focusedMember.agent.name && (
                      <span>{focusedMember.agent.title}</span>
                    )}
                </div>
                <span
                  className="focus-member-sub"
                  title={
                    focusedMember.goal ||
                    focusedMember.agent.model ||
                    ENGINE_LABELS[focusedMember.agent.provider]
                  }
                >
                  {focusedMember.goal ||
                    focusedMember.agent.model ||
                    ENGINE_LABELS[focusedMember.agent.provider]}
                </span>
              </div>
              <span
                className="focus-member-badge"
                data-status={
                  focusedMember.status?.includes("协作中")
                    ? "running"
                    : (focusedTask?.status ?? "idle")
                }
              >
                {focusedMember.status}
              </span>
            </div>
            {focusedTask?.worktreeBranch && (
              <div
                className="focus-member-branch"
                title={focusedTask.worktreeBranch}
              >
                <Icon name="branch" size={12} />
                <code>{focusedTask.worktreeBranch}</code>
              </div>
            )}
            {!preview && focusedTask && (
              <div className="focus-member-actions">
                {onOpenTaskDetail && (
                  <button
                    type="button"
                    className="tl-file-chip"
                    onClick={() => onOpenTaskDetail(focusedTask.id)}
                  >
                    <span>任务详情</span>
                  </button>
                )}
                {focusedTask.worktreePath &&
                  !focusedTask.reviewOf &&
                  !isActiveTask(focusedTask) && (
                    <>
                      {onInspectDiff && (
                        <button
                          type="button"
                          className="tl-file-chip"
                          onClick={() => onInspectDiff(focusedTask.id)}
                        >
                          <Icon name="branch" size={11} />
                          <span>查看变更</span>
                        </button>
                      )}
                      {focusedTask.mergedAt
                        ? onRollbackMerge && (
                            <button
                              type="button"
                              className="tl-file-chip"
                              onClick={() => onRollbackMerge(focusedTask.id)}
                            >
                              <span>撤销合并</span>
                            </button>
                          )
                        : onMergeWorktree && (
                            <button
                              type="button"
                              className="tl-file-chip is-action"
                              disabled={Boolean(focusedMergeReason)}
                              title={
                                focusedMergeReason ??
                                "将该专员改动合并回主工作区目录"
                              }
                              onClick={() => onMergeWorktree(focusedTask.id)}
                            >
                              <Icon name="check" size={11} />
                              <span>合并到主目录</span>
                            </button>
                          )}
                    </>
                  )}
              </div>
            )}
          </div>
        )}

      {members.length > 0 &&
        (preview || roomTasks.length > 0 || (!loading && !error)) && (
          <MemberProgress
            rows={
              preview
                ? members.filter(
                    (member) => member.agent.id !== room.leadAgentId,
                  )
                : members
            }
            selectedAgentId={selectedAgentId}
            onOpen={preview ? undefined : onOpenTaskDetail}
            onAgent={onAgent}
          />
        )}

      <div className="tl-header">
        <h2>任务时间线</h2>
        <div className="tl-header-tools">
          {roomTasks.length > 0 && (
            <div className="tl-filter" role="group" aria-label="任务筛选">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-pressed={filter === "active"}
                onClick={() => setFilter("active")}
              >
                进行中
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-pressed={filter === "all"}
                onClick={() => setFilter("all")}
              >
                全部
              </Button>
            </div>
          )}
          {!preview && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="tl-icon-btn"
              onClick={onRetry}
              disabled={loading}
              aria-label="刷新团队任务"
              title="刷新团队任务"
            >
              <Icon name="refresh" size={14} />
            </Button>
          )}
        </div>
      </div>

      {!preview && (byReview || Object.values(counts).some(Boolean)) && (
        <div
          className="review-filters"
          role="group"
          aria-label="当前工作室已加载任务的独立复查统计"
        >
          {(
            Object.keys(REVIEW_FILTERS) as Array<keyof typeof REVIEW_FILTERS>
          ).map((group) => (
            <button
              type="button"
              key={group}
              data-group={group}
              aria-pressed={filter === group}
              onClick={() => setFilter(filter === group ? "all" : group)}
            >
              {REVIEW_FILTERS[group]} <b>{counts[group]}</b>
            </button>
          ))}
        </div>
      )}

      <div
        className="tl-list"
        role="list"
        aria-label="当前工作区任务时间线"
        aria-busy={loading && !preview}
      >
        {!preview && loading && !roomTasks.length ? (
          <p className="tl-empty" role="status">
            正在加载任务记录…
          </p>
        ) : !preview && !roomTasks.length ? (
          !error && (
            <div className="tl-empty tl-empty-team" role="status">
              <ListChecks size={24} aria-hidden="true" />
              <span>发送第一条指令后，任务会显示在这里</span>
            </div>
          )
        ) : filtered.length ? (
          (filter === "all" ? filtered.slice(0, 6) : filtered).map((task) => {
            const group = reviewGroup(task);
            const originalReview = getSourceReview(task, tasksById);
            const verdict = originalReview && reviewVerdict(originalReview);
            const inProgress =
              coordinating.has(task.id) && task.status === "completed";
            const isDone =
              !inProgress &&
              task.status === "completed" &&
              (!group || group === "passed") &&
              task.review?.status !== "superseded" &&
              (!task.reviewOf || verdict === "passed");
            const isActive =
              inProgress ||
              task.status === "running" ||
              task.status === "waiting_approval" ||
              group === "processing";
            const isFail =
              task.status === "failed" ||
              task.status === "stalled" ||
              task.status === "interrupted" ||
              group === "attention" ||
              (verdict &&
                !["passed", "reviewing", "pending"].includes(verdict));
            const mergeReason = mergeBlockReason(task);
            const sourceId = task.reviewOf ?? task.reworkOf;
            const prompt = taskGoal(task, tasksById);
            const eventAt = task.completedAt ?? task.createdAt;
            const eventTime = new Date(eventAt);
            const handoff =
              group === "attention" ? reviewHandoff(task) : undefined;
            const summary = [handoff, taskResult(task, tasksById)]
              .filter(Boolean)
              .join(" · ");
            const upstreamDeps = !preview
              ? resolveUpstreamDeps(task, tasksById)
              : [];

            return (
              <article
                key={task.id}
                role="listitem"
                className={`tl-item status-${task.status}`}
              >
                <div className="tl-rail" aria-hidden="true">
                  <span
                    className={`tl-node ${isDone ? "is-done" : isActive ? "is-active" : isFail ? "is-fail" : "is-pending"}`}
                  >
                    {isDone && <Icon name="check" size={11} />}
                  </span>
                  <span className="tl-line" />
                </div>

                <div className="tl-body">
                  <div className="tl-heading">
                    <h3 title={prompt}>
                      {!preview && onOpenTaskDetail ? (
                        <button
                          type="button"
                          className="tl-title"
                          onClick={() => onOpenTaskDetail(task.id)}
                        >
                          {prompt}
                        </button>
                      ) : (
                        <span className="tl-title">{prompt}</span>
                      )}
                    </h3>
                    {Number.isFinite(eventTime.getTime()) && (
                      <time
                        dateTime={eventAt}
                        title={`${task.completedAt ? "结束" : "创建"}时间 · ${eventTime.toLocaleString("zh-CN")}`}
                      >
                        {preview
                          ? eventTime.toLocaleTimeString("zh-CN", {
                              hour: "2-digit",
                              minute: "2-digit",
                            })
                          : taskTime.format(eventTime)}
                      </time>
                    )}
                  </div>

                  <div className="tl-chips">
                    <button
                      type="button"
                      className="tl-file-chip"
                      onClick={() => onAgent(task.agentId)}
                      title={`点击切换到 ${task.agentName}`}
                    >
                      {task.artifactHint ? (
                        <Icon name="file" size={12} />
                      ) : (
                        <UserRound size={12} aria-hidden="true" />
                      )}
                      <span>
                        {task.artifactHint
                          ? `${task.artifactHint} · ${task.agentName}`
                          : task.agentName}
                      </span>
                      {!task.artifactHint && (
                        <span className="tl-state">
                          · {inProgress ? "协作中" : TASK_LABELS[task.status]}
                        </span>
                      )}
                    </button>
                    {sourceId && onOpenTaskDetail && !preview ? (
                      <button
                        type="button"
                        className="tl-file-chip"
                        onClick={() => onOpenTaskDetail(sourceId)}
                      >
                        {task.reviewOf ? "复查" : "返工"} · 查看原任务
                      </button>
                    ) : sourceId ? (
                      <span className="tl-meta-tag">
                        {task.reviewOf ? "复查任务" : "返工任务"}
                      </span>
                    ) : (
                      !preview &&
                      task.routeMode === "delegated" && (
                        <span className="tl-meta-tag">主管拆单</span>
                      )
                    )}
                    {upstreamDeps.map((dep) =>
                      onOpenTaskDetail ? (
                        <button
                          key={dep.id}
                          type="button"
                          className="tl-file-chip"
                          onClick={() => onOpenTaskDetail(dep.id)}
                          title={`前置依赖：${dep.agentName} · ${dep.goal}`}
                        >
                          <span>依赖 {dep.agentName}</span>
                        </button>
                      ) : (
                        <span key={dep.id} className="tl-meta-tag">
                          依赖 {dep.agentName}
                        </span>
                      ),
                    )}
                    {!preview && (
                      <ReviewBadge
                        task={task}
                        onOpen={
                          onOpenTaskDetail && (() => onOpenTaskDetail(task.id))
                        }
                      />
                    )}
                    {!preview &&
                      task.worktreePath &&
                      !task.reviewOf &&
                      !isActiveTask(task) && (
                        <>
                          {onInspectDiff && (
                            <button
                              type="button"
                              className="tl-file-chip"
                              onClick={() => onInspectDiff(task.id)}
                            >
                              <Icon name="branch" size={11} />
                              <span>查看 Diff</span>
                            </button>
                          )}
                          {task.mergedAt ? (
                            <>
                              <span className="tl-meta-tag is-merged">
                                已合并
                              </span>
                              {onRollbackMerge && (
                                <button
                                  type="button"
                                  className="tl-file-chip"
                                  onClick={() => onRollbackMerge(task.id)}
                                  title="从合并备份快照一键回滚主目录文件"
                                >
                                  <span>撤销合并</span>
                                </button>
                              )}
                            </>
                          ) : (
                            onMergeWorktree && (
                              <button
                                type="button"
                                className="tl-file-chip is-action"
                                onClick={() => onMergeWorktree(task.id)}
                                disabled={Boolean(mergeReason)}
                                title={
                                  mergeReason ??
                                  "将该专员分支的新增/修改文件直接同步回主目录触发热更新"
                                }
                              >
                                <Icon name="check" size={11} />
                                <span>合并到主目录</span>
                              </button>
                            )
                          )}
                        </>
                      )}
                  </div>

                  {summary && (
                    <p
                      className={`tl-summary${isFail ? " is-error" : ""}`}
                      title={summary}
                    >
                      {summary}
                    </p>
                  )}
                </div>
              </article>
            );
          })
        ) : (
          <p className="tl-empty" role="status">
            {byReview
              ? "暂无符合此复查状态的任务"
              : filter === "active"
                ? "暂无进行中任务"
                : "暂无任务记录"}
          </p>
        )}
      </div>

      {!preview && roomTasks.length > 0 && (
        <button type="button" className="tl-more-btn" onClick={onTasks}>
          <span>查看全部日志与文件</span>
          <Icon name="arrow" size={13} />
        </button>
      )}
    </section>
  );
}
