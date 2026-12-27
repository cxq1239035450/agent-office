import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  RoomConfig,
  TaskDetailResponse,
  TaskLogRecallResult,
  TaskRecord,
  TaskStatus,
} from "@agent-office/shared";
import { ChevronRight } from "lucide-react";
import { api, isAbortError } from "../api/client";
import { useOfficeStore } from "../store/officeStore";
import { InterruptedTask } from "./InterruptedTask";
import { Character } from "./Character";
import { FormattedMarkdown } from "./FormattedMarkdown";
import { intermediateMessages } from "./agentFeedbackModel";
import { Icon } from "./Icon";
import {
  mergeBlockReason,
  reviewReport,
  TaskReviewPanel,
} from "./TaskReviewPanel";
import {
  buildTaskLineage,
  extractTaskHandoff,
  hasStructuredDeliveryReport,
  type LineageDisplayNode,
} from "./taskLineageModel";
import {
  getSourceReview,
  isLeadCallback,
  reviewHandoff,
  taskGoal,
} from "./taskPresentation";
import { resolveSpriteKey } from "../game/pixelSprites";
import "../styles/memoryModal.css";

interface Props {
  room: RoomConfig;
  taskId: string;
  /** Bumped by the parent after task-changing actions or a reconnect. */
  refreshKey?: number;
  tasks: TaskRecord[];
  onConfigure: (agentId: string | null) => void;
  onOpen: (id: string) => void;
  onTasksChanged: () => void;
  onClose: () => void;
  onInspectDiff?: (taskId: string) => void;
  onMergeWorktree?: (taskId: string) => Promise<void>;
  onRollbackMerge?: (taskId: string) => Promise<void>;
}

type DetailTab = "report" | "messages" | "steps" | "rawlog";

/** Live events already announce progress; these only coalesce bursts and cover missed frames. */
const EVENT_REFRESH_DELAY_MS = 1200;
const FALLBACK_REFRESH_MS = 15_000;

const isActiveStatus = (status: TaskStatus | undefined) =>
  status === "running" || status === "queued" || status === "waiting_approval";

const STATUS_TEXT: Record<TaskStatus, string> = {
  queued: "排队中",
  running: "执行中",
  waiting_approval: "待人工确认",
  completed: "执行完成",
  failed: "失败",
  stalled: "超时中止",
  interrupted: "已中断",
  cancelled: "已取消",
};

const ROUTE_TEXT: Record<string, string> = {
  router: "主管统筹",
  delegated: "主管拆单",
  pass_through: "直通指令",
};

function lineageTone(status?: TaskStatus): string {
  if (status === "completed") return "is-completed";
  if (status === "running") return "is-running";
  if (status === "failed" || status === "stalled") return "is-failed";
  if (status === "waiting_approval" || status === "interrupted")
    return "is-warning";
  return "is-muted";
}

function LineageNodeCard({
  node,
  onOpen,
}: {
  node: LineageDisplayNode;
  onOpen: (id: string) => void;
}) {
  const isCurrent = node.relation === "current";
  const cls = `task-lineage-node${isCurrent ? " is-current" : ""}${node.attention ? " is-attention" : ""}`;
  const content = (
    <>
      <span className="task-lineage-node-head">
        <strong>{node.agentName}</strong>
        <span className="task-lineage-tag">{node.relationLabel}</span>
        <span className={`task-lineage-status ${lineageTone(node.status)}`}>
          {node.statusLabel}
        </span>
      </span>
      <span className="task-lineage-node-goal" title={node.goal}>
        {node.goal}
      </span>
      {Boolean(node.changedFilesCount && node.changedFilesCount > 0) && (
        <span className="task-lineage-tag">
          {node.changedFilesCount} 个文件改动
        </span>
      )}
      {Boolean(node.integratedFromCount && node.integratedFromCount > 0) && (
        <span className="task-lineage-tag">
          已集成 {node.integratedFromCount} 项上游改动
        </span>
      )}
    </>
  );
  if (isCurrent) {
    return (
      <div className={cls} aria-current="step">
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={cls}
      title={`跳转到 ${node.agentName} · ${node.goal}`}
      onClick={() => onOpen(node.id)}
    >
      {content}
    </button>
  );
}

export function TaskDetailModal({
  room,
  taskId,
  refreshKey = 0,
  tasks,
  onConfigure,
  onTasksChanged,
  onClose,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
  onOpen,
}: Props) {
  const currentTask = tasks.find((task) => task.id === taskId);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<DetailTab>("report");
  const [detail, setDetail] = useState<TaskDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);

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

  // A newer request (snapshot change, merge, review) supersedes any poll still in flight.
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
        const data = await api.getTaskDetail(
          room.id,
          taskId,
          controller.signal,
        );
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
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loading the task is the effect's purpose
    void fetchDetail();
    return () => detailAbort.current?.abort();
  }, [fetchDetail]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const latestTaskEventId = useOfficeStore(
    (s) =>
      s.recentEvents.find((e) => e.roomId === room.id && e.taskId === taskId)
        ?.id,
  );
  const reviewState = detail?.task.review?.status;
  // A completed branch can still be under review or being reworked.
  const taskActive =
    isActiveStatus(detail?.task.status) ||
    reviewState === "reviewing" ||
    reviewState === "reworking";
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
  }, [
    fetchDetail,
    latestTaskEventId,
    refreshKey,
    currentTask?.status,
    currentTask?.review?.updatedAt,
    currentTask?.mergedAt,
  ]);

  useEffect(() => {
    if (!taskActive || submitting) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void fetchDetail(true);
    }, FALLBACK_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [fetchDetail, taskActive, submitting]);

  const submitReview = async (
    kind: "review" | "rework" | "stopVerification",
  ) => {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      if (kind === "stopVerification") {
        if (detail) await api.stopAgent(room.id, detail.task.agentId, taskId);
      } else {
        const submit = kind === "review" ? api.reviewTask : api.reworkTask;
        await submit(room.id, taskId);
      }
      await fetchDetail();
    } catch (err) {
      await fetchDetail();
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
      onTasksChanged();
    }
  };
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

  const openRawLogTab = () => {
    setTab("rawlog");
    if (!rawLog && !loadingLog) void loadRawLog();
  };

  const task = detail?.task;
  const lineage = useMemo(
    () => (task ? buildTaskLineage(task, tasks, detail?.lineage) : null),
    [task, tasks, detail?.lineage],
  );
  const handoff = useMemo(
    () => (task ? extractTaskHandoff(task) : null),
    [task],
  );
  const deliveryReport = detail?.deliveryReport;
  const hasParsedDelivery = hasStructuredDeliveryReport(deliveryReport);
  const distinctReport =
    !hasParsedDelivery &&
    handoff?.report &&
    handoff.report.trim() !== (detail?.fullResponse ?? "").trim()
      ? handoff.report
      : undefined;
  const hasHandoffContext = Boolean(
    hasParsedDelivery ||
    (handoff &&
      (handoff.expectedFiles.length > 0 ||
        handoff.changedFiles.length > 0 ||
        handoff.integratedFrom.length > 0 ||
        handoff.verifyCommand ||
        handoff.handoffNotes ||
        distinctReport)),
  );
  const internal =
    task && (task.reviewOf || task.reworkOf || isLeadCallback(task));
  const sourceReview = task && getSourceReview(task, tasks);
  const source = sourceReview && tasks.find((t) => t.id === task?.reviewOf);
  const mergeReason = mergeBlockReason(task);
  const processMessages = detail
    ? intermediateMessages(detail.messages, detail.fullResponse)
    : [];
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
    const text = [
      "# 任务指令\n" + detail.task.prompt,
      distinctReport && "# 结构化交付报告\n" + distinctReport,
      "# 执行结果\n" + detail.fullResponse,
      detail.task.review && reviewReport(detail.task.review),
    ]
      .filter(Boolean)
      .join("\n\n");
    if (!navigator.clipboard?.writeText) {
      setError("复制失败，当前环境不支持剪贴板 API。");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("复制失败，请检查剪贴板权限。");
    }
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
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              minWidth: 0,
            }}
          >
            <Character
              id={spriteKey}
              label={task?.agentName ?? "成员"}
              size={42}
            />
            <div className="memory-modal-title-wrap">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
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
                    {task.reviewOf
                      ? "独立复查"
                      : task.reworkOf
                        ? "退回修复"
                        : isLeadCallback(task)
                          ? "汇总回执"
                          : (ROUTE_TEXT[task.routeMode] ?? task.routeMode)}
                  </span>
                )}
              </div>
              {task && (
                <div className="memory-folder-line">
                  {(task.model || task.reasoningEffort) && (
                    <span className="muted">
                      {task.model || "默认模型"}
                      {task.reasoningEffort &&
                        ` · 思考程度 ${task.reasoningEffort}`}
                    </span>
                  )}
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
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleCopyReport}
              >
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

        <div
          className="memory-subtabs"
          role="tablist"
          aria-label="任务详情视图"
        >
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
            aria-selected={tab === "messages"}
            onClick={() => setTab("messages")}
          >
            中间消息 ({processMessages.length})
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
            onClick={openRawLogTab}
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
              {detail.task.status === "interrupted" && (
                <InterruptedTask
                  task={detail.task}
                  onOpen={onOpen}
                  onChanged={() => {
                    onTasksChanged();
                    void fetchDetail(true);
                  }}
                />
              )}
              {lineage &&
                lineage.hasLinks &&
                (() => {
                  const stages: Array<{
                    key: string;
                    label: string;
                    nodes: LineageDisplayNode[];
                  }> = [];
                  if (lineage.origins.length > 0) {
                    stages.push({
                      key: "origins",
                      label: "上级 / 来源",
                      nodes: lineage.origins,
                    });
                  }
                  if (lineage.upstreams.length > 0) {
                    stages.push({
                      key: "upstreams",
                      label: "前置依赖",
                      nodes: lineage.upstreams,
                    });
                  }
                  stages.push({
                    key: "current",
                    label: "当前任务",
                    nodes: [lineage.current],
                  });
                  if (lineage.followUps.length > 0) {
                    stages.push({
                      key: "followups",
                      label: "后续传递",
                      nodes: lineage.followUps,
                    });
                  }
                  return (
                    <section
                      className="task-detail-box task-lineage-card"
                      aria-label="任务传递链路"
                    >
                      <div className="task-detail-box-label">任务传递链路</div>
                      <div className="task-lineage-flow">
                        {stages.map((stage, idx) => (
                          <Fragment key={stage.key}>
                            {idx > 0 && (
                              <ChevronRight
                                size={15}
                                className="task-lineage-arrow"
                                aria-hidden="true"
                              />
                            )}
                            <div className="task-lineage-stage">
                              <span className="task-lineage-stage-label">
                                {stage.label}
                              </span>
                              <div className="task-lineage-nodes">
                                {stage.nodes.map((node) => (
                                  <LineageNodeCard
                                    key={`${stage.key}:${node.id}`}
                                    node={node}
                                    onOpen={onOpen}
                                  />
                                ))}
                              </div>
                            </div>
                          </Fragment>
                        ))}
                      </div>
                    </section>
                  );
                })()}
              <TaskReviewPanel
                task={detail.task}
                busy={loading || submitting}
                requireVerification={room.projectEnvironment}
                onStopVerification={() => void submitReview("stopVerification")}
                onReview={() => void submitReview("review")}
                onRework={() => void submitReview("rework")}
                onOpen={onOpen}
                onConfigure={onConfigure}
              />
              <section className="task-detail-box is-prompt">
                <div className="task-detail-box-label">任务目标</div>
                <pre className="task-prompt-full">
                  {taskGoal(detail.task, tasks)}
                </pre>
                {internal && (
                  <details className="task-detail-original">
                    <summary>查看完整调度指令</summary>
                    <pre className="task-prompt-full">{detail.task.prompt}</pre>
                  </details>
                )}
                {detail.task.mandate && (
                  <div className="task-mandate-bar">
                    <strong>授权边界 (Mandate)：</strong>
                    <span>{detail.task.mandate}</span>
                  </div>
                )}
              </section>

              {hasHandoffContext && handoff && (
                <section
                  className="task-detail-box task-handoff-box"
                  aria-label="交接上下文与交付摘要"
                >
                  <div className="task-detail-box-label">
                    交接上下文与交付摘要
                  </div>
                  <div className="task-handoff-grid">
                    {handoff.integratedFrom.length > 0 && (
                      <div className="task-handoff-row">
                        <span className="muted">
                          已自动集成上游通过复查的改动（集成工作树基线）
                        </span>
                        <div className="task-handoff-chips">
                          {handoff.integratedFrom.map((upId) => {
                            const upTask = tasks.find((t) => t.id === upId);
                            const upNode = lineage?.upstreams.find(
                              (n) => n.id === upId,
                            );
                            const who = upTask?.agentName ?? upNode?.agentName;
                            return (
                              <button
                                key={upId}
                                type="button"
                                className="diff-file-pill"
                                onClick={() => onOpen(upId)}
                                title={`点击查看已集成的上游任务 ${upId}`}
                              >
                                <em>集成</em>
                                {who
                                  ? `${who} · #${upId.slice(0, 8)}`
                                  : `#${upId.slice(0, 8)}`}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {handoff.expectedFiles.length > 0 && (
                      <div className="task-handoff-row">
                        <span className="muted">目标文件范围</span>
                        <div className="task-handoff-chips">
                          {handoff.expectedFiles.map((file) => (
                            <span key={file} className="diff-file-pill">
                              {file}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {handoff.changedFiles.length > 0 && (
                      <div className="task-handoff-row">
                        <span className="muted">实际变更文件</span>
                        <div className="task-handoff-chips">
                          {handoff.changedFiles.map((file) => (
                            <span key={file.path} className="diff-file-pill">
                              <em>
                                {file.status === "??" ? "A" : file.status}
                              </em>
                              {file.path}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {handoff.verifyCommand && (
                      <div className="task-handoff-row">
                        <span className="muted">验证命令</span>
                        <code className="task-handoff-cmd">
                          {handoff.verifyCommand}
                        </code>
                      </div>
                    )}
                    {handoff.handoffNotes && (
                      <div className="task-handoff-row">
                        <span className="muted">交接备注</span>
                        <p className="task-prompt-full">
                          {handoff.handoffNotes}
                        </p>
                      </div>
                    )}
                    {hasParsedDelivery && deliveryReport && (
                      <div className="task-handoff-row">
                        <span className="muted">结构化交付报告</span>
                        <div className="task-handoff-list">
                          {deliveryReport.conclusion && (
                            <div className="task-handoff-section">
                              <strong>核心结论</strong>
                              <FormattedMarkdown
                                content={deliveryReport.conclusion}
                              />
                            </div>
                          )}
                          {deliveryReport.changes && (
                            <div className="task-handoff-section">
                              <strong>变更内容</strong>
                              <FormattedMarkdown
                                content={deliveryReport.changes}
                              />
                            </div>
                          )}
                          {deliveryReport.verification && (
                            <div className="task-handoff-section">
                              <strong>验证结果</strong>
                              <FormattedMarkdown
                                content={deliveryReport.verification}
                              />
                            </div>
                          )}
                          {deliveryReport.risks && (
                            <div className="task-handoff-section">
                              <strong>待决风险与后续</strong>
                              <FormattedMarkdown
                                content={deliveryReport.risks}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    {distinctReport && (
                      <div className="task-handoff-row">
                        <span className="muted">结构化交付报告</span>
                        <FormattedMarkdown content={distinctReport} />
                      </div>
                    )}
                  </div>
                </section>
              )}

              {detail.task.error && (
                <section className="task-detail-box is-err">
                  <div className="task-detail-box-label">异常 / 中断信息</div>
                  <pre className="task-prompt-full">{detail.task.error}</pre>
                </section>
              )}

              <section className="task-detail-box">
                <div className="task-detail-box-label">执行结论与详细报告</div>
                {detail.task.reviewOf ? (
                  <>
                    {source && sourceReview && (
                      <div className="task-review">
                        <strong>{reviewHandoff(source)}</strong>
                        {sourceReview.issues.length > 0 && (
                          <ul className="task-review-issues">
                            {sourceReview.issues.map((issue, index) => (
                              <li key={index}>{issue}</li>
                            ))}
                          </ul>
                        )}
                        {sourceReview.evidence.length > 0 && (
                          <div>
                            验证依据
                            <ul>
                              {sourceReview.evidence.map((line, index) => (
                                <li key={index}>{line}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                    {!sourceReview && <p>请在原任务中核对最新复查结论。</p>}
                    {detail.fullResponse && (
                      <details className="task-detail-original">
                        <summary>查看复查原文</summary>
                        <pre className="task-prompt-full">
                          {detail.fullResponse}
                        </pre>
                      </details>
                    )}
                  </>
                ) : (
                  <FormattedMarkdown content={detail.fullResponse} />
                )}
              </section>
            </div>
          ) : tab === "messages" && detail ? (
            <div className="task-detail-sections">
              {processMessages.length === 0 ? (
                <p className="memory-empty">
                  该任务在最终回复之前没有输出其他消息。
                </p>
              ) : (
                processMessages.map((msg, idx) => (
                  <section key={idx} className="task-detail-box">
                    <div className="task-detail-box-label">消息 #{idx + 1}</div>
                    <FormattedMarkdown content={msg} />
                  </section>
                ))
              )}
            </div>
          ) : tab === "steps" && detail ? (
            <div className="lessons-feed">
              {detail.steps.length === 0 ? (
                <p className="memory-empty">
                  该任务未调用外部终端命令或 MCP 工具。
                </p>
              ) : (
                detail.steps.map((st, idx) => (
                  <div key={st.id} className="lesson-row">
                    <div className="lesson-meta">
                      <span
                        className={`lesson-kind ${st.kind === "mcp" ? "kind-insight" : "kind-playbook"}`}
                      >
                        #{idx + 1} ·{" "}
                        {st.kind === "mcp" ? "MCP 工具调用" : "终端命令"}
                      </span>
                      <span>
                        {st.status === "done"
                          ? "已完成"
                          : st.status === "failed"
                            ? "失败"
                            : "执行中"}
                      </span>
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
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={loadingLog}
                >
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
          <div className="task-review-row">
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
                {task.mergedAt
                  ? onRollbackMerge && (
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
                  : onMergeWorktree && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={Boolean(mergeReason) || loading || submitting}
                        title={mergeReason}
                        onClick={async () => {
                          await onMergeWorktree(task.id);
                          await fetchDetail();
                        }}
                      >
                        <Icon name="check" size={14} />
                        合并到主目录
                      </button>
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
