import { useCallback, useEffect, useRef, useState } from "react";
import type {
  RoomConfig,
  TaskLogRecallResult,
  TaskRecord,
  TaskStatus,
} from "@agent-office/shared";
import { api, isAbortError, type FileEntry } from "../api/client";
import { STATUS_LABELS } from "../game/buildingModel";
import { useRoomEvents } from "../store/officeStore";
import { Icon } from "./Icon";

interface Props {
  room: RoomConfig;
  /** Bumped by the parent after task-changing actions or a reconnect. */
  refreshKey: number;
  onRefreshRoom: () => Promise<void>;
  onRemoveRoom: (roomId: string) => Promise<void>;
  onOpenFilePreview: (filePath: string) => void;
  onInspectDiff: (taskId: string) => void;
  onMergeWorktree: (taskId: string) => Promise<void>;
  onRollbackMerge?: (taskId: string) => Promise<void>;
  onOpenTaskDetail?: (taskId: string) => void;
}

const CLUTTER_NAMES = new Set([
  "test-results",
  "playwright-report",
  "blob-report",
  "tmp",
  "artifacts",
  "output",
  "outputs",
  "__pycache__",
  "tsconfig.tsbuildinfo",
  "next-env.d.ts",
]);

function isClutterEntry(name: string): boolean {
  return name.startsWith(".") || CLUTTER_NAMES.has(name.toLowerCase());
}

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: "排队中",
  running: "执行中",
  waiting_approval: "待确认",
  completed: "已完成",
  failed: "失败",
  stalled: "执行受阻",
  cancelled: "已停止",
};

export function FilesLogsTab({
  room,
  refreshKey,
  onRefreshRoom,
  onRemoveRoom,
  onOpenFilePreview,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
  onOpenTaskDetail,
}: Props) {
  const events = useRoomEvents(room.id);
  const [subPath, setSubPath] = useState("");
  const [showClutter, setShowClutter] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [previewUrlDraft, setPreviewUrlDraft] = useState(
    room.previewUrl ?? "",
  );
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [logSearch, setLogSearch] = useState("");
  const [recalledLog, setRecalledLog] = useState<TaskLogRecallResult | null>(
    null,
  );
  const [loadingLog, setLoadingLog] = useState(false);
  const [error, setError] = useState("");
  const copyTimer = useRef<number | undefined>(undefined);
  const tasksAbort = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimer.current);
      tasksAbort.current?.abort();
    },
    [],
  );

  useEffect(() => {
    setSubPath("");
    setSelectedTaskId(null);
    setRecalledLog(null);
    setPreviewUrlDraft(room.previewUrl ?? "");
  }, [room.id, room.previewUrl]);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    api
      .listFiles(room.id, subPath, controller.signal)
      .then(setFiles)
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [room.id, subPath]);

  const loadTasks = useCallback(() => {
    tasksAbort.current?.abort();
    const controller = new AbortController();
    tasksAbort.current = controller;
    api
      .listTasks(room.id, 25, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setTasks(list);
      })
      .catch(() => {
        /* Ignore background refresh errors */
      });
  }, [room.id]);

  // Status transitions (not every streamed bubble frame) are what change the task list.
  const head = events[0];
  const latestTransition = head
    ? `${head.agentId}:${head.taskId ?? ""}:${head.status}`
    : "";

  useEffect(() => {
    loadTasks();
  }, [loadTasks, latestTransition, refreshKey]);

  const handleRecallLog = async (taskId: string, grep?: string) => {
    setSelectedTaskId(taskId);
    setLoadingLog(true);
    try {
      const res = await api.recallTaskLog(room.id, taskId, {
        limit: 120,
        grep: grep?.trim() || undefined,
      });
      setRecalledLog(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingLog(false);
    }
  };

  const handleCleanupWorktree = async (taskId: string) => {
    await api.cleanupWorktree(room.id, taskId);
    loadTasks();
  };

  function goUp() {
    const parts = subPath.split("/").filter(Boolean);
    parts.pop();
    setSubPath(parts.join("/"));
  }

  function statusBadgeClass(status: TaskStatus): string {
    if (status === "completed") return "badge-emerald";
    if (status === "running" || status === "queued") return "badge-violet";
    if (status === "waiting_approval") return "badge-amber";
    if (status === "stalled" || status === "failed") return "badge-danger";
    return "badge-neutral";
  }

  return (
    <>
      {/* Super-Agent Task Queue & Chain of Recall */}
      <section className="detail-section">
        <div className="section-header">
          <h3>
            <Icon name="terminal" size={16} />
            任务 ({tasks.length})
          </h3>
          <button type="button" className="btn btn-sm" onClick={loadTasks}>
            <Icon name="refresh" size={13} />
            刷新
          </button>
        </div>

        <div className="task-list">
          {tasks.length === 0 && <p className="muted">暂无任务</p>}
          {tasks.map((t) => (
            <div
              key={t.id}
              className={`task-item-card ${selectedTaskId === t.id ? "selected" : ""}`}
              onDoubleClick={() => onOpenTaskDetail?.(t.id)}
              title="双击查看完整任务描述与详细报告"
              style={{ cursor: onOpenTaskDetail ? "pointer" : undefined }}
            >
              <div className="task-item-top">
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <strong>{t.agentName}</strong>
                </div>
                <span className={`badge ${statusBadgeClass(t.status)}`}>
                  {TASK_STATUS_LABELS[t.status]}
                </span>
              </div>

              <div className="task-prompt-line" title={t.prompt}>
                {t.prompt}
              </div>

              {t.worktreeBranch && (
                <div className="task-item-top" style={{ flexWrap: "wrap", gap: 6 }}>
                  <span className="badge badge-violet">
                    <Icon name="branch" size={11} />
                    {t.worktreeBranch}
                  </span>
                  {t.status !== "running" && (
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                      {t.worktreePath && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onInspectDiff(t.id)}
                        >
                          查看 Diff
                        </button>
                      )}
                      {t.worktreePath && !t.mergedAt && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={async () => {
                            await onMergeWorktree(t.id);
                            loadTasks();
                          }}
                        >
                          合并到主目录
                        </button>
                      )}
                      {t.mergedAt && onRollbackMerge && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={async () => {
                            await onRollbackMerge(t.id);
                            loadTasks();
                          }}
                        >
                          撤销合并
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => handleCleanupWorktree(t.id)}
                      >
                        清理分支
                      </button>
                    </div>
                  )}
                </div>
              )}

              {(t.summary || t.error) && (
                <div
                  className={`task-summary-snippet ${t.error ? "is-error" : ""}`}
                >
                  {t.error ? `异常: ${t.error}` : t.summary}
                </div>
              )}

              <div className="task-item-top">
                <small className="muted">
                  {new Date(t.createdAt).toLocaleTimeString("zh-CN")}
                </small>
                {t.logPath && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => handleRecallLog(t.id, logSearch)}
                  >
                    <Icon name="search" size={12} />
                    查看日志
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {selectedTaskId && (
          <div className="panel-card">
            <div className="task-item-top">
              <strong>日志 ({selectedTaskId.slice(0, 8)})</strong>
              <button
                type="button"
                className="btn-icon"
                aria-label="关闭任务日志"
                onClick={() => {
                  setSelectedTaskId(null);
                  setRecalledLog(null);
                }}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="field-input"
                aria-label="日志关键词"
                placeholder="搜索日志"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => handleRecallLog(selectedTaskId, logSearch)}
              >
                检索
              </button>
            </div>
            <pre className="code-log-box">
              {loadingLog
                ? "读取中…"
                : recalledLog
                  ? `# 共 ${recalledLog.totalLines} 行，命中 ${recalledLog.matchedLines} 行\n` +
                    (recalledLog.lines.join("\n") || "(无匹配行)")
                  : ""}
            </pre>
          </div>
        )}
      </section>

      {/* Workspace File Browser */}
      <section className="detail-section">
        <div className="section-header">
          <h3>
            <Icon name="folder" size={16} />
            工作区文件 {subPath ? `/${subPath}` : "/"}
          </h3>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {subPath && (
              <button type="button" className="btn btn-sm" onClick={goUp}>
                返回上级
              </button>
            )}
            {subPath === "" &&
              files.some((f) => isClutterEntry(f.name)) && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowClutter((v) => !v)}
                  title="切换是否显示 .xxx 隐藏工具目录与临时缓存目录"
                >
                  {showClutter
                    ? "隐藏缓存/配置项"
                    : `显示隐藏项 (${files.filter((f) => isClutterEntry(f.name)).length})`}
                </button>
              )}
            {window.agentOfficeDesktop?.isDesktop && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void window.agentOfficeDesktop?.openPath(room.folderPath)
                }
              >
                打开本地目录
              </button>
            )}
          </div>
        </div>

        <div className="workspace-path-banner">
          <span className="muted">本地路径：</span>
          <code title={room.folderPath}>{room.folderPath}</code>
          <button
            type="button"
            className="btn-link-mini"
            onClick={() => {
              void navigator.clipboard
                .writeText(room.folderPath)
                .catch(() => {});
              setCopiedPath(true);
              window.clearTimeout(copyTimer.current);
              copyTimer.current = window.setTimeout(
                () => setCopiedPath(false),
                1500,
              );
            }}
          >
            {copiedPath ? "已复制" : "复制"}
          </button>
        </div>

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="file-browser-box">
          {files.length === 0 && <span className="muted">当前目录为空</span>}
          {files
            .filter((f) =>
              subPath === "" && !showClutter ? !isClutterEntry(f.name) : true,
            )
            .map((f) => {
            const content = (
              <>
                <Icon name={f.type === "dir" ? "folder" : "file"} size={14} />
                <span>{f.name}</span>
              </>
            );
            return f.type === "dir" ? (
              <button
                key={f.path}
                type="button"
                className="file-entry-row is-dir"
                onClick={() => setSubPath(f.path)}
              >
                {content}
              </button>
            ) : (
              <button
                key={f.path}
                type="button"
                className="file-entry-row is-file"
                onClick={() => onOpenFilePreview(f.path)}
                title={`点击预览 ${f.path}`}
              >
                {content}
              </button>
            );
          })}
        </div>
      </section>

      {/* Live Event Stream & Room Settings */}
      <section className="detail-section">
        <div className="section-header">
          <h3>
            <Icon name="clock" size={16} />
            动态 ({events.length})
          </h3>
        </div>
        <div className="task-list" style={{ maxHeight: 130 }}>
          {events.length === 0 && <p className="muted">暂无动态</p>}
          {events.map((ev) => {
            const actor = room.agents.find((a) => a.id === ev.agentId);
            return (
              <div key={ev.id} className="task-item-card">
                <div className="task-item-top">
                  <strong>{actor?.name ?? ev.provider}</strong>
                  <small className="muted">
                    {STATUS_LABELS[ev.status] ?? ev.status}
                  </small>
                </div>
                <div className="task-prompt-line">{ev.bubbleText ?? ""}</div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="detail-section">
        <div className="panel-card">
          <div className="section-header">
            <h3>
              <Icon name="settings" size={15} />
              工作区设置
            </h3>
            <button
              type="button"
              className="btn btn-sm btn-danger-ghost"
              onClick={() => onRemoveRoom(room.id)}
            >
              <Icon name="trash" size={13} />
              移除楼层
            </button>
          </div>
          <label className="field-label">
            在线预览网址（可选）
            <input
              className="field-input"
              placeholder="例如 http://127.0.0.1:3002/zh"
              value={previewUrlDraft}
              onChange={(e) => setPreviewUrlDraft(e.target.value)}
              onBlur={() => {
                if ((room.previewUrl ?? "") !== previewUrlDraft.trim()) {
                  void api
                    .updateRoom(room.id, { previewUrl: previewUrlDraft.trim() })
                    .then(onRefreshRoom);
                }
              }}
            />
          </label>
          <label className="field-label">
            主题
            <select
              className="field-input"
              value={room.theme}
              onChange={(e) =>
                api
                  .updateRoom(room.id, {
                    theme: e.target.value as RoomConfig["theme"],
                  })
                  .then(onRefreshRoom)
              }
            >
              <option value="modern">暖木办公室</option>
              <option value="retro">复古资料室</option>
              <option value="studio">创意工作室</option>
            </select>
          </label>
        </div>
      </section>
    </>
  );
}
