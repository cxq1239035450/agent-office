import { useOfficeConnection } from "./hooks/useOfficeConnection";
import { useCallback, useEffect, useRef, useState } from "react";
import type { QuickPromptPreset } from "@agent-office/shared";
import { api } from "./api/client";
import {
  AgentConfigModal,
  type AgentWorkbenchTab,
} from "./components/AgentConfigModal";
import { ApprovalCards } from "./components/ApprovalCards";
import { BuildingStage } from "./components/BuildingStage";
import { CodePreviewModal } from "./components/CodePreviewModal";
import { CreateRoomDialog } from "./components/CreateRoomDialog";
import { FloatingCommandDock } from "./components/FloatingCommandDock";
import {
  InspectorDrawer,
  type InspectorTab,
} from "./components/InspectorDrawer";
import { StudioHeader, type OfficeView } from "./components/StudioHeader";
import { StudioWelcome } from "./components/StudioWelcome";
import { TaskDetailModal } from "./components/TaskDetailModal";
import { AbilityCenter, type CapabilityPage } from "./components/AbilityCenter";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { StudioScene } from "./components/StudioScene";
import "./styles/studioHome.css";
import { Icon } from "./components/Icon";
import { PREVIEW_ROOMS } from "./game/preview";
import { usePanelCollapse } from "./hooks/usePanelCollapse";
import { useWorktreeActions } from "./hooks/useWorktreeActions";
import { resolveQuickPrompts } from "./quickPrompts";
import { useOfficeStore } from "./store/officeStore";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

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

  const { leftCollapsed, rightCollapsed, toggleLeft, toggleRight } =
    usePanelCollapse();

  const [error, setError] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [tab, setTab] = useState<InspectorTab>("overview");
  const [capabilityPage, setCapabilityPage] = useState<CapabilityPage | null>(
    null,
  );
  const [view, setView] = useState<OfficeView>("studio");

  const [taskRevision, setTaskRevision] = useState(0);
  const {
    snapshot,
    health,
    healthFailed,
    refreshHealth,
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

  const refreshTasks = () => setTaskRevision((v) => v + 1);

  /** 把操作结果写入当前沟通对象的指令栏输出区并展开。 */
  const reportToDock = (text: string) => {
    if (!runKey) return;
    setOutputs((v) => ({ ...v, [runKey]: text }));
    setShowOutput(true);
  };

  const worktree = useWorktreeActions({
    room: selectedRoom,
    tasks,
    onTasksChanged: refreshTasks,
    onError: setError,
    onReport: reportToDock,
  });

  const openInspectorTab = (targetTab: InspectorTab) => {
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
      refreshTasks();
    } catch (e) {
      setError(`处理审批失败：${message(e)}`);
    }
  }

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
        refreshTasks();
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
      refreshTasks();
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

  const availableQuickPrompts = resolveQuickPrompts(selectedRoom, dockAgent);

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
          key={detailTaskId}
          room={selectedRoom}
          taskId={detailTaskId}
          currentTask={visibleTasks.find((task) => task.id === detailTaskId)}
          onOpen={setDetailTaskId}
          onTasksChanged={refreshTasks}
          onClose={() => setDetailTaskId(null)}
          onInspectDiff={worktree.inspectDiff}
          onMergeWorktree={worktree.mergeWorktree}
          onRollbackMerge={worktree.rollbackMerge}
        />
      )}
      {worktree.fileModal && (
        <CodePreviewModal
          mode="file"
          title={`文件预览 · ${worktree.fileModal.path.split("/").pop() ?? worktree.fileModal.path}`}
          preview={worktree.fileModal.preview}
          loading={worktree.fileModal.loading}
          error={worktree.fileModal.error}
          onClose={worktree.closeFileModal}
        />
      )}
      {worktree.diffModal && (
        <CodePreviewModal
          mode="diff"
          task={tasks.find(t => t.id === worktree.diffModal?.taskId)}
          title={`隔离分支变更预览 (${worktree.diffModal.taskId.slice(0, 8)})`}
          diff={worktree.diffModal.diff}
          loading={worktree.diffModal.loading}
          merged={worktree.diffModal.merged}
          error={worktree.diffModal.error}
          onMerge={() => worktree.mergeWorktree(worktree.diffModal!.taskId)}
          onClose={worktree.closeDiffModal}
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
      <StudioHeader
        onRefreshHealth={refreshHealth}
        tasks={tasks}
        view={view}
        onViewChange={setView}
        health={health}
        healthFailed={healthFailed}
        previewUrl={selectedRoom?.previewUrl}
        pendingApprovalCount={pendingApprovals.length}
        onOpenApprovals={() => openInspectorTab("overview")}
        preview={preview}
        onTogglePreview={togglePreview}
        canOpenLibrary={Boolean(selectedRoom) && !preview}
        onOpenLibrary={() => {
          setReturnToWorkbenchAgentId(null);
          setCapabilityPage("skills");
        }}
        rightCollapsed={rightCollapsed}
        onToggleRight={() => toggleRight()}
      />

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
            <button type="button" onClick={refreshTasks}>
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
            <BuildingStage
              zoom={zoom}
              onZoomChange={setZoom}
              rooms={visibleRooms}
              states={agentStates}
              selectedRoomId={roomId}
              selectedAgentId={agentId}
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
            <StudioWelcome onCreate={startCreate} onPreview={togglePreview} />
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

      <InspectorDrawer
        collapsed={rightCollapsed}
        onCollapse={() => toggleRight(false)}
        tab={tab}
        onTabChange={setTab}
        roomId={roomId}
        room={selectedRoom}
        preview={preview}
        tasks={visibleTasks}
        roomEvents={events}
        recentEvents={recentEvents}
        tasksLoading={tasksLoading}
        tasksError={tasksError}
        agentStates={agentStates}
        selectedAgentId={dockAgent?.id}
        approvals={
          selectedRoom && (
            <ApprovalCards
              preview={preview}
              roomName={selectedRoom.name}
              approvals={pendingApprovals}
              notes={approvalNotes}
              onNoteChange={(id, note) =>
                setApprovalNotes((prev) => ({ ...prev, [id]: note }))
              }
              onResolve={handleResolveApproval}
            />
          )
        }
        onRefreshTasks={refreshTasks}
        onRefreshRoom={refreshRoom}
        onRemoveRoom={removeRoom}
        onSelectAgent={(id) => selectedRoom && chooseAgent(selectedRoom.id, id)}
        onOpenTaskDetail={(id) => setDetailTaskId(id)}
        onOpenFilePreview={worktree.openFilePreview}
        onInspectDiff={worktree.inspectDiff}
        onMergeWorktree={worktree.mergeWorktree}
        onRollbackMerge={worktree.rollbackMerge}
        onCreate={startCreate}
      />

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
