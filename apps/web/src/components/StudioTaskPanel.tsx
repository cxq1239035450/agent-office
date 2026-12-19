import { useState, type ReactNode } from "react";
import type { RoomConfig, TaskRecord } from "@agent-office/shared";
import { resolveSpriteKey } from "../game/pixelSprites";
import { Character } from "./Character";
import { Icon } from "./Icon";
import { useRoomEvents } from "../store/officeStore";
import { isActiveTask } from "./agentFeedbackModel";
import { roleOverview, taskResult, TASK_LABELS } from "./roleOverview";
import {
  getSourceReview,
  reviewHandoff,
  reviewVerdict,
  taskGoal,
} from "./taskPresentation";
import { mergeBlockReason, ReviewBadge, reviewStatus } from "./TaskReviewPanel";
import "../styles/studioTaskPanel.css";

interface Props {
  room: RoomConfig;
  tasks: TaskRecord[];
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

type TaskRow = TaskRecord & { artifactHint?: string };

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

function sampleTasks(room: RoomConfig): TaskRow[] {
  const workers = room.agents.filter((agent) => agent.id !== room.leadAgentId);
  const presets = [
    {
      prompt: "生成首屏 3D 交互布局结构",
      artifactHint: "index-layout.tsx",
      status: "completed" as const,
    },
    {
      prompt: "精修全局响应式样式与主题变量",
      artifactHint: "theme-tokens.css",
      status: "completed" as const,
    },
    {
      prompt: "校验接口契约与构建资源同步",
      artifactHint: "build-manifest.json",
      status: "running" as const,
    },
  ];
  return presets.map((item, index) => {
    const owner =
      workers[index % Math.max(workers.length, 1)] ?? room.agents[0];
    return {
      id: `preview-task-${index}`,
      roomId: room.id,
      agentId: owner?.id ?? "lead",
      agentName: owner?.name ?? "专员",
      provider: owner?.provider ?? "codex",
      routeMode: "delegated",
      createdAt: room.createdAt,
      heartbeatAt: room.createdAt,
      prompt: item.prompt,
      artifactHint: item.artifactHint,
      status: item.status,
    };
  });
}

function MemberProgress({
  rows,
  onOpen,
}: {
  rows: ReturnType<typeof roleOverview>;
  onOpen?: (id: string) => void;
}) {
  const active = rows.filter(({ task }) => task && isActiveTask(task)).length;
  return (
    <details className="role-progress" open>
      <summary>
        <strong>成员进度</strong>
        <span>
          {active ? `${active} 人有任务进行中` : `${rows.length} 名成员`}
        </span>
        <Icon name="chevron-right" size={14} />
      </summary>
      <ul>
        {rows.map(({ agent, task, queued, status, goal, detail }) => {
          const group = task && reviewGroup(task);
          const attention =
            task &&
            (group === "attention" ||
              ["waiting_approval", "failed", "stalled"].includes(task.status));
          const busy = task && (isActiveTask(task) || group === "processing");
          const label =
            agent.title && agent.title !== agent.name
              ? `${agent.name} · ${agent.title}`
              : agent.name;
          const content = (
            <>
              <Character
                size={25}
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
                    {label !== agent.name && <small> · {agent.title}</small>}
                  </strong>
                  <span title={status}>{status}</span>
                  {queued > 0 && <small>另有 {queued} 项排队</small>}
                </span>
                {goal && (
                  <span className="role-progress-goal" title={goal}>
                    {goal}
                  </span>
                )}
                {detail && (
                  <span className="role-progress-step" title={detail}>
                    {detail}
                  </span>
                )}
              </span>
            </>
          );
          return (
            <li
              key={agent.id}
              className={attention ? "is-attention" : busy ? "is-busy" : ""}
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
                <div>{content}</div>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

export function StudioTaskPanel({
  room,
  tasks,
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
  for (const task of roomTasks) {
    const group = reviewGroup(task);
    if (group) counts[group]++;
  }
  const byReview = filter !== "all" && filter !== "active";
  const filtered = roomTasks.filter((task) => {
    if (filter === "all") return true;
    if (filter === "active") return isActiveTask(task);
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
      {members.length > 0 &&
        (preview || roomTasks.length > 0 || (!loading && !error)) && (
          <MemberProgress
            rows={members}
            onOpen={preview ? undefined : onOpenTaskDetail}
          />
        )}

      <div className="tl-header">
        <h2>任务时间线</h2>
        <div className="tl-header-tools">
          <div className="tl-filter" role="group" aria-label="任务筛选">
            <button
              type="button"
              aria-pressed={filter === "active"}
              onClick={() => setFilter("active")}
            >
              进行中
            </button>
            <button
              type="button"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              全部
            </button>
          </div>
          {!preview && (
            <button
              type="button"
              className="tl-icon-btn"
              onClick={onRetry}
              disabled={loading}
              aria-label="刷新团队任务"
              title="刷新团队任务"
            >
              <Icon name="refresh" size={14} />
            </button>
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
        ) : filtered.length ? (
          (filter === "all" ? filtered.slice(0, 6) : filtered).map((task) => {
            const group = reviewGroup(task);
            const originalReview = getSourceReview(task, tasksById);
            const verdict = originalReview && reviewVerdict(originalReview);
            const isDone =
              task.status === "completed" &&
              (!group || group === "passed") &&
              task.review?.status !== "superseded" &&
              (!task.reviewOf || verdict === "passed");
            const isActive =
              task.status === "running" ||
              task.status === "waiting_approval" ||
              group === "processing";
            const isFail =
              task.status === "failed" ||
              task.status === "stalled" ||
              group === "attention" ||
              (verdict &&
                !["passed", "reviewing", "pending"].includes(verdict));
            const mergeReason = mergeBlockReason(task);
            const sourceId = task.reviewOf ?? task.reworkOf;
            const prompt = taskGoal(task, tasksById);
            const createdAt = Date.parse(task.createdAt);
            const handoff =
              group === "attention" ? reviewHandoff(task) : undefined;
            const summary = [handoff, taskResult(task, tasksById)]
              .filter(Boolean)
              .join(" · ");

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
                    {!preview && Number.isFinite(createdAt) && (
                      <time dateTime={task.createdAt}>
                        {taskTime.format(createdAt)}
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
                      <Icon name="file" size={12} />
                      <span>
                        {task.artifactHint
                          ? `${task.artifactHint} · ${task.agentName}`
                          : `${task.agentName} · ${TASK_LABELS[task.status]}`}
                      </span>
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
