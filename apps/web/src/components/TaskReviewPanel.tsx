import type { TaskRecord, TaskReview } from "@agent-office/shared";
import "../styles/taskReview.css";

type ReviewTask = Pick<TaskRecord, "status" | "worktreePath" | "mergedAt" | "reviewOf" | "review">;
type ReviewStatus = TaskReview["status"];

const reviewLabels: Record<ReviewStatus, string> = {
  pending: "待复查",
  reviewing: "复查中",
  passed: "复查通过",
  changes_requested: "需要返工",
  blocked: "复查受阻",
  stale: "改动已变更",
  reworking: "返工中",
  superseded: "已有新版",
};

const checkLabels = { passed: "通过", failed: "失败", skipped: "跳过" };

export function reviewVerdict(review: TaskReview): ReviewStatus {
  // The server verifies task ownership, models and live content again when merging.
  if (review.status === "passed" && (!review.fingerprint || !review.reviewTaskId ||
      !review.evidence.length || review.issues.length || review.checks.some((check) => check.status === "failed"))) {
    return "blocked";
  }
  return review.status;
}

export function reviewStatus(task: ReviewTask) {
  if (task.reviewOf) return;
  if (task.review) return reviewVerdict(task.review);
  if (task.status === "completed" && task.worktreePath && !task.mergedAt) return "pending";
}

export function mergeBlockReason(task?: ReviewTask): string | undefined {
  if (!task) return "暂时无法确认复查结果，请刷新任务。";
  if (task.mergedAt) return "已合并至主目录";
  if (task.reviewOf) return "请在原任务中合并已复查的改动。";
  if (task.status !== "completed") return "任务执行完成并通过独立复查后才能合并。";
  if (!task.worktreePath) return "任务没有可合并的隔离分支。";
  const status = reviewStatus(task);
  if (status !== "passed") return reviewLabels[status ?? "pending"] + "，请在任务详情中查看独立复查。";
}

export function reviewTitle(review?: TaskReview) {
  const text = reviewLabels[review ? reviewVerdict(review) : "pending"];
  return review?.round ? "第 " + review.round + " 轮 · " + text : text;
}

export function ReviewBadge({ task, onOpen }: { task: ReviewTask; onOpen?: () => void }) {
  const status = reviewStatus(task);
  if (!status) return null;
  const text = reviewTitle(task.review);
  return onOpen ? (
    <button className="review-badge" type="button" data-review={status} onClick={onOpen} title="查看独立复查详情">
      {text}
    </button>
  ) : <span className="review-badge" data-review={status}>{text}</span>;
}

export function reviewReport(review: TaskReview) {
  return [
    "# 独立复查 · " + reviewTitle(review),
    [review.reviewerName, review.reviewerModel].filter(Boolean).join(" · "),
    ...review.issues.map((issue) => "问题：" + issue),
    ...review.checks.map((check) => check.name + "（" + checkLabels[check.status] + "）：" + check.evidence),
    ...review.evidence.map((entry) => "证据：" + entry),
  ].filter(Boolean).join("\n");
}

interface Props {
  task: TaskRecord;
  busy: boolean;
  onReview: () => void;
  onRework: () => void;
  onOpen: (id: string) => void;
}

export function TaskReviewPanel({ task, busy, onReview, onRework, onOpen }: Props) {
  const review = task.review;
  const status = reviewStatus(task);
  const sourceId = task.reviewOf ?? task.reworkOf;
  if (!status && !sourceId) return null;
  const canRequest = task.status === "completed" && task.worktreePath && !task.mergedAt;
  const needsRework = status === "changes_requested" && Boolean(review?.fingerprint);
  const retry = status === "blocked" || status === "stale" || status === "changes_requested";
  return (
    <section className="task-detail-box task-review" aria-label="独立复查">
      <div className="task-review-row">
        <strong>{task.reviewOf ? "复查任务" : task.reworkOf ? "返工与复查" : "独立复查"}</strong>
        <ReviewBadge task={task} />
        {sourceId && (
          <button type="button" className="btn btn-sm" onClick={() => onOpen(sourceId)}>查看原任务</button>
        )}
      </div>
      {status && (
        <>
          <div className="task-review-row muted">
            <span>执行：{task.agentName} · {task.model || "模型未记录"}</span>
            {review?.reviewerName && <span>复查：{review.reviewerName} · {review.reviewerModel || "模型未记录"}</span>}
            {review?.fingerprint && <code title={review.fingerprint}>版本 {review.fingerprint.slice(0, 10)}</code>}
          </div>
          {status === "pending" && <p>由另一位员工使用不同模型检查这次改动，通过后才能合并。</p>}
          {status === "blocked" && review?.status === "passed" && <p>复查依据不完整或仍有未通过项，请重新复查。</p>}
          {status === "stale" && <p>当前改动与已复查的版本不一致，请重新复查。</p>}
          {status === "superseded" && <p>此版本已被替换，请在返工任务中查看最新结论。</p>}
          {review && review.issues.length > 0 && (
            <div className="task-review-issues">
              <strong>发现的问题</strong>
              <ul>{review.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>
            </div>
          )}
          {review && review.checks.length > 0 && (
            <div>
              <strong>自动检查</strong>
              {review.checks.map((check, index) => (
                <div className="task-review-check" key={index}>
                  <span className="review-badge" data-review={check.status}>{checkLabels[check.status]}</span>
                  <span>{check.name} · {check.evidence}</span>
                </div>
              ))}
            </div>
          )}
          {review && review.evidence.length > 0 && (
            <div>
              <strong>复查证据</strong>
              <ul>{review.evidence.map((entry, index) => <li key={index}>{entry}</li>)}</ul>
            </div>
          )}
          <div className="task-review-row">
            {canRequest && needsRework && (
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onRework}>
                退回原员工返工
              </button>
            )}
            {canRequest && (status === "pending" || retry) && (
              <button type="button" className={needsRework ? "btn btn-sm" : "btn btn-primary btn-sm"} disabled={busy} onClick={onReview}>
                {status === "pending" ? "发起独立复查" : "重新复查"}
              </button>
            )}
            {review?.reviewTaskId && (
              <button type="button" className="btn btn-sm" onClick={() => onOpen(review.reviewTaskId!)}>查看复查任务</button>
            )}
            {review?.reworkTaskId && (
              <button type="button" className="btn btn-sm" onClick={() => onOpen(review.reworkTaskId!)}>查看返工任务</button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
