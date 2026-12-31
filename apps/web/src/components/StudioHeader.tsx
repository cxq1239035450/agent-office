import { useState } from "react";
import type {
  ApprovalPolicy,
  CliProvider,
  LanAccessStatus,
  TaskRecord,
  EngineStates,
} from "@agent-office/shared";
import type { HealthResponse } from "../api/client";
import { ENGINE_IDS, ENGINE_LABELS } from "../engines";
import { approvalPolicyLabel } from "./ApprovalPolicyMenu";
import { Icon } from "./Icon";
import { ArrowLeft, PanelsTopLeft } from "lucide-react";
import { Button } from "./ui/button";
import { EngineDiagnostics, describeProbe } from "./EngineDiagnostics";
import "../styles/lanMobile.css";

export type OfficeView = "workbench" | "studio" | "building";

interface Props {
  view: OfficeView;
  connection: string;
  folderPath?: string;
  workspaceLabel?: string;
  goalTitle?: string;
  onExitGoal: () => void;
  approvalPolicy?: ApprovalPolicy;
  leftCollapsed: boolean;
  onToggleLeft: () => void;
  onViewChange: (view: OfficeView) => void;
  health: HealthResponse | null;
  healthFailed: boolean;
  engines?: EngineStates;
  onRefreshHealth: () => Promise<boolean>;
  tasks: TaskRecord[];
  preview: boolean;
  onTogglePreview: () => void;
  isLanClient: boolean;
  lanStatus: LanAccessStatus | null;
  onOpenLanModal: () => void;
  rightCollapsed: boolean;
  onToggleRight: () => void;
}

export function StudioHeader({
  view,
  connection,
  folderPath,
  workspaceLabel,
  goalTitle,
  onExitGoal,
  approvalPolicy,
  leftCollapsed,
  onToggleLeft,
  onViewChange,
  health,
  healthFailed,
  engines,
  onRefreshHealth,
  tasks,
  preview,
  onTogglePreview,
  isLanClient,
  lanStatus,
  onOpenLanModal,
  rightCollapsed,
  onToggleRight,
}: Props) {
  const [diagnostic, setDiagnostic] = useState<CliProvider | null>(null);
  const lanActive = Boolean(!isLanClient && lanStatus?.enabled);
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
        <div className="header-context">
          {goalTitle && (
            <>
              <button
                type="button"
                className="goal-back"
                onClick={onExitGoal}
                aria-label="返回全部对话"
                title="返回全部对话，开始其他目标"
              >
                <ArrowLeft size={15} aria-hidden="true" />
                <span>全部对话</span>
              </button>
              <strong className="goal-title" title={goalTitle}>
                {goalTitle}
              </strong>
            </>
          )}
        </div>
        <div className="header-actions" role="group" aria-label="工作台操作">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={view === "studio"}
            onClick={() =>
              onViewChange(view === "studio" ? "workbench" : "studio")
            }
          >
            {view === "studio" ? (
              <PanelsTopLeft aria-hidden="true" />
            ) : (
              <Icon name="office" size={15} />
            )}
            {view === "studio" ? "返回工作台" : "2D 办公室"}
          </Button>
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
            const live = engines?.[p];
            const cooling = Boolean(live?.coolingUntil);
            const load = live
              ? cooling
                ? "冷却中"
                : `${live.running} 运行${live.queued ? ` · ${live.queued} 排队` : ""}`
              : "";
            return (
              <button
                key={p}
                type="button"
                className={`engine-chip ${state.tone}`}
                title={`${state.label}${load ? ` · ${load}` : ""}${live?.reason ? ` · ${live.reason}` : ""} · 查看引擎诊断`}
                aria-label={`${ENGINE_LABELS[p]} · ${state.label}${load ? ` · ${load}` : ""}，查看引擎诊断`}
                aria-haspopup="dialog"
                onClick={() => setDiagnostic(p)}
              >
                <i />
                {ENGINE_LABELS[p]}
                {load && <small className="engine-load">{load}</small>}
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
