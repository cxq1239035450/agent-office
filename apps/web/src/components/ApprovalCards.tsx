import type { ApprovalRequest } from "@agent-office/shared";
import { Icon } from "./Icon";
import { Button } from "./ui/button";

interface Props {
  preview: boolean;
  roomName: string;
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
            部署 {roomName} 构建产物与对外发布变更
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
