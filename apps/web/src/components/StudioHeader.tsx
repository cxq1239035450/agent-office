import { useState } from "react";
import type { CliProvider, TaskRecord } from "@agent-office/shared";
import type { HealthResponse } from "../api/client";
import { ENGINE_IDS, ENGINE_LABELS } from "../engines";
import { Icon } from "./Icon";
import { EngineDiagnostics, describeProbe } from "./EngineDiagnostics";

export type OfficeView = "studio" | "building";

interface Props {
  view: OfficeView;
  onViewChange: (view: OfficeView) => void;
  health: HealthResponse | null;
  healthFailed: boolean;
  onRefreshHealth: () => Promise<boolean>;
  tasks: TaskRecord[];
  /** 仅在办公区视图展示，大楼视图下不属于任何单一工作区。 */
  previewUrl?: string;
  pendingApprovalCount: number;
  onOpenApprovals: () => void;
  preview: boolean;
  onTogglePreview: () => void;
  canOpenLibrary: boolean;
  onOpenLibrary: () => void;
  rightCollapsed: boolean;
  onToggleRight: () => void;
}

/** 桌面端走 IPC 交给系统浏览器打开，避免在沙箱窗口内导航离开应用。 */
function openExternalUrl(url: string) {
  if (window.agentOfficeDesktop?.openExternal) {
    void window.agentOfficeDesktop.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function StudioHeader({
  view,
  onViewChange,
  health,
  healthFailed,
  onRefreshHealth,
  tasks,
  previewUrl,
  pendingApprovalCount,
  onOpenApprovals,
  preview,
  onTogglePreview,
  canOpenLibrary,
  onOpenLibrary,
  rightCollapsed,
  onToggleRight,
}: Props) {
  const [diagnostic, setDiagnostic] = useState<CliProvider | null>(null);
  return (
    <header className="app-header studio-header">
      <a
        className="brand"
        href="#"
        onClick={(e) => {
          e.preventDefault();
          onViewChange("building");
        }}
      >
        <span className="brand-prism" aria-hidden="true">
          <svg width="26" height="26" viewBox="0 0 28 28" fill="none">
            <polygon
              points="14,2 25,8.5 25,19.5 14,26 3,19.5 3,8.5"
              fill="#4644CE"
            />
            <polygon points="14,2 25,8.5 14,15" fill="#6366F1" />
            <polygon points="3,8.5 14,2 14,15" fill="#818CF8" />
            <polygon
              points="14,7.5 20.5,19 7.5,19"
              fill="#FFFFFF"
              fillOpacity="0.92"
            />
            <polygon points="14,7.5 20.5,19 14,16.5" fill="#C7D2FE" />
          </svg>
        </span>
        <strong>Agent Office</strong>
      </a>
      <div className="header-engines" aria-label="引擎状态">
        {ENGINE_IDS.map((p) => {
          const state = describeProbe(p, health, healthFailed);
          return (
            <button
              key={p}
              type="button"
              className={`engine-chip ${state.tone}`}
              title={state.label + " · 查看引擎诊断"}
              aria-label={`${ENGINE_LABELS[p]} · ${state.label}，查看引擎诊断`}
              aria-haspopup="dialog"
              onClick={() => setDiagnostic(p)}
            >
              <i />
              {ENGINE_LABELS[p]}
            </button>
          );
        })}
        {view === "studio" && previewUrl && (
          <button
            type="button"
            className="preview-url-pill"
            onClick={() => openExternalUrl(previewUrl)}
            title={`点击打开关联预览站点：${previewUrl}`}
          >
            <Icon name="globe" size={13} />
            <span>{previewUrl.replace(/^https?:\/\//i, "")}</span>
          </button>
        )}
      </div>

      <button
        type="button"
        className="btn-icon compact-engine-diagnostics"
        aria-label="查看引擎诊断"
        aria-haspopup="dialog"
        onClick={() => setDiagnostic("codex")}
      >
        <Icon name="plug" size={16} />
      </button>
      {diagnostic && (
        <EngineDiagnostics
          provider={diagnostic}
          onSelect={setDiagnostic}
          onClose={() => setDiagnostic(null)}
          onRefresh={onRefreshHealth}
          tasks={tasks}
          health={health}
          healthFailed={healthFailed}
          preview={preview}
        />
      )}

      <div className="header-view-switch" role="group" aria-label="视图切换">
        <button
          type="button"
          aria-pressed={view === "studio"}
          onClick={() => onViewChange("studio")}
        >
          办公区视图
        </button>
        <button
          type="button"
          aria-pressed={view === "building"}
          onClick={() => onViewChange("building")}
        >
          大楼总览
        </button>
      </div>

      <div className="header-actions">
        {pendingApprovalCount > 0 && (
          <button className="btn studio-attention" onClick={onOpenApprovals}>
            <Icon name="shield" size={14} />
            待审批 {pendingApprovalCount}
          </button>
        )}
        <button
          className="btn btn-ghost studio-preview-toggle"
          onClick={onTogglePreview}
          aria-pressed={preview}
          title="只读设计预览"
        >
          {preview ? "退出预览" : "预览"}
        </button>
        <button
          className="btn btn-outline-pill"
          disabled={!canOpenLibrary}
          onClick={onOpenLibrary}
          title="管理工作区公共 Skill 库与外部 MCP 服务"
        >
          <span>公共能力库</span>
        </button>
        <button
          className="btn-icon"
          onClick={onToggleRight}
          aria-label={rightCollapsed ? "展开任务面板" : "收起任务面板"}
          title={rightCollapsed ? "展开任务面板" : "收起任务面板"}
        >
          <Icon name="panel-right" size={16} />
        </button>
      </div>
    </header>
  );
}
