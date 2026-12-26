import { useState } from "react";
import type {
  ApprovalPolicy,
  CliProvider,
  LanAccessStatus,
  TaskRecord,
} from "@agent-office/shared";
import type { HealthResponse } from "../api/client";
import { ENGINE_IDS, ENGINE_LABELS } from "../engines";
import { approvalPolicyLabel } from "./ApprovalPolicyMenu";
import { Icon } from "./Icon";
import { PanelsTopLeft } from "lucide-react";
import { Button } from "./ui/button";
import { EngineDiagnostics, describeProbe } from "./EngineDiagnostics";
import "../styles/lanMobile.css";

export type OfficeView = "workbench" | "studio" | "building";

interface Props {
  view: OfficeView;
  connection: string;
  folderPath?: string;
  workspaceLabel?: string;
  approvalPolicy?: ApprovalPolicy;
  leftCollapsed: boolean;
  onToggleLeft: () => void;
  onViewChange: (view: OfficeView) => void;
  health: HealthResponse | null;
  healthFailed: boolean;
  onRefreshHealth: () => Promise<boolean>;
  tasks: TaskRecord[];
  /** 大楼视图下不属于任何单一工作区。 */
  previewUrl?: string;
  pendingApprovalCount: number;
  onOpenApprovals: () => void;
  preview: boolean;
  onTogglePreview: () => void;
  canOpenLibrary: boolean;
  onOpenLibrary: () => void;
  isLanClient: boolean;
  lanStatus: LanAccessStatus | null;
  onOpenLanModal: () => void;
  onEnterMobileView: () => void;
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
  connection,
  folderPath,
  workspaceLabel,
  approvalPolicy,
  leftCollapsed,
  onToggleLeft,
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
  isLanClient,
  lanStatus,
  onOpenLanModal,
  onEnterMobileView,
  rightCollapsed,
  onToggleRight,
}: Props) {
  const [diagnostic, setDiagnostic] = useState<CliProvider | null>(null);
  const lanActive = Boolean(!isLanClient && lanStatus?.enabled);
  const pairedCount = lanStatus?.devices.length ?? 0;
  return (
    <>
      <header className="studio-header">
        <div className="studio-brand">
          <button
            type="button"
            className="brand"
            title="Agent Office · 大楼总览"
            aria-label="Agent Office · 大楼总览"
            onClick={() => onViewChange("building")}
          >
            <svg
              width="23"
              height="23"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <path d="M12 1 22 6.5 12 12 2 6.5Z" fill="#a6d2ff" />
              <path d="M2 8.5 11 13.5V23L2 18Z" fill="#538ef1" />
              <path d="M22 8.5 13 13.5V23L22 18Z" fill="#78afff" />
              <path d="M12 5.5 16 7.7 12 10 8 7.7Z" fill="#23355b" />
            </svg>
            <strong>Agent Office</strong>
          </button>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            className="sidebar-toggle"
            aria-label={leftCollapsed ? "展开侧边栏" : "收起侧边栏"}
            aria-expanded={!leftCollapsed}
            onClick={onToggleLeft}
            title="切换工作区侧栏"
          >
            <Icon name="panel-left" size={16} />
          </Button>
        </div>
        <div className="header-view-switch" role="group" aria-label="视图切换">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={view === "workbench"}
            onClick={() => onViewChange("workbench")}
          >
            <PanelsTopLeft aria-hidden="true" />
            工作台
          </Button>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            aria-pressed={view === "studio"}
            onClick={() => onViewChange("studio")}
          >
            <Icon name="office" size={15} />
            2D 办公室
          </Button>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            aria-pressed={view === "building"}
            onClick={() => onViewChange("building")}
          >
            <Icon name="building" size={15} />
            大楼总览
          </Button>
        </div>

        <div className="header-actions">
          {view !== "building" && previewUrl && (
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
          {pendingApprovalCount > 0 && (
            <button
              className="btn studio-attention"
              aria-label={`待审批 ${pendingApprovalCount}`}
              onClick={onOpenApprovals}
            >
              <Icon name="shield" size={14} />
              <span>待审批</span> {pendingApprovalCount}
            </button>
          )}
          {isLanClient ? (
            <button
              type="button"
              className="btn btn-ghost studio-lan-btn"
              onClick={onEnterMobileView}
              aria-label="切换到掌上遥控界面"
              title="切换到掌上遥控界面"
            >
              <Icon name="smartphone" size={15} />
              <span>掌上遥控</span>
            </button>
          ) : (
            <button
              type="button"
              className={`btn ${lanActive ? "studio-lan-btn is-live" : "btn-ghost studio-lan-btn"}`}
              onClick={onOpenLanModal}
              disabled={preview}
              aria-label={
                lanActive
                  ? `手机局域网已开启，已连接 ${pairedCount} 台设备`
                  : "手机局域网连接"
              }
              title="用手机扫码连接局域网，远程控制成员终端与智能体"
            >
              <Icon name={lanActive ? "wifi" : "smartphone"} size={15} />
              <span>
                {lanActive
                  ? pairedCount > 0
                    ? `手机已连 ${pairedCount}`
                    : "局域网在线"
                  : "手机连接"}
              </span>
            </button>
          )}
          <button
            className="btn btn-ghost studio-preview-toggle"
            onClick={onTogglePreview}
            aria-pressed={preview}
            title="只读设计预览"
            aria-label={preview ? "退出预览" : "预览"}
          >
            <Icon name="preview" size={15} />
            <span>{preview ? "退出预览" : "预览"}</span>
          </button>
          <button
            className="btn btn-ghost library-toggle"
            aria-label="公共能力库"
            disabled={!canOpenLibrary}
            onClick={onOpenLibrary}
            title="管理工作区公共 Skill 库与外部 MCP 服务"
          >
            <Icon name="layers" size={15} />
            <span>公共能力库</span>
          </button>
          <button
            className="btn-icon"
            onClick={onToggleRight}
            aria-label={rightCollapsed ? "展开任务面板" : "收起任务面板"}
            aria-expanded={!rightCollapsed}
            title={rightCollapsed ? "展开任务面板" : "收起任务面板"}
          >
            <Icon name="panel-right" size={16} />
          </button>
        </div>
      </header>
      <footer className="office-statusbar">
        <span className="connection-status" role="status">
          <i
            className={
              preview
                ? "preview"
                : connection === "实时连接"
                  ? "online"
                  : "offline"
            }
          />
          {preview ? "只读预览" : connection}
        </span>
        {folderPath && (
          <span className="status-folder" title={folderPath}>
            <Icon name="folder" size={13} />{" "}
            <span>{workspaceLabel ?? folderPath}</span>
          </span>
        )}
        {!preview && approvalPolicy && (
          <span
            className={`status-policy-chip${approvalPolicy === "full_access" ? " is-full-access" : approvalPolicy === "ask" ? " is-ask" : ""}`}
            title={`当前工作区操作批准策略：${approvalPolicyLabel(approvalPolicy)}`}
          >
            <Icon name="shield" size={12} />
            <span>{approvalPolicyLabel(approvalPolicy)}</span>
          </span>
        )}
        {!preview && lanActive && lanStatus?.port && (
          <button
            type="button"
            className="status-lan-chip"
            onClick={onOpenLanModal}
            title="点击查看局域网二维码、配对码或断开远程设备"
            aria-label="管理手机局域网连接"
          >
            <Icon name="wifi" size={12} />
            <span>
              {lanStatus.addresses[0]?.ip
                ? `${lanStatus.addresses[0].ip}:${lanStatus.port}`
                : `LAN :${lanStatus.port}`}
            </span>
          </button>
        )}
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
        </div>
      </footer>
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
    </>
  );
}
