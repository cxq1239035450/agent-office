import type { AgentProfile, CliProvider } from "@agent-office/shared";
import { Character } from "../Character";
import { Icon } from "../Icon";
import { ENGINE_LABELS } from "../../engines";

interface Props {
  roomName: string;
  isCreateMode: boolean;
  /** 新专员模式下展示的目标工位编号。 */
  seatBadge: number;
  agent: AgentProfile | undefined;
  /** 当前草稿中的形象与姓名，使头像随未保存的编辑实时预览。 */
  sprite: string;
  name: string;
  provider: CliProvider;
  model: string;
  saving: boolean;
  onResetSession: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function WorkbenchHeader({
  roomName,
  isCreateMode,
  seatBadge,
  agent,
  sprite,
  name,
  provider,
  model,
  saving,
  onResetSession,
  onDelete,
  onClose,
}: Props) {
  return (
    <header className="memory-modal-header">
      {isCreateMode ? (
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Character id={sprite} label={name || "新专员"} size={44} />
          <div className="memory-modal-title-wrap">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <h2 id="agent-config-title">工位 #{seatBadge} · 入座新专员</h2>
              <span className="tl-meta-tag">{roomName}</span>
            </div>
            <div className="memory-folder-line">
              <span className="muted">
                选择角色形象、模型与岗位职责，确认后即刻入座办公区
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            minWidth: 0,
          }}
        >
          <Character id={sprite} label={name || agent?.name} size={44} />
          <div className="memory-modal-title-wrap">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <h2 id="agent-config-title">{agent?.name} · 成员工作台</h2>
              <span className="tl-meta-tag">
                {agent?.roleType === "lead" ? "工作室主管" : "专业专员"}
              </span>
            </div>
            <div className="memory-folder-line">
              <span className="muted">
                {ENGINE_LABELS[provider]} · {model.trim() || "默认模型"}
              </span>
            </div>
          </div>
        </div>
      )}

      <div className="memory-modal-head-actions">
        {!isCreateMode && agent && (
          <>
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={onResetSession}
              title="清空短期 CLI 会话 ID 提速，同时完整保留文件夹长期记忆"
            >
              <Icon name="refresh" size={13} />
              轻装重置会话
            </button>
            {agent.roleType !== "lead" && (
              <button
                type="button"
                className="btn btn-sm btn-danger-ghost"
                disabled={saving}
                onClick={onDelete}
              >
                <Icon name="trash" size={13} />
                移除
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="btn-icon"
          aria-label="关闭窗口"
          onClick={onClose}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>
  );
}
