import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  RoomConfig,
  TaskDetailResponse,
  TaskLogRecallResult,
  TaskStatus,
} from "@agent-office/shared";
import { api, isAbortError } from "../api/client";
import { useOfficeStore } from "../store/officeStore";
import { Character } from "./Character";
import { Icon } from "./Icon";
import { resolveSpriteKey } from "../game/pixelSprites";
import "../styles/memoryModal.css";

interface Props {
  room: RoomConfig;
  taskId: string;
  /** Bumped by the parent after task-changing actions or a reconnect. */
  refreshKey?: number;
  onClose: () => void;
  onInspectDiff?: (taskId: string) => void;
  onMergeWorktree?: (taskId: string) => Promise<void>;
  onRollbackMerge?: (taskId: string) => Promise<void>;
}

type DetailTab = "report" | "steps" | "rawlog";

/** Live events already announce progress; these only coalesce bursts and cover missed frames. */
const EVENT_REFRESH_DELAY_MS = 1200;
const FALLBACK_REFRESH_MS = 15_000;

const isActiveStatus = (status: TaskStatus | undefined) =>
  status === "running" || status === "queued" || status === "waiting_approval";

const STATUS_TEXT: Record<TaskStatus, string> = {
  queued: "排队中",
  running: "执行中",
  waiting_approval: "待人工确认",
  completed: "已完成",
  failed: "失败",
  stalled: "超时中止",
  cancelled: "已取消",
};

const ROUTE_TEXT: Record<string, string> = {
  router: "主管统筹",
  delegated: "主管拆单",
  pass_through: "直通指令",
};

function renderInlineFormatting(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code key={idx} className="md-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return part;
  });
}

/**
 * Safe, zero-dependency Markdown renderer supporting headings, pipe tables,
 * fenced code blocks, bullet lists, bold, and inline code for audit reports.
 */
function FormattedMarkdown({ content }: { content: string }) {
  const blocks: ReactNode[] = [];
  const lines = content.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre key={`code-${i}`} className="md-code-block">
          {codeLines.join("\n")}
        </pre>,
      );
      continue;
    }

    // Pipe table
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\|\s*[-:]+/.test(lines[i + 1].trim())
    ) {
      const parseCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());

      const headers = parseCells(trimmed);
      i += 2; // Skip header & separator
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(parseCells(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={`tbl-${i}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={hIdx}>{renderInlineFormatting(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {r.map((cell, cIdx) => (
                    <td key={cIdx}>{renderInlineFormatting(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      blocks.push(
        level <= 2 ? (
          <h4 key={`h-${i}`} className="md-h2">
            {renderInlineFormatting(text)}
          </h4>
        ) : (
          <h5 key={`h-${i}`} className="md-h3">
            {renderInlineFormatting(text)}
          </h5>
        ),
      );
      i += 1;
      continue;
    }

    // Bullet list
    if (/^[-*•]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (
        i < lines.length &&
        (/^[-*•]\s+/.test(lines[i].trim()) || /^\d+\.\s+/.test(lines[i].trim()))
      ) {
        items.push(
          lines[i]
            .trim()
            .replace(/^[-*•]\s+/, "")
            .replace(/^\d+\.\s+/, ""),
        );
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="md-list">
          {items.map((it, idx) => (
            <li key={idx}>{renderInlineFormatting(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Normal paragraph
    blocks.push(
      <p key={`p-${i}`} className="md-para">
        {renderInlineFormatting(line)}
      </p>,
    );
    i += 1;
  }

  return <div className="md-report">{blocks}</div>;
}

export function TaskDetailModal({
  room,
  taskId,
  refreshKey = 0,
  onClose,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<DetailTab>("report");
  const [detail, setDetail] = useState<TaskDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  const [logKeyword, setLogKeyword] = useState("");
  const [rawLog, setRawLog] = useState<TaskLogRecallResult | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }, []);

  const detailAbort = useRef<AbortController | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);

  const fetchDetail = useCallback(
    async (background = false) => {
      detailAbort.current?.abort();
      const controller = new AbortController();
      detailAbort.current = controller;
      if (!background) {
        setLoading(true);
        setError("");
      }
      try {
        const data = await api.getTaskDetail(room.id, taskId, controller.signal);
        if (!controller.signal.aborted) setDetail(data);
      } catch (err) {
        if (!background && !isAbortError(err) && !controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!background && !controller.signal.aborted) setLoading(false);
      }
    },
    [room.id, taskId],
  );

  useEffect(() => {
    void fetchDetail();
    return () => detailAbort.current?.abort();
  }, [fetchDetail]);

  useEffect(
    () => () => window.clearTimeout(copyTimer.current),
    [],
  );

  const latestTaskEventId = useOfficeStore(
    (s) =>
      s.recentEvents.find((e) => e.roomId === room.id && e.taskId === taskId)
        ?.id,
  );
  const taskActive = isActiveStatus(detail?.task.status);
  const isFirstRefresh = useRef(true);

  useEffect(() => {
    if (isFirstRefresh.current) {
      isFirstRefresh.current = false;
      return;
    }
    const timer = window.setTimeout(
      () => void fetchDetail(true),
      EVENT_REFRESH_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [fetchDetail, latestTaskEventId, refreshKey]);

  useEffect(() => {
    if (!taskActive) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void fetchDetail(true);
    }, FALLBACK_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [fetchDetail, taskActive]);

  const loadRawLog = async (grep?: string) => {
    setLoadingLog(true);
    try {
      const res = await api.recallTaskLog(room.id, taskId, {
        limit: 180,
        grep: grep?.trim() || undefined,
      });
      setRawLog(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingLog(false);
    }
  };

  useEffect(() => {
    if (tab === "rawlog" && !rawLog) {
      void loadRawLog();
    }
  }, [tab]);

  const task = detail?.task;
  const agent = room.agents.find((a) => a.id === task?.agentId);
  const spriteKey = resolveSpriteKey(
    agent?.avatar?.sprite,
    agent?.roleType ?? "worker",
    task?.provider ?? "codex",
  );

  const durationSec =
    task?.createdAt && task?.completedAt
      ? Math.max(
          1,
          Math.round(
            (new Date(task.completedAt).getTime() -
              new Date(task.createdAt).getTime()) /
              1000,
          ),
        )
      : null;

  const handleCopyReport = async () => {
    if (!detail) return;
    const text = `# 任务指令\n${detail.task.prompt}\n\n# 执行结果\n${detail.fullResponse}`;
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <dialog
      ref={dialogRef}
      className="memory-modal task-detail-modal"
      aria-labelledby="task-detail-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="memory-modal-shell">
        <header className="memory-modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
            <Character id={spriteKey} label={task?.agentName ?? "成员"} size={42} />
            <div className="memory-modal-title-wrap">
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h2 id="task-detail-title">
                  {task?.agentName ?? "任务详情"}
                  {agent?.title ? ` · ${agent.title}` : ""}
                </h2>
                {task && (
                  <span className={`task-status-pill is-${task.status}`}>
                    {STATUS_TEXT[task.status] ?? task.status}
                  </span>
                )}
                {task?.routeMode && (
                  <span className="tl-meta-tag">
                    {ROUTE_TEXT[task.routeMode] ?? task.routeMode}
                  </span>
                )}
              </div>
              {task && (
                <div className="memory-folder-line">
                  <span className="muted">
                    创建于 {new Date(task.createdAt).toLocaleString("zh-CN")}
                  </span>
                  {durationSec !== null && (
                    <span className="muted">耗时 {durationSec}s</span>
                  )}
                  {detail?.usage?.outputTokens !== undefined && (
                    <span className="muted">
                      Tokens: 输入{" "}
                      {((detail.usage.inputTokens ?? 0) / 1000).toFixed(1)}k /
                      输出 {(detail.usage.outputTokens / 1000).toFixed(1)}k
                    </span>
                  )}
                  {task.worktreeBranch && <code>{task.worktreeBranch}</code>}
                </div>
              )}
            </div>
          </div>

          <div className="memory-modal-head-actions">
            {detail && (
              <button type="button" className="btn btn-sm" onClick={handleCopyReport}>
                {copied ? "已复制 ✓" : "复制全文"}
              </button>
            )}
            <button
              type="button"
              className="btn-icon"
              aria-label="关闭任务详情"
              onClick={onClose}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        <div className="memory-subtabs" role="tablist" aria-label="任务详情视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "report"}
            onClick={() => setTab("report")}
          >
            完整任务与报告
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "steps"}
            onClick={() => setTab("steps")}
          >
            执行动作轨迹 ({detail?.steps.length ?? 0})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "rawlog"}
            onClick={() => setTab("rawlog")}
          >
            原始运行日志
          </button>
        </div>

        {error && (
          <div className="memory-banner is-error" role="alert">
            {error}
          </div>
        )}

        <div className="memory-modal-body task-detail-scroll">
          {loading && !detail ? (
            <div className="memory-empty">正在读取完整任务报告…</div>
          ) : tab === "report" && detail ? (
            <div className="task-detail-sections">
              <section className="task-detail-box is-prompt">
                <div className="task-detail-box-label">任务完整描述 (Prompt)</div>
                <pre className="task-prompt-full">{detail.task.prompt}</pre>
                {detail.task.mandate && (
                  <div className="task-mandate-bar">
                    <strong>授权边界 (Mandate)：</strong>
                    <span>{detail.task.mandate}</span>
                  </div>
                )}
              </section>

              {detail.task.error && (
                <section className="task-detail-box is-err">
                  <div className="task-detail-box-label">异常 / 中断信息</div>
                  <pre className="task-prompt-full">{detail.task.error}</pre>
                </section>
              )}

              <section className="task-detail-box">
                <div className="task-detail-box-label">
                  执行结论与详细报告
                </div>
                <FormattedMarkdown content={detail.fullResponse} />
              </section>
            </div>
          ) : tab === "steps" && detail ? (
            <div className="lessons-feed">
              {detail.steps.length === 0 ? (
                <p className="memory-empty">该任务未调用外部终端命令或 MCP 工具。</p>
              ) : (
                detail.steps.map((st, idx) => (
                  <div key={st.id} className="lesson-row">
                    <div className="lesson-meta">
                      <span
                        className={`lesson-kind ${st.kind === "mcp" ? "kind-insight" : "kind-playbook"}`}
                      >
                        #{idx + 1} · {st.kind === "mcp" ? "MCP 工具调用" : "终端命令"}
                      </span>
                      <span>{st.status === "done" ? "已完成" : "执行中"}</span>
                    </div>
                    <code className="step-cmd-code">{st.title}</code>
                  </div>
                ))
              )}
            </div>
          ) : (
            <>
              <form
                className="memory-quick-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void loadRawLog(logKeyword);
                }}
              >
                <input
                  className="field-input"
                  placeholder="输入关键词过滤原始日志…"
                  value={logKeyword}
                  onChange={(e) => setLogKeyword(e.target.value)}
                />
                <button type="submit" className="btn btn-primary" disabled={loadingLog}>
                  <Icon name="search" size={14} />
                  检索
                </button>
              </form>
              <pre className="code-preview-box">
                {loadingLog
                  ? "正在加载原始日志…"
                  : rawLog
                    ? `# 共 ${rawLog.totalLines} 行，匹配 ${rawLog.matchedLines} 行\n` +
                      (rawLog.lines.join("\n") || "(无匹配日志行)")
                    : ""}
              </pre>
            </>
          )}
        </div>

        <footer className="memory-modal-footer">
          <span className="muted">
            {task?.logPath ? `日志路径: ${task.logPath}` : `任务 ID: ${taskId}`}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            {task?.worktreePath && task.status !== "running" && (
              <>
                {onInspectDiff && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onInspectDiff(task.id)}
                  >
                    <Icon name="branch" size={14} />
                    查看分支 Diff
                  </button>
                )}
                {task.mergedAt ? (
                  onRollbackMerge && (
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        await onRollbackMerge(task.id);
                        await fetchDetail();
                      }}
                    >
                      撤销合并
                    </button>
                  )
                ) : (
                  onMergeWorktree && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={async () => {
                        await onMergeWorktree(task.id);
                        await fetchDetail();
                      }}
                    >
                      <Icon name="check" size={14} />
                      合并到主目录
                    </button>
                  )
                )}
              </>
            )}
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
