import { useEffect, useRef, useState } from "react";
import type {
  ApprovalPolicy,
  RoomConfig,
  TaskLogRecallResult,
  TaskRecord,
  TaskStatus,
} from "@agent-office/shared";
import { api, isAbortError, type FileEntry } from "../api/client";
import { STATUS_LABELS } from "../game/buildingModel";
import { useRoomEvents } from "../store/officeStore";
import { APPROVAL_POLICY_OPTIONS } from "./ApprovalPolicyMenu";
import { Icon } from "./Icon";
import { mergeBlockReason, ReviewBadge } from "./TaskReviewPanel";
import { taskGoal } from "./taskPresentation";
import { taskResult } from "./roleOverview";

interface Props {
  room: RoomConfig;
  /** Live room tasks from the office snapshot, newest first. */
  tasks: TaskRecord[];
  onRefreshTasks: () => void;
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
  completed: "执行完成",
  failed: "失败",
  stalled: "执行受阻",
  interrupted: "已中断",
  cancelled: "已停止",
};

const TASK_LIST_LIMIT = 25;

function ProjectEnvironmentSetting({
  room,
  onRefreshRoom,
}: Pick<Props, "room" | "onRefreshRoom">) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [enabled, setEnabled] = useState(room.projectEnvironment === true);
  const [syncedEnvironment, setSyncedEnvironment] = useState(
    room.projectEnvironment,
  );
  if (syncedEnvironment !== room.projectEnvironment) {
    setSyncedEnvironment(room.projectEnvironment);
    setEnabled(room.projectEnvironment === true);
  }

  async function save(next: boolean) {
    setSaving(true);
    setError("");
    let saved = false;
    try {
      const updated = await api.updateRoom(room.id, {
        projectEnvironment: next,
      });
      if (updated.projectEnvironment !== next) {
        throw new Error("服务端未确认开发环境设置，请检查服务版本。");
      }
      saved = true;
      setEnabled(next);
      await onRefreshRoom();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError((saved ? "设置已保存，刷新失败。 " : "保存失败。 ") + message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="field-label">
      <label className="check-row">
        <input
          type="checkbox"
          checked={enabled}
          disabled={saving}
          aria-describedby="project-environment-help"
          onChange={(event) => void save(event.target.checked)}
        />
        自动准备开发环境并检查代码
        {saving && <span role="status">保存中…</span>}
      </label>
      <span id="project-environment-help" className="muted">
        仅为可信的 Node.js 项目开启。工作树将按锁文件选择 pnpm、npm 或 Yarn
        安装依赖，并在复查前运行项目已定义的 lint、typecheck、test 和 build
        脚本。
      </span>
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

export function FilesLogsTab({
  room,
  tasks: roomTasks,
  onRefreshTasks,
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
  const [copyPathState, setCopyPathState] = useState<
    "idle" | "done" | "failed"
  >("idle");
  const [previewUrlDraft, setPreviewUrlDraft] = useState(room.previewUrl ?? "");
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const tasks = roomTasks
    .filter((task) => task.roomId === room.id)
    .slice(0, TASK_LIST_LIMIT);
  const byId = new Map(roomTasks.map((task) => [task.id, task]));
  const taskRows = tasks.map((task) => ({
    task,
    label:
      (task.reviewOf ? "独立复查 · " : task.reworkOf ? "返工 · " : "") +
      taskGoal(task, byId),
    result: taskResult(task, byId),
  }));
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [logSearch, setLogSearch] = useState("");
  const [recalledLog, setRecalledLog] = useState<TaskLogRecallResult | null>(
    null,
  );
  const [loadingLog, setLoadingLog] = useState(false);
  const [error, setError] = useState("");
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const roomKey = room.id + "\n" + (room.previewUrl ?? "");
  const [syncedRoomKey, setSyncedRoomKey] = useState(roomKey);
  if (syncedRoomKey !== roomKey) {
    setSyncedRoomKey(roomKey);
    setSubPath("");
    setSelectedTaskId(null);
    setRecalledLog(null);
    setPreviewUrlDraft(room.previewUrl ?? "");
  }

  const listingKey = room.id + "\n" + subPath;
  const [syncedListingKey, setSyncedListingKey] = useState(listingKey);
  if (syncedListingKey !== listingKey) {
    setSyncedListingKey(listingKey);
    setFiles(null);
    setError("");
  }

  useEffect(() => {
    const controller = new AbortController();
    api
      .listFiles(room.id, subPath, controller.signal)
      .then(setFiles)
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        setFiles([]);
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [room.id, subPath]);

  const commitPreviewUrl = async () => {
    const nextUrl = previewUrlDraft.trim();
    if ((room.previewUrl ?? "") === nextUrl) return;
    setSettingsError("");
    try {
      await api.updateRoom(room.id, { previewUrl: nextUrl });
      await onRefreshRoom();
    } catch (err) {
      setSettingsError(
        `保存预览网址失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const commitApprovalPolicy = async (next: ApprovalPolicy) => {
    if (savingPolicy || (room.approvalPolicy ?? "auto") === next) return;
    setSavingPolicy(true);
    setSettingsError("");
    try {
      await api.updateRoom(room.id, { approvalPolicy: next });
      await onRefreshRoom();
    } catch (err) {
      setSettingsError(
        `更新操作批准策略失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSavingPolicy(false);
    }
  };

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
    try {
      await api.cleanupWorktree(room.id, taskId);
      onRefreshTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  function goUp() {
    const parts = subPath.split("/").filter(Boolean);
    parts.pop();
    setSubPath(parts.join("/"));
  }

  function statusBadgeClass(status: TaskStatus): string {
    if (status === "completed") return "badge-emerald";
    if (status === "running" || status === "queued") return "badge-violet";
    if (status === "waiting_approval" || status === "interrupted")
      return "badge-amber";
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
          <button type="button" className="btn btn-sm" onClick={onRefreshTasks}>
            <Icon name="refresh" size={13} />
            刷新
          </button>
        </div>

        <div className="task-list">
          {tasks.length === 0 && <p className="muted">暂无任务</p>}
          {taskRows.map(({ task: t, label, result }) => (
            <div
              key={t.id}
              className={`task-item-card ${selectedTaskId === t.id ? "selected" : ""}`}
            >
              <div className="task-item-top">
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <strong>{t.agentName}</strong>
                </div>
                <span className={`badge ${statusBadgeClass(t.status)}`}>
                  {TASK_STATUS_LABELS[t.status]}
                </span>
              </div>

              {onOpenTaskDetail ? (
                <button
                  type="button"
                  className="task-prompt-line"
                  title={label}
                  onClick={() => onOpenTaskDetail(t.id)}
                >
                  {label}
                </button>
              ) : (
                <div className="task-prompt-line" title={label}>
                  {label}
                </div>
              )}

              <ReviewBadge
                task={t}
                onOpen={onOpenTaskDetail && (() => onOpenTaskDetail(t.id))}
              />

              {t.worktreeBranch && (
                <div
                  className="task-item-top"
                  style={{ flexWrap: "wrap", gap: 6 }}
                >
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
                          disabled={Boolean(mergeBlockReason(t))}
                          title={mergeBlockReason(t)}
                          onClick={() => void onMergeWorktree(t.id)}
                        >
                          合并到主目录
                        </button>
                      )}
                      {t.mergedAt && onRollbackMerge && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void onRollbackMerge(t.id)}
                        >
                          撤销合并
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={[
                          "reviewing",
                          "reworking",
                          "superseded",
                        ].includes(t.review?.status ?? "")}
                        onClick={() => handleCleanupWorktree(t.id)}
                      >
                        清理分支
                      </button>
                    </div>
                  )}
                </div>
              )}

              {result && (
                <div
                  className={`task-summary-snippet ${t.error ? "is-error" : ""}`}
                >
                  {result}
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
            <form
              style={{ display: "flex", gap: 6 }}
              onSubmit={(e) => {
                e.preventDefault();
                void handleRecallLog(selectedTaskId, logSearch);
              }}
            >
              <input
                className="field-input"
                aria-label="日志关键词"
                placeholder="搜索日志（Enter 检索）"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (logSearch) {
                      setLogSearch("");
                    } else {
                      setSelectedTaskId(null);
                      setRecalledLog(null);
                    }
                  }
                }}
              />
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={loadingLog}
              >
                检索
              </button>
            </form>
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
              files &&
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
            {typeof window !== "undefined" &&
              window.agentOfficeDesktop?.isDesktop && (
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
              const write = navigator.clipboard?.writeText(room.folderPath);
              if (!write) {
                setCopyPathState("failed");
              } else {
                write.then(
                  () => setCopyPathState("done"),
                  () => setCopyPathState("failed"),
                );
              }
              window.clearTimeout(copyTimer.current);
              copyTimer.current = window.setTimeout(
                () => setCopyPathState("idle"),
                1500,
              );
            }}
          >
            {copyPathState === "done"
              ? "已复制"
              : copyPathState === "failed"
                ? "复制失败"
                : "复制"}
          </button>
        </div>

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="file-browser-box">
          {files === null && (
            <span className="muted" role="status">
              正在读取目录…
            </span>
          )}
          {files && files.length === 0 && (
            <span className="muted">当前目录为空</span>
          )}
          {(files ?? [])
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
            操作批准策略
            <select
              className="field-input"
              aria-label="操作批准策略"
              value={room.approvalPolicy ?? "auto"}
              disabled={savingPolicy}
              onChange={(e) =>
                void commitApprovalPolicy(e.target.value as ApprovalPolicy)
              }
            >
              {APPROVAL_POLICY_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label} — {option.description}
                </option>
              ))}
            </select>
          </label>
          <ProjectEnvironmentSetting
            key={room.id}
            room={room}
            onRefreshRoom={onRefreshRoom}
          />
          <label className="field-label">
            在线预览网址（可选）
            <input
              className="field-input"
              placeholder="例如 http://127.0.0.1:3002/zh"
              value={previewUrlDraft}
              onChange={(e) => setPreviewUrlDraft(e.target.value)}
              onBlur={() => void commitPreviewUrl()}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void commitPreviewUrl();
                }
              }}
            />
          </label>
          {settingsError && (
            <p className="form-error" role="alert">
              {settingsError}
            </p>
          )}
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
