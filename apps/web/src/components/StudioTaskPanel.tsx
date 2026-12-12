import { useState, type ReactNode } from "react";
import type { RoomConfig, TaskRecord, TaskStatus } from "@agent-office/shared";
import { Icon } from "./Icon";
import { useRoomEvents } from "../store/officeStore";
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
> & { artifactHint?: string; routeMode?: TaskRecord["routeMode"] };

const TASK_LABELS: Record<TaskStatus, string> = {
  queued: "待执行",
  running: "执行中",
  waiting_approval: "待审批",
  completed: "已完成",
  failed: "失败",
  stalled: "已暂停",
  cancelled: "已取消",
};

const ACTIVE_STATUSES: TaskStatus[] = ["queued", "running", "waiting_approval"];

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
  const [filter, setFilter] = useState<"active" | "all">("all");
  const events = useRoomEvents(preview ? null : room.id);

  const roomTasks: TaskRow[] = preview
    ? sampleTasks(room)
    : tasks
        .filter((task) => task.roomId === room.id)
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const filtered = roomTasks.filter(
    (task) => filter === "all" || ACTIVE_STATUSES.includes(task.status),
  );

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
          filtered.slice(0, 6).map((task) => {
            const isDone = task.status === "completed";
            const isActive =
              task.status === "running" || task.status === "waiting_approval";
            const isFail = task.status === "failed";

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
                  <h3 className="tl-title" title={task.prompt}>
                    {task.prompt}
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
                    {task.routeMode === "delegated" && (
                      <span className="tl-meta-tag">主管拆单</span>
                    )}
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
                                title="将该专员分支的新增/修改文件直接同步回主目录触发热更新"
                              >
                                <Icon name="check" size={11} />
                                <span>合并到主目录</span>
                              </button>
                            )
                          )}
                        </>
                      )}
                  </div>

                  {(task.error || task.summary) && (
                    <p
                      className={`tl-summary${task.error ? " is-error" : ""}`}
                      title={task.error || task.summary}
                    >
                      {task.error || task.summary}
                    </p>
                  )}
                </div>
              </article>
            );
          })
        ) : (
          <p className="tl-empty" role="status">
            {filter === "active" ? "暂无进行中任务" : "暂无任务记录"}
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
          roomEvents.map((event, idx) => {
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
