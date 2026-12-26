import { useEffect, useState } from "react";
import type { ApprovalRequest } from "@agent-office/shared";
import { Icon } from "./Icon";
import { Button } from "./ui/button";

/** 剩余答复时间；到期后专员把问题记为待确认事项继续工作，不算驳回。 */
function ApprovalCountdown({ expiresAt }: { expiresAt?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  const deadline = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(deadline)) return null;
  const left = Math.max(0, deadline - now);
  const minutes = Math.floor(left / 60_000);
  const seconds = Math.floor((left % 60_000) / 1000);
  return (
    <em
      className="approval-card-countdown"
      title="超时未答复时，专员会把它列为待确认事项继续工作，不视为驳回"
    >
      {left > 0
        ? `剩余 ${minutes}:${String(seconds).padStart(2, "0")}`
        : "即将超时"}
    </em>
  );
}

interface Props {
  preview: boolean;
  roomName: string;
  previewMessage?: string;
  approvals: ApprovalRequest[];
  /** 批注由父组件持有，切换抽屉页签导致本组件卸载时不会丢失已输入内容。 */
  notes: Record<string, string>;
  onNoteChange: (approvalId: string, note: string) => void;
  onResolve: (approvalId: string, decision: "approved" | "rejected") => void;
}

/** 任务动态页顶部的待确认审批卡片；预览模式只展示一张禁用的示例卡。 */
export function ApprovalCards({
  preview,
  roomName,
  previewMessage,
  approvals,
  notes,
  onNoteChange,
  onResolve,
}: Props) {
  if (preview) {
    return (
      <section className="approval-banner">
        <div className="approval-card">
          <div className="approval-card-head">
            <Icon name="shield" size={15} />
            待确认审批
          </div>
          <div className="approval-card-desc">
            {previewMessage ?? `部署 ${roomName} 构建产物与对外发布变更`}
          </div>
          <div className="approval-card-actions">
            <Button
              type="button"
              size="sm"
              className="approval-btn-approve"
              disabled
            >
              批准
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="approval-btn-reject"
              disabled
            >
              驳回
            </Button>
          </div>
        </div>
      </section>
    );
  }
  if (approvals.length === 0) return null;
  return (
    <section className="approval-banner">
      {approvals.map((ap) => (
        <div key={ap.id} className="approval-card">
          <div className="approval-card-head">
            <Icon name="shield" size={15} />
            待确认审批
            <span title={ap.agentName}>{ap.agentName}</span>
            <ApprovalCountdown expiresAt={ap.expiresAt} />
          </div>
          <div className="approval-card-desc">{ap.question}</div>
          <input
            className="field-input"
            aria-label={`${ap.agentName}的审批批注`}
            placeholder="批注（可选）"
            value={notes[ap.id] ?? ""}
            onChange={(e) => onNoteChange(ap.id, e.target.value)}
          />
          <div className="approval-card-actions">
            <Button
              type="button"
              size="sm"
              className="approval-btn-approve"
              onClick={() => onResolve(ap.id, "approved")}
            >
              批准
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="approval-btn-reject"
              onClick={() => onResolve(ap.id, "rejected")}
            >
              驳回
            </Button>
          </div>
        </div>
      ))}
    </section>
  );
}
