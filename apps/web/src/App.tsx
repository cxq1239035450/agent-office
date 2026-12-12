import { useOfficeConnection } from './hooks/useOfficeConnection';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type {
  FileContentPreview,
  QuickPromptPreset,
  RoomConfig,
  TaskRecord,
} from "@agent-office/shared";
import { api } from "./api/client";
import type { AgentWorkbenchTab } from "./components/AgentConfigModal";
import type { CapabilityPage } from "./components/AbilityCenter";
import { FilesLogsTab } from "./components/FilesLogsTab";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { StudioScene } from "./components/StudioScene";
import { StudioTaskPanel } from "./components/StudioTaskPanel";
import "./styles/studioHome.css";
import { Building } from "./components/Building";
import { Character } from "./components/Character";
import { Icon } from "./components/Icon";
import { ApprovalList } from "./components/ApprovalList";
import { CommandDock } from "./components/CommandDock";
import { CreateWorkspaceDialog } from "./components/CreateWorkspaceDialog";
import { PREVIEW_ROOMS } from "./game/preview";
import { useEventCallback } from "./hooks/useEventCallback";
import { useWorktreeActions } from "./hooks/useWorktreeActions";
import { getDraftPrompt, setDraftPrompt } from "./store/draftStore";
import { useOfficeStore } from "./store/officeStore";

const AgentConfigModal = lazy(() =>
  import("./components/AgentConfigModal").then((m) => ({ default: m.AgentConfigModal })),
);
const TaskDetailModal = lazy(() =>
  import("./components/TaskDetailModal").then((m) => ({ default: m.TaskDetailModal })),
);
const CodePreviewModal = lazy(() =>
  import("./components/CodePreviewModal").then((m) => ({ default: m.CodePreviewModal })),
);
const AbilityCenter = lazy(() =>
  import("./components/AbilityCenter").then((m) => ({ default: m.AbilityCenter })),
);

type TabKey = "overview" | "files";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const NO_TASKS: TaskRecord[] = [];

function readPersistedBool(key: string, fallback = false): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

const isActiveTask = (t: TaskRecord) =>
  t.status === "running" || t.status === "queued" || t.status === "waiting_approval";

export function App() {
  const rooms = useOfficeStore(state => state.rooms);
  const selectedRoomId = useOfficeStore(state => state.selectedRoomId);
  const selectedAgentId = useOfficeStore(state => state.selectedAgentId);
  const upsertRoom = useOfficeStore(state => state.upsertRoom);
  const removeRoomLocal = useOfficeStore(state => state.removeRoomLocal);
  const selectRoom = useOfficeStore(state => state.selectRoom);
  const selectAgent = useOfficeStore(state => state.selectAgent);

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
  const bumpTaskRevision = useCallback(() => setTaskRevision((v) => v + 1), []);
  const { snapshot, health, healthFailed, connection, tasksError, tasksLoading } =
    useOfficeConnection(taskRevision, bumpTaskRevision);
  const tasks = snapshot?.tasks ?? NO_TASKS;
  const approvals = snapshot?.approvals;
  const [zoom, setZoom] = useState(1);
  const [preview, setPreview] = useState(false);
  const [previewRoom, setPreviewRoom] = useState("preview-3");
  const [previewAgent, setPreviewAgent] = useState<string | null>(null);
  const [runs, setRuns] = useState<Record<string, boolean>>({});
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [showOutput, setShowOutput] = useState(false);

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
  const fileAbort = useRef<AbortController | null>(null);

  const toggleLeft = useCallback(
    () =>
      setLeftCollapsed((prev) => {
        const next = !prev;
        try {
          localStorage.setItem("agent_office_left_collapsed", next ? "1" : "0");
        } catch {
          /* ignore */
        }
        return next;
      }),
    [],
  );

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
    !isBuildingBroadcast && Boolean(dockAgent && lead && dockAgent.id !== lead.id);
  const runKey = isBuildingBroadcast
    ? "building:broadcast"
    : selectedRoom && dockAgent
      ? `${selectedRoom.id}:${dockAgent.id}`
      : "";
  const output = outputs[runKey];
  const canShowDock = isBuildingBroadcast
    ? visibleRooms.length > 0
    : Boolean(selectedRoom);

  useEffect(() => {
    setDraftPrompt("");
    setShowOutput(false);
  }, [roomId]);

  useEffect(() => () => fileAbort.current?.abort(), []);

  const openInspectorTab = (targetTab: TabKey) => {
    setTab(targetTab);
    if (rightCollapsed) toggleRight(true);
  };

  const chooseRoom = useEventCallback(
    (id: string, enterStudio = view === "studio") => {
      if (
        id !== roomId &&
        getDraftPrompt().trim() &&
        !window.confirm("切换工作区会放弃当前未发送的内容，继续？")
      )
        return false;
      if (id !== roomId) {
        setDraftPrompt("");
        setShowOutput(false);
        if (preview) {
          setPreviewRoom(id);
          setPreviewAgent(null);
        } else selectRoom(id);
      }
      if (enterStudio) setView("studio");
      setTab("overview");
      return true;
    },
  );

  const chooseAgent = useEventCallback((id: string, member: string) => {
    if (
      (id !== roomId || member !== dockAgent?.id) &&
      getDraftPrompt().trim() &&
      !window.confirm("切换沟通对象会放弃当前未发送的内容，继续？")
    )
      return false;
    if (id !== roomId || member !== dockAgent?.id) {
      setDraftPrompt("");
      setShowOutput(false);
    }
    if (preview) {
      setPreviewRoom(id);
      setPreviewAgent(member);
    } else selectAgent(id, member);
    setView("studio");
    setTab("overview");
    return true;
  });

  const refreshRoom = useCallback(async () => {
    if (selectedRoomId) upsertRoom(await api.getRoom(selectedRoomId));
  }, [selectedRoomId, upsertRoom]);

  const reportToDock = useEventCallback((text: string) => {
    if (!runKey) return;
    setOutputs((v) => ({ ...v, [runKey]: text }));
    setShowOutput(true);
  });

  const { diffModal, inspectDiff, mergeWorktree, rollbackMerge, closeDiff } =
    useWorktreeActions({
      roomId: selectedRoom?.id,
      tasks,
      onTasksChanged: bumpTaskRevision,
      onReport: reportToDock,
      onError: setError,
    });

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
      bumpTaskRevision();
    } catch (e) {
      setError(`处理审批失败：${message(e)}`);
    }
  }

  function handleRoomCreated(created: RoomConfig) {
    upsertRoom(created);
    selectRoom(created.id);
    setPreview(false);
    setView("studio");
    setTab("overview");
    setShowCreate(false);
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
    fileAbort.current?.abort();
    const controller = new AbortController();
    fileAbort.current = controller;
    setFileModal({ path: filePath, preview: null, loading: true });
    try {
      const data = await api.readFileContent(
        selectedRoom.id,
        filePath,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setFileModal({ path: filePath, preview: data, loading: false });
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      setFileModal({
        path: filePath,
        preview: null,
        loading: false,
        error: message(e),
      });
    }
  }

  const closeFilePreview = () => {
    fileAbort.current?.abort();
    setFileModal(null);
  };

  async function handleResetDockSession() {
    if (!selectedRoom || !dockAgent || preview) return;
    try {
      await api.resetAgentSession(selectedRoom.id, dockAgent.id);
      reportToDock(
        `已重置 ${dockAgent.name} 的短期 CLI 会话，文件夹内的长期记忆与 SOP 完整保留。`,
      );
    } catch (e) {
      setError(`重置会话失败：${message(e)}`);
    }
  }

  async function handleSaveQuickPrompt() {
    const draft = getDraftPrompt().trim();
    if (!selectedRoom || !dockAgent || !draft) return;
    const label = window.prompt(
      "为当前指令设置快捷按钮名称：",
      draft.slice(0, 14),
    );
    if (!label?.trim()) return;
    const nextList: QuickPromptPreset[] = [
      ...(selectedRoom.quickPrompts ?? []),
      {
        id: `custom-${Date.now()}`,
        label: label.trim(),
        prompt: draft,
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

  function handleStopDockAgent(taskId: string | undefined) {
    if (!selectedRoom || !dockAgent) return;
    api
      .stopAgent(selectedRoom.id, dockAgent.id, taskId)
      .catch((e) => setError(message(e)));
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

  async function sendPrompt(e: FormEvent) {
    e.preventDefault();
    const text = getDraftPrompt().trim();
    if (preview || !text) return;

    if (isBuildingBroadcast) {
      if (visibleRooms.length === 0) return;
      const key = "building:broadcast";
      setRuns((v) => ({ ...v, [key]: true }));
      setShowOutput(true);
      setDraftPrompt("");
      try {
        const res = await api.broadcastToAllLeads({ prompt: text });
        bumpTaskRevision();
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
    setDraftPrompt("");
    try {
      const { task } = await api.dispatchTask(selectedRoom.id, dockAgent.id, {
        prompt: text,
        routeMode: isPassThrough ? "pass_through" : "router",
        isolateWorktree: isPassThrough,
        async: true,
      });
      bumpTaskRevision();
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
  ]
    .filter(Boolean)
    .join(" ");

  const pendingApprovals = useMemo(
    () => (approvals ?? []).filter((approval) => approval.roomId === roomId),
    [approvals, roomId],
  );
  const visibleTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.roomId === roomId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [tasks, roomId],
  );
  const activeRoomTasks = useMemo(
    () => visibleTasks.filter(isActiveTask),
    [visibleTasks],
  );
  const leadAgentId = selectedRoom?.leadAgentId;
  const activeWorkerTasks = useMemo(
    () =>
      leadAgentId
        ? activeRoomTasks.filter((t) => t.agentId !== leadAgentId)
        : NO_TASKS,
    [activeRoomTasks, leadAgentId],
  );
  const startCreate = useEventCallback(() => {
    if (
      getDraftPrompt().trim() &&
      !window.confirm("创建并进入新工作区会放弃当前未发送的内容，继续？")
    )
      return;
    setError("");
    setShowCreate(true);
  });
  const togglePreview = () => {
    if (
      getDraftPrompt().trim() &&
      !window.confirm("切换预览会放弃当前未发送的内容，继续？")
    )
      return;
    setDraftPrompt("");
    setShowOutput(false);
    setPreview((value) => !value);
    setView("studio");
    setTab("overview");
  };

  const openProfile = useEventCallback((rId: string, aId: string) => {
    if (chooseAgent(rId, aId)) {
      setWorkbenchModal({ agentId: aId, tab: "profile" });
    }
  });
  const handleSidebarRoom = useEventCallback((id: string) => {
    chooseRoom(id);
  });
  const handleBuildingRoom = useEventCallback((id: string) => {
    chooseRoom(id, false);
  });
  const handleBuildingEnter = useEventCallback((id: string) => {
    chooseRoom(id, true);
  });
  const handleSceneAgent = useEventCallback((id: string) => {
    if (selectedRoom) chooseAgent(selectedRoom.id, id);
  });
  const handleSceneConfigure = useEventCallback((id: string) => {
    if (selectedRoom) openProfile(selectedRoom.id, id);
  });
  const handleEmptySeat = useEventCallback((seatNo: number) =>
    setWorkbenchModal({ agentId: null, seatNumber: seatNo }),
  );
  const openTaskDetail = useCallback((id: string) => setDetailTaskId(id), []);

  return (
    <div className={shellClass}>
      <Suspense fallback={null}>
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
            refreshKey={taskRevision}
            onClose={() => setDetailTaskId(null)}
            onInspectDiff={inspectDiff}
            onMergeWorktree={mergeWorktree}
            onRollbackMerge={rollbackMerge}
          />
        )}
        {fileModal && (
          <CodePreviewModal
            mode="file"
            title={`文件预览 · ${fileModal.path.split("/").pop() ?? fileModal.path}`}
            preview={fileModal.preview}
            loading={fileModal.loading}
            error={fileModal.error}
            onClose={closeFilePreview}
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
            onMerge={() => mergeWorktree(diffModal.taskId)}
            onClose={closeDiff}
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
      </Suspense>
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
              <polygon points="14,2 25,8.5 25,19.5 14,26 3,19.5 3,8.5" fill="#4644CE" />
              <polygon points="14,2 25,8.5 14,15" fill="#6366F1" />
              <polygon points="3,8.5 14,2 14,15" fill="#818CF8" />
              <polygon points="14,7.5 20.5,19 7.5,19" fill="#FFFFFF" fillOpacity="0.92" />
              <polygon points="14,7.5 20.5,19 14,16.5" fill="#C7D2FE" />
            </svg>
          </span>
          <strong>Agent Office</strong>
        </a>
        <div className="header-engines" aria-label="引擎状态">
          {(["codex", "antigravity"] as const).map((p) => {
            const ok = !healthFailed && !!health?.providers[p]?.available;
            return (
              <span
                key={p}
                className={`engine-chip ${ok ? "is-ready" : "is-off"}`}
                title={
                  health?.providers[p]?.version ??
                  (ok ? "CLI 已就绪" : "CLI 未连接")
                }
              >
                <i />
                {p === "codex" ? "Codex CLI" : "Antigravity CLI"}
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
        onRoom={handleSidebarRoom}
        onCreate={startCreate}
      />

      <main className="studio-main">
        {tasksError && !showCreate && (
          <div className="error-banner" role="alert">
            <span>{tasksError}</span>
            <button type="button" onClick={bumpTaskRevision}>重新加载</button>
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
                selectedRoomId={roomId}
                selectedAgentId={agentId}
                zoom={zoom}
                preview={preview}
                onRoom={handleBuildingRoom}
                onEnter={handleBuildingEnter}
                onAgent={chooseAgent}
                onConfigureAgent={preview ? undefined : openProfile}
                onCreate={startCreate}
              />
            </section>
          ) : selectedRoom ? (
            <StudioScene
              room={selectedRoom}
              activeTasks={activeRoomTasks}
              selectedAgentId={agentId}
              preview={preview}
              onAgent={handleSceneAgent}
              onConfigureAgent={preview ? undefined : handleSceneConfigure}
              onEmptySeat={preview ? undefined : handleEmptySeat}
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
          <CommandDock
            preview={preview}
            isBuildingBroadcast={isBuildingBroadcast}
            roomCount={visibleRooms.length}
            room={selectedRoom}
            dockAgent={dockAgent}
            isPassThrough={isPassThrough}
            dispatching={!!runs[runKey]}
            output={output}
            showOutput={showOutput}
            setShowOutput={setShowOutput}
            connection={connection}
            health={health}
            healthFailed={healthFailed}
            activeWorkerTasks={activeWorkerTasks}
            onOpenTaskDetail={openTaskDetail}
            onOpenWorkbench={(id) =>
              setWorkbenchModal({ agentId: id, tab: "profile" })
            }
            onResetSession={handleResetDockSession}
            onSaveQuickPrompt={handleSaveQuickPrompt}
            onStop={handleStopDockAgent}
            onSubmit={sendPrompt}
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
                  loading={tasksLoading}
                  error={tasksError}
                  preview={preview}
                  onRetry={bumpTaskRevision}
                  onTasks={() => setTab("files")}
                  onAgent={handleSceneAgent}
                  onInspectDiff={inspectDiff}
                  onMergeWorktree={mergeWorktree}
                  onRollbackMerge={rollbackMerge}
                  onOpenTaskDetail={openTaskDetail}
                >
                  <ApprovalList
                    roomName={selectedRoom.name}
                    approvals={pendingApprovals}
                    preview={preview}
                    notes={approvalNotes}
                    onNoteChange={(id, note) =>
                      setApprovalNotes((prev) => ({ ...prev, [id]: note }))
                    }
                    onResolve={handleResolveApproval}
                  />
                </StudioTaskPanel>
              )}
              {!preview && tab === "files" && (
                <FilesLogsTab
                  room={selectedRoom}
                  refreshKey={taskRevision}
                  onRefreshRoom={refreshRoom}
                  onRemoveRoom={removeRoom}
                  onOpenFilePreview={handleOpenFilePreview}
                  onInspectDiff={inspectDiff}
                  onMergeWorktree={mergeWorktree}
                  onRollbackMerge={rollbackMerge}
                  onOpenTaskDetail={openTaskDetail}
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
      <CreateWorkspaceDialog
        open={showCreate}
        onClose={() => setShowCreate(false)}
        onCreated={handleRoomCreated}
      />
    </div>
  );
}
