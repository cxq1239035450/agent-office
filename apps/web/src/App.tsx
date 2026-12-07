import { useOfficeConnection } from "./hooks/useOfficeConnection";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  FileContentPreview,
  QuickPromptPreset,
  WorktreeDiffResult,
} from "@agent-office/shared";
import { api } from "./api/client";
import {
  AgentConfigModal,
  type AgentWorkbenchTab,
} from "./components/AgentConfigModal";
import { CodePreviewModal } from "./components/CodePreviewModal";
import { CreateRoomDialog } from "./components/CreateRoomDialog";
import { FilesLogsTab } from "./components/FilesLogsTab";
import { FloatingCommandDock } from "./components/FloatingCommandDock";
import { WorkflowPanel } from "./components/WorkflowPanel";
import { AgentFeedbackPanel } from "./components/AgentFeedbackPanel";
import { ENGINE_IDS, ENGINE_LABELS } from "./engines";
import { TaskDetailModal } from "./components/TaskDetailModal";
import { AbilityCenter, type CapabilityPage } from "./components/AbilityCenter";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { StudioScene } from "./components/StudioScene";
import { StudioTaskPanel } from "./components/StudioTaskPanel";
import "./styles/studioHome.css";
import { Building } from "./components/Building";
import { Character } from "./components/Character";
import { Icon } from "./components/Icon";
import { PREVIEW_ROOMS } from "./game/preview";
import { useOfficeStore } from "./store/officeStore";

type TabKey = "overview" | "feedback" | "workflows" | "files";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function readPersistedBool(key: string, fallback = false): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

export function App() {
  const rooms = useOfficeStore((state) => state.rooms);
  const selectedRoomId = useOfficeStore((state) => state.selectedRoomId);
  const selectedAgentId = useOfficeStore((state) => state.selectedAgentId);
  const agentStates = useOfficeStore((state) => state.agentStates);
  const recentEvents = useOfficeStore((state) => state.recentEvents);
  const upsertRoom = useOfficeStore((state) => state.upsertRoom);
  const removeRoomLocal = useOfficeStore((state) => state.removeRoomLocal);
  const selectRoom = useOfficeStore((state) => state.selectRoom);
  const selectAgent = useOfficeStore((state) => state.selectAgent);

  const [leftCollapsed, setLeftCollapsed] = useState(() =>
    readPersistedBool("agent_office_left_collapsed", false),
  );
  const [rightCollapsed, setRightCollapsed] = useState(
    () =>
      window.matchMedia("(max-width: 1100px)").matches ||
      readPersistedBool("agent_office_right_collapsed", false),
  );

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 1100px)");
    const collapse = () => {
      if (compact.matches) setRightCollapsed(true);
    };
    compact.addEventListener("change", collapse);
    return () => compact.removeEventListener("change", collapse);
  }, []);

  const [error, setError] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [tab, setTab] = useState<TabKey>("overview");
  const [capabilityPage, setCapabilityPage] = useState<CapabilityPage | null>(
    null,
  );
  const [view, setView] = useState<"studio" | "building">("studio");

  const [taskRevision, setTaskRevision] = useState(0);
  const {
    snapshot,
    health,
    healthFailed,
    connection,
    tasksError,
    tasksLoading,
  } = useOfficeConnection(taskRevision);
  const tasks = snapshot?.tasks ?? [];
  const approvals = snapshot?.approvals ?? [];
  const [zoom, setZoom] = useState(1);
  const [preview, setPreview] = useState(false);
  const [previewRoom, setPreviewRoom] = useState("preview-3");
  const [previewAgent, setPreviewAgent] = useState<string | null>(null);
  const [runs, setRuns] = useState<Record<string, boolean>>({});
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [showOutput, setShowOutput] = useState(false);
  const [draftResetTick, setDraftResetTick] = useState(0);
  const draftDirtyRef = useRef(false);

  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>(
    {},
  );
  const [workbenchModal, setWorkbenchModal] = useState<{
    agentId: string | null;
    seatNumber?: number;
    tab?: AgentWorkbenchTab;
  } | null>(null);
  const [returnToWorkbenchAgentId, setReturnToWorkbenchAgentId] = useState<
    string | null
  >(null);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const [fileModal, setFileModal] = useState<{
    path: string;
    preview: FileContentPreview | null;
    loading: boolean;
    error?: string;
  } | null>(null);
  const [diffModal, setDiffModal] = useState<{
    taskId: string;
    diff: WorktreeDiffResult | null;
    loading: boolean;
    merged?: boolean;
    error?: string;
  } | null>(null);

  const toggleLeft = () =>
    setLeftCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("agent_office_left_collapsed", next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });

  const toggleRight = (forceOpen?: boolean) =>
    setRightCollapsed((prev) => {
      const next = forceOpen !== undefined ? !forceOpen : !prev;
      try {
        localStorage.setItem("agent_office_right_collapsed", next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });

  const visibleRooms = preview ? PREVIEW_ROOMS : rooms;
  const roomId = preview ? previewRoom : selectedRoomId;
  const agentId = preview ? previewAgent : selectedAgentId;
  const selectedRoom = visibleRooms.find((r) => r.id === roomId) ?? null;
  const lead = selectedRoom?.agents.find(
    (a) => a.id === selectedRoom.leadAgentId,
  );
  const selectedMember = selectedRoom?.agents.find((a) => a.id === agentId);
  const isBuildingBroadcast = view === "building";
  const dockAgent = selectedMember ?? lead;
  const isPassThrough =
    !isBuildingBroadcast &&
    Boolean(dockAgent && lead && dockAgent.id !== lead.id);
  const runKey = isBuildingBroadcast
    ? "building:broadcast"
    : selectedRoom && dockAgent
      ? `${selectedRoom.id}:${dockAgent.id}`
      : "";
  const dockRuntime =
    !isBuildingBroadcast && runKey ? agentStates[runKey] : undefined;
  const running =
    !!runs[runKey] ||
    Boolean(
      !preview &&
        !isBuildingBroadcast &&
        dockRuntime &&
        dockRuntime.status !== "idle" &&
        dockRuntime.status !== "error",
    );
  const output = outputs[runKey];
  const canShowDock = isBuildingBroadcast
    ? visibleRooms.length > 0
    : Boolean(selectedRoom);
  const events = preview ? [] : recentEvents.filter((e) => e.roomId === roomId);

  useEffect(() => {
    setShowOutput(false);
  }, [roomId]);

  const openInspectorTab = (targetTab: TabKey) => {
    setTab(targetTab);
    if (rightCollapsed) toggleRight(true);
  };

  const chooseRoom = (id: string, enterStudio = view === "studio") => {
    if (
      id !== roomId &&
      draftDirtyRef.current &&
      !window.confirm("切换工作区会放弃当前未发送的内容，继续？")
    )
      return false;
    if (id !== roomId) {
      draftDirtyRef.current = false;
      setDraftResetTick((v) => v + 1);
      setShowOutput(false);
      if (preview) {
        setPreviewRoom(id);
        setPreviewAgent(null);
      } else selectRoom(id);
    }
    if (enterStudio) setView("studio");
    setTab("overview");
    return true;
  };

  const chooseAgent = (id: string, member: string) => {
    if (
      (id !== roomId || member !== dockAgent?.id) &&
      draftDirtyRef.current &&
      !window.confirm("切换沟通对象会放弃当前未发送的内容，继续？")
    )
      return false;
    if (id !== roomId || member !== dockAgent?.id) {
      draftDirtyRef.current = false;
      setDraftResetTick((v) => v + 1);
      setShowOutput(false);
    }
    if (preview) {
      setPreviewRoom(id);
      setPreviewAgent(member);
    } else selectAgent(id, member);
    setView("studio");
    setTab((current) => (current === "feedback" ? current : "overview"));
    return true;
  };

  const refreshRoom = useCallback(async () => {
    if (selectedRoomId) upsertRoom(await api.getRoom(selectedRoomId));
  }, [selectedRoomId, upsertRoom]);

  async function handleResolveApproval(
    approvalId: string,
    decision: "approved" | "rejected",
  ) {
    if (!selectedRoomId) return;
    try {
      await api.resolveApproval(
        selectedRoomId,
        approvalId,
        decision,
        approvalNotes[approvalId]?.trim() || undefined,
      );
      setTaskRevision((v) => v + 1);
    } catch (e) {
      setError(`处理审批失败：${message(e)}`);
    }
  }

  function openExternalUrl(url: string) {
    if (window.agentOfficeDesktop?.openExternal) {
      void window.agentOfficeDesktop.openExternal(url);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  async function handleOpenFilePreview(filePath: string) {
    if (!selectedRoom) return;
    setFileModal({ path: filePath, preview: null, loading: true });
    try {
      const data = await api.readFileContent(selectedRoom.id, filePath);
      setFileModal({ path: filePath, preview: data, loading: false });
    } catch (e) {
      setFileModal({
        path: filePath,
        preview: null,
        loading: false,
        error: message(e),
      });
    }
  }

  async function handleInspectDiff(taskId: string) {
    if (!selectedRoom) return;
    const taskObj = tasks.find((t) => t.id === taskId);
    setDiffModal({
      taskId,
      diff: null,
      loading: true,
      merged: Boolean(taskObj?.mergedAt),
    });
    try {
      const diff = await api.getTaskWorktreeDiff(selectedRoom.id, taskId);
      setDiffModal({
        taskId,
        diff,
        loading: false,
        merged: Boolean(taskObj?.mergedAt),
      });
    } catch (e) {
      setDiffModal({
        taskId,
        diff: null,
        loading: false,
        error: message(e),
      });
    }
  }

  async function handleMergeWorktree(taskId: string) {
    if (!selectedRoom) return;
    try {
      const res = await api.mergeTaskWorktree(selectedRoom.id, taskId);
      setTaskRevision((v) => v + 1);
      if (!res.merged && res.conflicts?.length) {
        setError(res.message);
        return;
      }
      if (diffModal?.taskId === taskId) {
        setDiffModal((prev) =>
          prev ? { ...prev, merged: res.merged } : null,
        );
      }
      if (runKey) {
        setOutputs((v) => ({
          ...v,
          [runKey]: `${res.message}\n${res.appliedFiles.slice(0, 8).join("\n")}`,
        }));
        setShowOutput(true);
      }
    } catch (e) {
      setError(`合并失败：${message(e)}`);
    }
  }

  async function handleRollbackMerge(taskId: string) {
    if (!selectedRoom) return;
    try {
      const res = await api.rollbackTaskWorktree(selectedRoom.id, taskId);
      setTaskRevision((v) => v + 1);
      if (!res.rolledBack) {
        setError(res.message);
        return;
      }
      if (runKey) {
        setOutputs((v) => ({
          ...v,
          [runKey]: `${res.message}\n${res.restoredFiles.slice(0, 8).join("\n")}`,
        }));
        setShowOutput(true);
      }
    } catch (e) {
      setError(`撤销合并失败：${message(e)}`);
    }
  }

  async function handleResetDockSession() {
    if (!selectedRoom || !dockAgent || preview) return;
    try {
      await api.resetAgentSession(selectedRoom.id, dockAgent.id);
      if (runKey) {
        setOutputs((v) => ({
          ...v,
          [runKey]: `已重置 ${dockAgent.name} 的短期 CLI 会话，文件夹内的长期记忆与 SOP 完整保留。`,
        }));
        setShowOutput(true);
      }
    } catch (e) {
      setError(`重置会话失败：${message(e)}`);
    }
  }

  async function handleSaveQuickPrompt(promptText: string) {
    if (!selectedRoom || !dockAgent || !promptText.trim()) return;
    const trimmed = promptText.trim();
    const label = window.prompt(
      "为当前指令设置快捷按钮名称：",
      trimmed.slice(0, 14),
    );
    if (!label?.trim()) return;
    const nextList: QuickPromptPreset[] = [
      ...(selectedRoom.quickPrompts ?? []),
      {
        id: `custom-${Date.now()}`,
        label: label.trim(),
        prompt: trimmed,
        target: dockAgent.roleType === "lead" ? "lead" : dockAgent.id,
      },
    ];
    try {
      const updated = await api.updateRoom(selectedRoom.id, {
        quickPrompts: nextList,
      });
      upsertRoom(updated);
    } catch (e) {
      setError(`保存快捷指令失败：${message(e)}`);
    }
  }

  async function removeRoom(id: string) {
    if (!window.confirm("从大楼移除此工作区？本地工作文件会保留。")) return;
    try {
      await api.removeRoom(id);
      removeRoomLocal(id);
      setTab("overview");
    } catch (e) {
      setError(message(e));
    }
  }

  async function handleSubmitPrompt(text: string) {
    if (preview || !text) return;

    if (isBuildingBroadcast) {
      if (visibleRooms.length === 0) return;
      const key = "building:broadcast";
      setRuns((v) => ({ ...v, [key]: true }));
      setShowOutput(true);
      try {
        const res = await api.broadcastToAllLeads({ prompt: text });
        setTaskRevision((value) => value + 1);
        const lines = res.results.map((r) =>
          r.ok
            ? `• ${r.roomName}（${r.leadName}）→ 任务 ${r.task.id}`
            : `• ${r.roomName} → 失败：${r.error}`,
        );
        setOutputs((v) => ({
          ...v,
          [key]: `已向大楼 ${res.dispatchedCount}/${res.totalRooms} 位楼层主管同步派发：\n${lines.join("\n")}`,
        }));
      } catch (e) {
        setOutputs((v) => ({ ...v, [key]: `群发失败：${message(e)}` }));
      } finally {
        setRuns((v) => ({ ...v, [key]: false }));
      }
      return;
    }

    if (!selectedRoom || !dockAgent) return;
    const key = runKey;
    setRuns((v) => ({ ...v, [key]: true }));
    setShowOutput(true);
    try {
      const { task } = await api.dispatchTask(selectedRoom.id, dockAgent.id, {
        prompt: text,
        routeMode: isPassThrough ? "pass_through" : "router",
        isolateWorktree: isPassThrough,
        async: true,
      });
      setTaskRevision((value) => value + 1);
      const wtLine = task.worktreeBranch
        ? `\n分支: ${task.worktreeBranch}`
        : "";
      setOutputs((v) => ({
        ...v,
        [key]: `已发送给 ${dockAgent.name}\n任务: ${task.id}${wtLine}`,
      }));
    } catch (e) {
      setOutputs((v) => ({ ...v, [key]: `派发失败：${message(e)}` }));
    } finally {
      setRuns((v) => ({ ...v, [key]: false }));
    }
  }

  const shellClass = [
    "office-shell studio-home",
    leftCollapsed ? "left-collapsed" : "",
    rightCollapsed ? "right-collapsed" : "",
    tab === "feedback" && selectedRoom && !preview ? "inspector-wide" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const pendingApprovals = approvals.filter(
    (approval) => approval.roomId === roomId,
  );
  const visibleTasks = tasks
    .filter((t) => t.roomId === roomId)
    .slice()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const activeRoomTasks = visibleTasks.filter(
    (t) =>
      t.status === "running" ||
      t.status === "queued" ||
      t.status === "waiting_approval",
  );
  const activeWorkerTasks = activeRoomTasks.filter(
    (t) => selectedRoom && t.agentId !== selectedRoom.leadAgentId,
  );
  const startCreate = () => {
    if (
      draftDirtyRef.current &&
      !window.confirm("创建并进入新工作区会放弃当前未发送的内容，继续？")
    )
      return;
    setError("");
    setShowCreate(true);
  };
  const togglePreview = () => {
    if (
      draftDirtyRef.current &&
      !window.confirm("切换预览会放弃当前未发送的内容，继续？")
    )
      return;
    draftDirtyRef.current = false;
    setDraftResetTick((v) => v + 1);
    setShowOutput(false);
    setPreview((value) => !value);
    setView("studio");
    setTab("overview");
  };

  const defaultQuickPrompts: QuickPromptPreset[] =
    dockAgent?.roleType === "lead"
      ? [
          {
            id: "def-audit",
            label: "🚀 拆解需求并行派单",
            target: "lead",
            prompt:
              "请先结合项目现状拆解可并行的子任务，通过 delegate_task 分配给对应专员执行，并在完成后汇总验收结论与关键架构认知。",
          },
          {
            id: "def-distill",
            label: "🧠 沉淀团队长期记忆",
            target: "lead",
            prompt:
              "请梳理当前工作区的核心目录架构、关键脚本命令与注意事项，通过 record_memory 更新到 shared.md 公共记忆，并优化一条你的 playbook.md 派单准则。",
          },
        ]
      : [
          {
            id: "def-worker-audit",
            label: "🔍 模块现状审查与建议",
            target: "worker",
            prompt:
              "请结合你挂载的 Skills 与长期记忆，检查本项目中与你职责相关的核心实现，列出优先级改进建议。",
          },
          {
            id: "def-worker-mem",
            label: "🧠 总结经验写入个人记忆",
            target: "worker",
            prompt:
              "请将你在本项目中探明的关键路径、验证步骤与避坑要点通过 record_memory / evolve_playbook 写入你的专属长期记忆文件夹。",
          },
        ];

  const availableQuickPrompts = (
    selectedRoom?.quickPrompts?.length
      ? selectedRoom.quickPrompts
      : defaultQuickPrompts
  ).filter(
    (item) =>
      !item.target ||
      item.target === "all" ||
      item.target === dockAgent?.id ||
      item.target === dockAgent?.roleType,
  );

  return (
    <div className={shellClass}>
      {workbenchModal && selectedRoom && !preview && (
        <AgentConfigModal
          room={selectedRoom}
          initialAgentId={workbenchModal.agentId}
          initialSeatNumber={workbenchModal.seatNumber}
          initialTab={workbenchModal.tab}
          onClose={() => setWorkbenchModal(null)}
          onRefreshRoom={refreshRoom}
          onSelectCreatedAgent={(createdId) =>
            selectAgent(selectedRoom.id, createdId)
          }
          onOpenGlobalLibrary={(p, returnAgentId) => {
            setWorkbenchModal(null);
            setReturnToWorkbenchAgentId(returnAgentId);
            setCapabilityPage(p);
          }}
        />
      )}
      {detailTaskId && selectedRoom && !preview && (
        <TaskDetailModal
          room={selectedRoom}
          taskId={detailTaskId}
          onClose={() => setDetailTaskId(null)}
          onInspectDiff={handleInspectDiff}
          onMergeWorktree={handleMergeWorktree}
          onRollbackMerge={handleRollbackMerge}
        />
      )}
      {fileModal && (
        <CodePreviewModal
          mode="file"
          title={`文件预览 · ${fileModal.path.split("/").pop() ?? fileModal.path}`}
          preview={fileModal.preview}
          loading={fileModal.loading}
          error={fileModal.error}
          onClose={() => setFileModal(null)}
        />
      )}
      {diffModal && (
        <CodePreviewModal
          mode="diff"
          title={`隔离分支变更预览 (${diffModal.taskId.slice(0, 8)})`}
          diff={diffModal.diff}
          loading={diffModal.loading}
          merged={diffModal.merged}
          error={diffModal.error}
          onMerge={() => handleMergeWorktree(diffModal.taskId)}
          onClose={() => setDiffModal(null)}
        />
      )}
      {capabilityPage && selectedRoom && !preview && (
        <AbilityCenter
          key={selectedRoom.id}
          room={selectedRoom}
          initialPage={capabilityPage}
          returnLabel={
            returnToWorkbenchAgentId ? "返回成员工作台" : "返回工作室"
          }
          onClose={() => {
            setCapabilityPage(null);
            if (returnToWorkbenchAgentId) {
              const targetId = returnToWorkbenchAgentId;
              setReturnToWorkbenchAgentId(null);
              setWorkbenchModal({ agentId: targetId, tab: "abilities" });
            }
          }}
          onRefresh={refreshRoom}
          onOpenMember={(id) => {
            setCapabilityPage(null);
            setReturnToWorkbenchAgentId(null);
            setWorkbenchModal({ agentId: id, tab: "abilities" });
          }}
        />
      )}
      <header className="app-header studio-header">
        <a
          className="brand"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            setView("building");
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
            const ok = !healthFailed && !!health?.providers[p]?.available;
            return (
              <span
                key={p}
                className={`engine-chip ${ok ? "is-ready" : "is-off"}`}
                title={
                  health?.providers[p]?.reason ?? health?.providers[p]?.version ??
                  (ok ? "引擎已就绪" : "引擎未连接")
                }
              >
                <i />
                {ENGINE_LABELS[p]}
              </span>
            );
          })}
          {view === "studio" && selectedRoom?.previewUrl && (
            <button
              type="button"
              className="preview-url-pill"
              onClick={() => openExternalUrl(selectedRoom.previewUrl!)}
              title={`点击打开关联预览站点：${selectedRoom.previewUrl}`}
            >
              <Icon name="globe" size={13} />
              <span>
                {selectedRoom.previewUrl.replace(/^https?:\/\//i, "")}
              </span>
            </button>
          )}
        </div>

        <div className="header-view-switch" role="group" aria-label="视图切换">
          <button
            type="button"
            aria-pressed={view === "studio"}
            onClick={() => setView("studio")}
          >
            办公区视图
          </button>
          <button
            type="button"
            aria-pressed={view === "building"}
            onClick={() => setView("building")}
          >
            大楼总览
          </button>
        </div>

        <div className="header-actions">
          {pendingApprovals.length > 0 && (
            <button
              className="btn studio-attention"
              onClick={() => openInspectorTab("overview")}
            >
              <Icon name="shield" size={14} />
              待审批 {pendingApprovals.length}
            </button>
          )}
          <button
            className="btn btn-ghost studio-preview-toggle"
            onClick={togglePreview}
            aria-pressed={preview}
            title="只读设计预览"
          >
            {preview ? "退出预览" : "预览"}
          </button>
          <button
            className="btn btn-outline-pill"
            disabled={!selectedRoom || preview}
            onClick={() => {
              setReturnToWorkbenchAgentId(null);
              setCapabilityPage("skills");
            }}
            title="管理工作区公共 Skill 库与外部 MCP 服务"
          >
            <span>公共能力库</span>
          </button>
          <button
            className="btn-icon"
            onClick={() => toggleRight()}
            aria-label={rightCollapsed ? "展开任务面板" : "收起任务面板"}
            title={rightCollapsed ? "展开任务面板" : "收起任务面板"}
          >
            <Icon name="panel-right" size={16} />
          </button>
        </div>
      </header>

      <WorkspaceSidebar
        rooms={visibleRooms}
        selectedRoom={selectedRoom}
        preview={preview}
        collapsed={leftCollapsed}
        onToggle={toggleLeft}
        onRoom={(id) => chooseRoom(id)}
        onCreate={startCreate}
      />

      <main className="studio-main">
        {tasksError && !showCreate && (
          <div className="error-banner" role="alert">
            <span>{tasksError}</span>
            <button type="button" onClick={() => setTaskRevision((v) => v + 1)}>
              重新加载
            </button>
          </div>
        )}
        {error && !showCreate && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button aria-label="关闭错误提示" onClick={() => setError("")}>
              <Icon name="close" />
            </button>
          </div>
        )}
        <div className="studio-stage-canvas">
          {view === "building" ? (
            <section className="studio-building-stage">
              <div className="studio-building-tools">
                <div className="zoom-controls">
                  <button
                    aria-label="缩小大楼"
                    disabled={zoom <= 0.7}
                    onClick={() =>
                      setZoom((n) => Math.max(0.7, +(n - 0.1).toFixed(1)))
                    }
                  >
                    −
                  </button>
                  <button aria-label="重置缩放" onClick={() => setZoom(1)}>
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    aria-label="放大大楼"
                    disabled={zoom >= 1.4}
                    onClick={() =>
                      setZoom((n) => Math.min(1.4, +(n + 0.1).toFixed(1)))
                    }
                  >
                    +
                  </button>
                </div>
              </div>
              <Building
                rooms={visibleRooms}
                states={agentStates}
                selectedRoomId={roomId}
                selectedAgentId={agentId}
                zoom={zoom}
                preview={preview}
                onRoom={(id) => chooseRoom(id, false)}
                onEnter={(id) => {
                  chooseRoom(id, true);
                }}
                onAgent={chooseAgent}
                onConfigureAgent={
                  preview
                    ? undefined
                    : (rId, aId) => {
                        if (chooseAgent(rId, aId)) {
                          setWorkbenchModal({ agentId: aId, tab: "profile" });
                        }
                      }
                }
                onCreate={startCreate}
              />
            </section>
          ) : selectedRoom ? (
            <StudioScene
              room={selectedRoom}
              states={agentStates}
              activeTasks={activeRoomTasks}
              selectedAgentId={agentId}
              preview={preview}
              onAgent={(id) => chooseAgent(selectedRoom.id, id)}
              onConfigureAgent={
                preview
                  ? undefined
                  : (id) => {
                      if (chooseAgent(selectedRoom.id, id)) {
                        setWorkbenchModal({ agentId: id, tab: "profile" });
                      }
                    }
              }
              onEmptySeat={
                preview
                  ? undefined
                  : (seatNo) =>
                      setWorkbenchModal({
                        agentId: null,
                        seatNumber: seatNo,
                      })
              }
            />
          ) : (
            <section className="studio-welcome">
              <Character id="lead" size={96} />
              <h2>从一个本地文件夹开始</h2>
              <p className="studio-welcome-sub">
                创建一个工作区，为你的项目配置专属主管与专员团队
              </p>
              <div className="studio-welcome-actions">
                <button className="btn btn-emerald" onClick={startCreate}>
                  <Icon name="plus" />
                  新建工作区
                </button>
                <button className="btn" onClick={togglePreview}>
                  查看示例团队
                </button>
              </div>
            </section>
          )}
        </div>

        {canShowDock && (
          <FloatingCommandDock
            preview={preview}
            isBuildingBroadcast={isBuildingBroadcast}
            visibleRoomsCount={visibleRooms.length}
            selectedRoom={selectedRoom}
            dockAgent={dockAgent}
            isPassThrough={isPassThrough}
            dockRuntime={dockRuntime}
            agentStates={agentStates}
            activeWorkerTasks={activeWorkerTasks}
            connection={connection}
            health={health}
            healthFailed={healthFailed}
            running={running}
            output={output}
            showOutput={showOutput}
            onToggleOutput={(next) =>
              setShowOutput((prev) => (next !== undefined ? next : !prev))
            }
            availableQuickPrompts={availableQuickPrompts}
            resetKey={`${preview ? "preview" : "live"}:${roomId ?? ""}:${draftResetTick}`}
            draftDirtyRef={draftDirtyRef}
            onSubmitPrompt={handleSubmitPrompt}
            onSaveQuickPrompt={handleSaveQuickPrompt}
            onResetDockSession={handleResetDockSession}
            onOpenAgentConfig={(targetAgentId) =>
              setWorkbenchModal({ agentId: targetAgentId, tab: "profile" })
            }
            onOpenTaskDetail={(id) => setDetailTaskId(id)}
            onOpenFeedback={() => openInspectorTab("feedback")}
            onOpenWorkflows={() => openInspectorTab("workflows")}
            onStopAgent={() => {
              if (selectedRoom && dockAgent) {
                api
                  .stopAgent(selectedRoom.id, dockAgent.id, dockRuntime?.taskId)
                  .catch((e) => setError(message(e)));
              }
            }}
          />
        )}
      </main>

      <aside
        className="inspector-drawer studio-inspector"
        aria-label="工作区详情"
        aria-hidden={rightCollapsed}
        inert={rightCollapsed}
      >
        <div className="studio-inspector-nav">
          <div role="group" aria-label="详情面板">
            <button
              aria-pressed={tab === "overview"}
              onClick={() => setTab("overview")}
            >
              任务动态
            </button>
            <button
              aria-pressed={tab === "feedback"}
              disabled={!selectedRoom || preview}
              onClick={() => setTab("feedback")}
            >
              员工反馈
            </button>
            <button
              aria-pressed={tab === "workflows"}
              disabled={!selectedRoom || preview}
              onClick={() => setTab("workflows")}
            >
              工作流
            </button>
            <button
              aria-pressed={tab === "files"}
              disabled={!selectedRoom || preview}
              onClick={() => setTab("files")}
            >
              文件与日志
            </button>
          </div>
          <button
            className="btn-icon"
            aria-label="收起任务面板"
            onClick={() => toggleRight(false)}
          >
            <Icon name="chevron-right" size={16} />
          </button>
        </div>
        <div className="drawer-body" key={`${roomId}:${tab}`}>
          {selectedRoom ? (
            <>
              {tab === "overview" && (
                <StudioTaskPanel
                  room={selectedRoom}
                  tasks={visibleTasks}
                  events={events}
                  loading={tasksLoading}
                  error={tasksError}
                  preview={preview}
                  onRetry={() => setTaskRevision((value) => value + 1)}
                  onTasks={() => setTab("files")}
                  onAgent={(id) => chooseAgent(selectedRoom.id, id)}
                  onInspectDiff={handleInspectDiff}
                  onMergeWorktree={handleMergeWorktree}
                  onRollbackMerge={handleRollbackMerge}
                  onOpenTaskDetail={(id) => setDetailTaskId(id)}
                >
                  {preview ? (
                    <section className="approval-banner">
                      <div className="approval-card">
                        <div className="approval-card-head">待确认审批</div>
                        <div className="approval-card-desc">
                          部署 {selectedRoom.name} 构建产物与对外发布变更
                        </div>
                        <div className="approval-card-actions">
                          <button
                            type="button"
                            className="approval-btn-approve"
                            disabled
                          >
                            批准
                          </button>
                          <button
                            type="button"
                            className="approval-btn-reject"
                            disabled
                          >
                            驳回
                          </button>
                        </div>
                      </div>
                    </section>
                  ) : pendingApprovals.length > 0 ? (
                    <section className="approval-banner">
                      {pendingApprovals.map((ap) => (
                        <div key={ap.id} className="approval-card">
                          <div className="approval-card-head">
                            待确认审批 · {ap.agentName}
                          </div>
                          <div className="approval-card-desc">{ap.question}</div>
                          <input
                            className="field-input"
                            aria-label={`${ap.agentName}的审批批注`}
                            placeholder="批注（可选）"
                            value={approvalNotes[ap.id] ?? ""}
                            onChange={(e) =>
                              setApprovalNotes((prev) => ({
                                ...prev,
                                [ap.id]: e.target.value,
                              }))
                            }
                          />
                          <div className="approval-card-actions">
                            <button
                              type="button"
                              className="approval-btn-approve"
                              onClick={() =>
                                handleResolveApproval(ap.id, "approved")
                              }
                            >
                              批准
                            </button>
                            <button
                              type="button"
                              className="approval-btn-reject"
                              onClick={() =>
                                handleResolveApproval(ap.id, "rejected")
                              }
                            >
                              驳回
                            </button>
                          </div>
                        </div>
                      ))}
                    </section>
                  ) : null}
                </StudioTaskPanel>
              )}
              {!preview && tab === "feedback" && (
                <AgentFeedbackPanel
                  room={selectedRoom}
                  tasks={visibleTasks}
                  agentStates={agentStates}
                  selectedAgentId={dockAgent?.id}
                  onSelectAgent={(id) => chooseAgent(selectedRoom.id, id)}
                  onOpenTaskDetail={(id) => setDetailTaskId(id)}
                />
              )}
              {!preview && tab === "workflows" && (
                <WorkflowPanel room={selectedRoom} onOpenTask={setDetailTaskId} />
              )}
              {!preview && tab === "files" && (
                <FilesLogsTab
                  room={selectedRoom}
                  tasks={visibleTasks}
                  events={recentEvents}
                  onRefreshTasks={() => setTaskRevision((v) => v + 1)}
                  onRefreshRoom={refreshRoom}
                  onRemoveRoom={removeRoom}
                  onOpenFilePreview={handleOpenFilePreview}
                  onInspectDiff={handleInspectDiff}
                  onMergeWorktree={handleMergeWorktree}
                  onRollbackMerge={handleRollbackMerge}
                  onOpenTaskDetail={(id) => setDetailTaskId(id)}
                />
              )}
            </>
          ) : (
            <div className="studio-panel-empty">
              <Icon name="team" size={32} />
              <h2>团队任务</h2>
              <button className="btn" onClick={startCreate}>
                新建工作区
              </button>
            </div>
          )}
        </div>
      </aside>

      <CreateRoomDialog
        open={showCreate}
        onClose={() => setShowCreate(false)}
        onCreated={(created) => {
          upsertRoom(created);
          selectRoom(created.id);
          draftDirtyRef.current = false;
          setDraftResetTick((v) => v + 1);
          setPreview(false);
          setView("studio");
          setTab("overview");
          setShowCreate(false);
        }}
      />
    </div>
  );
}
