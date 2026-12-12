import { useState, type ReactNode } from "react";
import type { RoomConfig, TaskRecord, TaskStatus } from "@agent-office/shared";
import { Icon } from "./Icon";
import { useRoomEvents } from "../store/officeStore";
import { mergeBlockReason, ReviewBadge, reviewStatus } from "./TaskReviewPanel";
import { STATUS_LABELS } from "../game/buildingModel";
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

type TaskRow = Pick<
  TaskRecord,
  | "id"
  | "agentId"
  | "agentName"
  | "prompt"
  | "status"
  | "summary"
  | "error"
  | "worktreePath"
  | "worktreeBranch"
  | "mergedAt"
  | "review"
  | "reviewOf"
  | "reworkOf"
> & { artifactHint?: string; routeMode?: TaskRecord["routeMode"] };

const TASK_LABELS: Record<TaskStatus, string> = {
  queued: "待执行",
  running: "执行中",
  waiting_approval: "待审批",
  completed: "执行完成",
  failed: "失败",
  stalled: "已暂停",
  cancelled: "已取消",
};

const ACTIVE_STATUSES: TaskStatus[] = ["queued", "running", "waiting_approval"];

const REVIEW_FILTERS = { pending: "待复查", processing: "复查或返工中", attention: "需处理", passed: "已通过" };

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
    const owner = workers[index % Math.max(workers.length, 1)] ?? room.agents[0];
    return {
      id: `preview-task-${index}`,
      agentId: owner?.id ?? "lead",
      agentName: owner?.name ?? "专员",
      prompt: item.prompt,
      artifactHint: item.artifactHint,
      status: item.status,
    };
  });
}

function eventTime(timestamp: string) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const diffMin = Math.max(0, Math.round((Date.now() - date.getTime()) / 60000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  return date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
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
  const [filter, setFilter] = useState<"active" | "all" | keyof typeof REVIEW_FILTERS>("all");
  const events = useRoomEvents(preview ? null : room.id);

  const roomTasks: TaskRow[] = preview
    ? sampleTasks(room)
    : tasks
        .filter((task) => task.roomId === room.id)
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const counts = { pending: 0, processing: 0, attention: 0, passed: 0 };
  const tasksById = new Map(roomTasks.map((task) => [task.id, task]));
  for (const task of roomTasks) {
    const group = reviewGroup(task);
    if (group) counts[group]++;
  }
  const byReview = filter !== "all" && filter !== "active";
  const filtered = roomTasks.filter((task) => {
    if (filter === "all") return true;
    if (filter === "active") return ACTIVE_STATUSES.includes(task.status);
    return reviewGroup(task) === filter;
  });

  const roomEvents = events
    .filter((event) => event.roomId === room.id)
    .slice()
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, 3);

  return (
    <section className="studio-task-panel" aria-label="团队任务">
      {children}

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
        <div className="review-filters" role="group" aria-label="当前工作室已加载任务的独立复查统计">
          {(Object.keys(REVIEW_FILTERS) as Array<keyof typeof REVIEW_FILTERS>).map((group) => (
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

      {!preview && error && (
        <div className="studio-task-error" role="alert">
          <span>加载失败：{error}</span>
          <button type="button" onClick={onRetry} disabled={loading}>
            重试
          </button>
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
          (byReview ? filtered : filtered.slice(0, 6)).map((task) => {
            const group = reviewGroup(task);
            const isDone = task.status === "completed" && (!group || group === "passed");
            const isActive =
              task.status === "running" || task.status === "waiting_approval" || group === "processing";
            const isFail = task.status === "failed" || group === "attention";
            const mergeReason = mergeBlockReason(task);
            const issue = group === "attention" ? task.review?.issues[0] : undefined;
            const sourceId = task.reviewOf ?? task.reworkOf;
            const source = sourceId && tasksById.get(sourceId);
            const prompt = source && !source.reworkOf ? source.prompt
              : task.reviewOf ? "核对改动并提供验证依据" : task.reworkOf ? "按复查意见修复" : task.prompt;
            const summary = task.error || issue || (!task.reviewOf && task.summary);

            return (
              <article
                key={task.id}
                role="listitem"
                className={`tl-item status-${task.status}${!preview && onOpenTaskDetail ? " is-interactive" : ""}`}
                onDoubleClick={() => {
                  if (!preview && onOpenTaskDetail) {
                    onOpenTaskDetail(task.id);
                  }
                }}
                title={
                  !preview && onOpenTaskDetail
                    ? "双击查看完整任务指令与详细报告"
                    : undefined
                }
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
                  <h3 className="tl-title" title={prompt}>
                    {prompt}
                  </h3>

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
                    {task.reviewOf && onOpenTaskDetail && !preview ? (
                      <button type="button" className="tl-file-chip" onClick={() => onOpenTaskDetail(task.reviewOf!)}>
                        复查 · 查看原任务
                      </button>
                    ) : sourceId ? (
                      <span className="tl-meta-tag">{task.reviewOf ? "复查任务" : "返工任务"}</span>
                    ) : task.routeMode === "delegated" && (
                      <span className="tl-meta-tag">主管拆单</span>
                    )}
                    {!preview && <ReviewBadge task={task} onOpen={onOpenTaskDetail && (() => onOpenTaskDetail(task.id))} />}
                    {!preview &&
                      task.worktreePath &&
                      task.status !== "running" && (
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
                                title={mergeReason ?? "将该专员分支的新增/修改文件直接同步回主目录触发热更新"}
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
                      className={`tl-summary${task.error || issue ? " is-error" : ""}`}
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
            {byReview ? "暂无符合此复查状态的任务" : filter === "active" ? "暂无进行中任务" : "暂无任务记录"}
          </p>
        )}

        {/* Recent activity items seamlessly appended at the tail of the timeline */}
        {preview ? (
          <>
            <div className="tl-item is-event">
              <div className="tl-rail" aria-hidden="true">
                <span className="tl-node is-pending" />
                <span className="tl-line" />
              </div>
              <div className="tl-body">
                <span className="tl-event-title">等待发布确认</span>
              </div>
            </div>
            <div className="tl-item is-event is-last">
              <div className="tl-rail" aria-hidden="true">
                <span className="tl-node is-hollow" />
              </div>
              <div className="tl-body">
                <span className="tl-event-title">已同步工作区预览产物</span>
                <time className="tl-time">2 分钟前</time>
              </div>
            </div>
          </>
        ) : (
          !byReview && roomEvents.map((event, idx) => {
            const agent = room.agents.find((m) => m.id === event.agentId);
            const detail = event.bubbleText || STATUS_LABELS[event.status];
            const isLast = idx === roomEvents.length - 1;
            return (
              <div
                key={event.id}
                className={`tl-item is-event${isLast ? " is-last" : ""}`}
              >
                <div className="tl-rail" aria-hidden="true">
                  <span className="tl-node is-hollow" />
                  {!isLast && <span className="tl-line" />}
                </div>
                <div className="tl-body">
                  <span className="tl-event-title">
                    {agent?.name ?? "成员"} · {detail}
                  </span>
                  <time className="tl-time" dateTime={event.timestamp}>
                    {eventTime(event.timestamp)}
                  </time>
                </div>
              </div>
            );
          })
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
