import { useOfficeConnection } from "./hooks/useOfficeConnection";
import { useLanSession, type LanClientState } from "./hooks/useLanSession";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import type {
  GoalListItem,
  LanAccessStatus,
  TaskRecord,
} from "@agent-office/shared";
import { api } from "./api/client";
import { useOfficeAlerts } from "./hooks/useOfficeAlerts";
import { ApprovalCards } from "./components/ApprovalCards";
import { CommandPalette } from "./components/CommandPalette";
import { CreateRoomDialog } from "./components/CreateRoomDialog";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { FloatingCommandDock } from "./components/FloatingCommandDock";
import {
  InspectorDrawer,
  type InspectorTab,
} from "./components/InspectorDrawer";
import { MobilePinGate } from "./components/MobilePinGate";
import { OfficeModals } from "./components/OfficeModals";
import { StudioHeader, type OfficeView } from "./components/StudioHeader";
import { StudioSceneBar } from "./components/StudioSceneBar";
import { StudioWelcome } from "./components/StudioWelcome";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { MemberWorkbench } from "./components/MemberWorkbench";
import "./styles/studioHome.css";
import { Icon } from "./components/Icon";
import {
  DEFAULT_PREVIEW_ROOM,
  PREVIEW_ROOMS,
  previewAgentStates,
} from "./game/preview";
import { useDispatchRuns } from "./hooks/useDispatchRuns";
import { useEventCallback } from "./hooks/useEventCallback";
import { useEngineStates } from "./hooks/useEngineStates";
import { useOfficeModals } from "./hooks/useOfficeModals";
import { usePanelCollapse } from "./hooks/usePanelCollapse";
import { useRoomActions } from "./hooks/useRoomActions";
import { useGoalThread } from "./hooks/useGoalThread";
import { useRoomTasks } from "./hooks/useRoomTasks";
import { useWorktreeActions } from "./hooks/useWorktreeActions";
import { buildPaletteCommands } from "./officeCommands";
import { resolveQuickPrompts } from "./quickPrompts";
import { draftKey, getDraftPrompt, selectDraft } from "./store/draftStore";
import { useCollaborationOptions } from "./store/uiPrefs";
import { useOfficeStore } from "./store/officeStore";
import { useUiPrefs } from "./store/uiPrefs";

const BuildingStage = lazy(() =>
  import("./components/BuildingStage").then((m) => ({
    default: m.BuildingStage,
  })),
);
const StudioScene = lazy(() =>
  import("./components/StudioScene").then((m) => ({ default: m.StudioScene })),
);
const MobileController = lazy(() =>
  import("./components/MobileController").then((m) => ({
    default: m.MobileController,
  })),
);

type GoalSelection = Pick<GoalListItem, "roomId" | "agentId" | "prompt"> & {
  // A new goal has no permanent ID until the server accepts the first instruction.
  id: string | null;
};
const NO_TASKS: TaskRecord[] = [];
const PREVIEW_DEMO_TICK_MS = 4_000;

/**
 * Entry gate: remote LAN browsers complete QR or 6-digit PIN pairing before
 * opening workspace snapshots or WebSocket channels; loopback desktop clients
 * render the workbench synchronously on frame 0.
 */
export function App() {
  const lan = useLanSession();
  if (lan.isLanClient && !lan.authenticated) {
    return (
      <MobilePinGate
        checking={lan.checking}
        error={lan.authError}
        onSubmitPin={lan.submitPin}
      />
    );
  }
  return <OfficeWorkbenchShell lan={lan} />;
}

/**
 * Shell state only. Live seat status and room events are subscribed to by the components that
 * render them, and the unsent prompt lives in the draft store, so neither streamed agent frames
 * nor typing re-render this component.
 */
function OfficeWorkbenchShell({ lan }: { lan: LanClientState }) {
  const rooms = useOfficeStore((state) => state.rooms);
  const selectedRoomId = useOfficeStore((state) => state.selectedRoomId);
  const selectedAgentId = useOfficeStore((state) => state.selectedAgentId);
  const upsertRoom = useOfficeStore((state) => state.upsertRoom);
  const selectRoom = useOfficeStore((state) => state.selectRoom);
  const selectAgent = useOfficeStore((state) => state.selectAgent);

  const {
    leftCollapsed,
    rightCollapsed,
    toggleLeft,
    toggleRight,
    closeNavigation,
  } = usePanelCollapse();

  const [error, setError] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [tab, setTab] = useState<InspectorTab>("overview");
  const [view, setView] = useState<OfficeView>("workbench");
  // Remember the pane, never permission to launch a process. Returning to a member only reattaches.
  const [terminalTabs, setTerminalTabs] = useState(() => new Set<string>());

  const [taskRevision, setTaskRevision] = useState(0);
  const refreshTasks = useCallback(() => setTaskRevision((v) => v + 1), []);
  const {
    snapshot,
    health,
    healthFailed,
    refreshHealth,
    connection,
    tasksError,
    tasksLoading,
  } = useOfficeConnection(taskRevision, refreshTasks);
  const tasks = snapshot?.tasks ?? NO_TASKS;
  const approvals = snapshot?.approvals;
  const [zoom, setZoom] = useState(1);
  const [studioZoom, setStudioZoom] = useState(100);
  const [preview, setPreview] = useState(false);
  const engines = useEngineStates(
    selectedRoomId,
    !preview && !lan.isLanClient,
    taskRevision,
  );
  const [previewRoom, setPreviewRoom] = useState(DEFAULT_PREVIEW_ROOM);
  const [previewAgent, setPreviewAgent] = useState<string | null>(null);
  const [mobileBroadcast, setMobileBroadcast] = useState(false);
  const [focusedGoal, setFocusedGoal] = useState<GoalSelection>();
  const modals = useOfficeModals();
  const { setInbox, setMember, setDetailTaskId, setShowLan } = modals;
  const [paletteOpen, setPaletteOpen] = useState(false);
  const theme = useUiPrefs((s) => s.theme);
  const setTheme = useUiPrefs((s) => s.setTheme);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "k"
      )
        return;
      // Ctrl+K belongs to the shell inside a member terminal, and other modals keep focus.
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(".xterm") ||
        document.querySelector("dialog[open]:not(.command-palette)")
      )
        return;
      event.preventDefault();
      setPaletteOpen((open) => !open);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // Preview seats are client-only, so they are cleared as soon as preview ends.
  useEffect(() => {
    if (!preview) return;
    const { setDemoStates } = useOfficeStore.getState();
    let tick = 0;
    setDemoStates(previewAgentStates(tick));
    const timer = setInterval(
      () => setDemoStates(previewAgentStates(++tick)),
      PREVIEW_DEMO_TICK_MS,
    );
    return () => {
      clearInterval(timer);
      setDemoStates([]);
    };
  }, [preview]);
  const [lanStatus, setLanStatus] = useState<LanAccessStatus | null>(null);

  useEffect(() => {
    if (lan.isLanClient) return;
    let cancelled = false;
    api
      .getLanStatus()
      .then((s) => {
        if (!cancelled) setLanStatus(s);
      })
      .catch(() => {
        /* Host may still be bootstrapping. */
      });
    return () => {
      cancelled = true;
    };
  }, [lan.isLanClient]);

  const visibleRooms = preview ? PREVIEW_ROOMS : rooms;
  const roomId = preview ? previewRoom : selectedRoomId;
  const agentId = preview ? previewAgent : selectedAgentId;
  const selectedRoom = visibleRooms.find((r) => r.id === roomId) ?? null;
  const lead = selectedRoom?.agents.find(
    (a) => a.id === selectedRoom.leadAgentId,
  );
  const selectedMember = selectedRoom?.agents.find((a) => a.id === agentId);
  const collaboration = useCollaborationOptions(selectedRoom);
  // The mobile picker is authoritative even if the desktop was on the building view.
  const isBuildingBroadcast =
    lan.mobileView && !preview
      ? mobileBroadcast && visibleRooms.length > 1
      : view === "building";
  const dockAgent = selectedMember ?? lead;
  const memberKey = JSON.stringify([roomId, dockAgent?.id]);
  const terminalActive =
    view === "workbench" &&
    !preview &&
    !!dockAgent &&
    terminalTabs.has(memberKey);
  const isPassThrough =
    !isBuildingBroadcast &&
    Boolean(dockAgent && lead && dockAgent.id !== lead.id);
  const [recipients, setRecipients] = useState<Record<string, string>>({});
  const goal =
    !isBuildingBroadcast &&
    focusedGoal?.roomId === roomId &&
    focusedGoal.agentId === dockAgent?.id
      ? focusedGoal
      : undefined;
  const runKey = draftKey(
    selectedRoom?.id,
    dockAgent?.id,
    isBuildingBroadcast,
    preview,
    goal?.id,
  );
  const recipient = recipients[runKey];
  const {
    pendingApprovals,
    allPendingApprovals,
    sidebarTasks,
    visibleTasks,
    activeRoomTasks,
    activeWorkerTasks,
    sampleApproval,
  } = useRoomTasks({
    tasks,
    approvals,
    roomId,
    leadAgentId: selectedRoom?.leadAgentId,
    preview,
  });
  const thread = useGoalThread(goal, visibleTasks, preview, taskRevision);
  // Clearing a search must not hide an open goal older than the live snapshot.
  const navigationTasks = useMemo(() => {
    if (!goal?.id || preview) return sidebarTasks;
    const all = new Map(sidebarTasks.map((t) => [t.id, t]));
    for (const t of thread.tasks) if (!all.has(t.id)) all.set(t.id, t);
    return [...all.values()];
  }, [sidebarTasks, goal?.id, thread.tasks, preview]);
  const canShowDock = isBuildingBroadcast
    ? visibleRooms.length > 0
    : Boolean(selectedRoom);

  useLayoutEffect(() => {
    selectDraft(runKey);
  }, [runKey]);

  const dispatch = useDispatchRuns({
    runKey,
    preview,
    canSubmit: canShowDock,
    broadcast: isBuildingBroadcast,
    recipient,
    goalId: goal?.id,
    revealReceipt: isBuildingBroadcast || view !== "workbench",
    room: selectedRoom,
    agent: dockAgent,
    collaboration,
    onDispatched: refreshTasks,
  });
  const { setShowOutput } = dispatch;
  const reportToDock = (text: string) => dispatch.report(text, runKey);

  const worktree = useWorktreeActions({
    room: selectedRoom,
    tasks: goal ? [...tasks, ...thread.tasks] : tasks,
    onTasksChanged: refreshTasks,
    onError: setError,
    onReport: reportToDock,
  });

  const actions = useRoomActions({
    room: selectedRoom,
    agent: dockAgent,
    preview,
    broadcast: isBuildingBroadcast,
    approvals,
    fallbackRoomId: selectedRoomId,
    onTasksChanged: refreshTasks,
    onError: setError,
    onReport: reportToDock,
    onRoomRemoved: () => setTab("overview"),
  });
  const { approvalNotes, setApprovalNote } = actions;

  const openInspectorTab = (targetTab: InspectorTab) => {
    setTab(targetTab);
    if (rightCollapsed) toggleRight(true);
  };

  const chooseRoom = useEventCallback((id: string, enterStudio: boolean) => {
    setFocusedGoal(undefined);
    const changesTarget = id !== roomId || (isBuildingBroadcast && enterStudio);
    if (changesTarget) {
      setShowOutput(false);
      if (preview) {
        setPreviewRoom(id);
        setPreviewAgent(null);
      } else selectRoom(id);
    }
    if (enterStudio && view === "building") setView("studio");
    setTab("overview");
    return true;
  });

  const chooseAgent = useEventCallback((id: string, member: string) => {
    setFocusedGoal(undefined);
    const changesTarget =
      isBuildingBroadcast || id !== roomId || member !== dockAgent?.id;
    if (changesTarget) {
      setShowOutput(false);
    }
    if (preview) {
      setPreviewRoom(id);
      setPreviewAgent(member);
    } else selectAgent(id, member);
    if (view === "building") setView("workbench");
    setTab((current) => (current === "feedback" ? current : "overview"));
    return true;
  });

  const refreshRoom = useCallback(async () => {
    if (selectedRoomId) upsertRoom(await api.getRoom(selectedRoomId));
  }, [selectedRoomId, upsertRoom]);

  const shellClass = [
    "office-shell studio-home",
    leftCollapsed ? "left-collapsed" : "",
    rightCollapsed ? "right-collapsed" : "",
    tab === "feedback" && selectedRoom && !preview ? "inspector-wide" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const startCreate = useEventCallback(() => {
    setError("");
    setShowCreate(true);
  });
  const togglePreview = () => {
    setFocusedGoal(undefined);
    setShowOutput(false);
    setPreview((value) => !value);
    if (view === "building") setView("workbench");
    setTab("overview");
  };

  const openProfile = useEventCallback((rId: string, aId: string) => {
    if (chooseAgent(rId, aId)) {
      setMember({ agentId: aId, tab: "profile" });
    }
  });
  const handleSidebarRoom = useEventCallback((id: string) => {
    if (chooseRoom(id, true)) closeNavigation();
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
  const handleSceneFeedback = useEventCallback((id: string) => {
    if (selectedRoom && chooseAgent(selectedRoom.id, id)) {
      openInspectorTab("feedback");
    }
  });
  const handleEmptySeat = useEventCallback((seatNo: number) =>
    setMember({ agentId: null, seatNumber: seatNo }),
  );
  const openTaskDetail = useCallback(
    (id: string) => setDetailTaskId(id),
    [setDetailTaskId],
  );
  const openSidebarTask = useEventCallback((task: TaskRecord) => {
    if (!chooseAgent(task.roomId, task.agentId)) return;
    closeNavigation();
    // Preview has no task records on the server, so the detail modal stays closed.
    if (preview) {
      openInspectorTab("overview");
      return;
    }
    setView("workbench");
    setDetailTaskId(task.id);
  });
  const openGoal = useEventCallback((target: GoalSelection) => {
    const owner = visibleRooms.find((r) => r.id === target.roomId);
    if (!owner) return;
    const member = owner.agents.some((a) => a.id === target.agentId)
      ? target.agentId
      : owner.leadAgentId;
    if (!chooseAgent(owner.id, member)) return;
    closeNavigation();
    setView("workbench");
    setShowOutput(false);
    const key = JSON.stringify([owner.id, member]);
    setTerminalTabs((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
    setFocusedGoal({ ...target, agentId: member });
  });
  const startGoal = () => {
    if (!selectedRoom || preview) return;
    openGoal({
      id: null,
      roomId: selectedRoom.id,
      agentId: selectedRoom.leadAgentId,
      prompt: "新目标",
    });
    requestAnimationFrame(() =>
      document.getElementById("office-instruction")?.focus(),
    );
  };
  const continueTurn = useEventCallback((task: TaskRecord) => {
    openGoal({
      id: task.id,
      roomId: task.roomId,
      agentId: task.agentId,
      prompt: task.prompt.replace(/\s+/g, " ").trim().slice(0, 240),
    });
    requestAnimationFrame(() =>
      document.getElementById("office-instruction")?.focus(),
    );
  });
  const onGoalCreated = useEventCallback((key: string, task: TaskRecord) => {
    // Never take over a different conversation (or a newer draft) on a late response.
    if (runKey !== key || goal?.id !== null || getDraftPrompt()) return;
    setRecipients((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
    continueTurn(task);
  });

  const submit = useEventCallback(
    async (...args: Parameters<typeof dispatch.submit>) => {
      const created = await dispatch.submit(...args);
      if (created) onGoalCreated(runKey, created);
    },
  );
  const exitGoal = () => {
    setFocusedGoal(undefined);
    setShowOutput(false);
  };
  const handleSidebarAgent = useEventCallback((rId: string, id: string) => {
    if (chooseAgent(rId, id)) {
      setView("workbench");
      closeNavigation();
    }
  });
  const changeView = useEventCallback((next: OfficeView) => {
    if ((next === "building") !== isBuildingBroadcast) setShowOutput(false);
    closeNavigation();
    setView(next);
  });
  const openLibrary = useEventCallback(() => {
    modals.setReturnAgentId(null);
    modals.setCapabilityPage("skills");
  });
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const canOpenLibrary = Boolean(selectedRoom) && !preview;
  const openPendingApprovals = useEventCallback(() => {
    closeNavigation();
    setInbox({});
  });
  const alerts = useOfficeAlerts(
    snapshot,
    preview || lan.isLanClient,
    (alert) => {
      if (
        alert.approvalId &&
        allPendingApprovals.some((a) => a.id === alert.approvalId)
      ) {
        setInbox({ focusId: alert.approvalId });
        return;
      }
      const task = tasks.find(
        (t) => t.roomId === alert.roomId && t.id === alert.taskId,
      );
      if (task) {
        setInbox(null);
        openSidebarTask(task);
      } else setInbox({});
    },
  );
  const paletteCommands = buildPaletteCommands({
    room: selectedRoom,
    preview,
    isLanClient: lan.isLanClient,
    leftCollapsed,
    rightCollapsed,
    canOpenLibrary,
    savingApprovalPolicy: actions.savingApprovalPolicy,
    theme,
    onCreate: startCreate,
    onView: changeView,
    onInspect: openInspectorTab,
    onAddSpecialist: () => setMember({ agentId: null }),
    onOpenLibrary: openLibrary,
    onOpenLan: () => setShowLan(true),
    onToggleLeft: toggleLeft,
    onToggleRight: () => toggleRight(),
    onTogglePreview: togglePreview,
    onApprovalPolicy: (policy) => void actions.changeApprovalPolicy(policy),
    onTheme: setTheme,
  });

  const availableQuickPrompts = resolveQuickPrompts(selectedRoom, dockAgent);

  const sharedModals = (
    <OfficeModals
      modals={modals}
      preview={preview}
      lan={lan}
      lanStatus={lanStatus}
      onLanStatusChange={setLanStatus}
      rooms={rooms}
      room={selectedRoom}
      health={health}
      tasks={tasks}
      roomTasks={visibleTasks}
      taskRevision={taskRevision}
      alerts={alerts}
      approvals={allPendingApprovals}
      approvalNotes={approvalNotes}
      onApprovalNoteChange={setApprovalNote}
      onResolveApproval={actions.resolveApproval}
      worktree={worktree}
      onOpenTask={openSidebarTask}
      onSelectAgent={chooseAgent}
      onRefreshRoom={refreshRoom}
      onTasksChanged={refreshTasks}
      engines={engines}
    />
  );

  if (lan.mobileView && !preview) {
    return (
      <>
        {sharedModals}
        <ErrorBoundary label="掌上遥控" variant="page">
          <Suspense
            fallback={
              <p className="p-6 text-sm text-muted-foreground" role="status">
                正在加载掌上遥控界面…
              </p>
            }
          >
            <MobileController
              rooms={rooms}
              selectedRoom={selectedRoom}
              selectedAgent={dockAgent}
              tasks={tasks}
              allApprovals={approvals ?? []}
              approvalNotes={approvalNotes}
              onApprovalNoteChange={setApprovalNote}
              onResolveApproval={actions.resolveApproval}
              connection={connection}
              error={error}
              onDismissError={() => setError("")}
              dispatching={dispatch.dispatching}
              broadcastMode={isBuildingBroadcast}
              setBroadcastMode={setMobileBroadcast}
              receipt={dispatch.output}
              quickPrompts={availableQuickPrompts}
              isLanClient={lan.isLanClient}
              onSelectRoom={(id) => {
                chooseRoom(id, false);
              }}
              onSelectAgent={(rId, aId) => {
                chooseAgent(rId, aId);
              }}
              onSubmitPrompt={submit}
              onStopAgent={actions.stopAgent}
              onResetSession={actions.resetSession}
              onOpenTaskDetail={openTaskDetail}
              onInspectDiff={worktree.inspectDiff}
              onMergeWorktree={worktree.mergeWorktree}
              onExitMobileView={() => {
                setMobileBroadcast(false);
                setShowOutput(false);
                lan.setMobileView(false);
              }}
              onLogoutLan={lan.isLanClient ? lan.logout : undefined}
            />
          </Suspense>
        </ErrorBoundary>
      </>
    );
  }

  return (
    <div className={shellClass}>
      {sharedModals}
      <ErrorBoundary label="顶部栏" area="header">
        <StudioHeader
          connection={connection}
          goalTitle={goal?.prompt}
          onExitGoal={exitGoal}
          folderPath={
            view !== "building" ? selectedRoom?.folderPath : undefined
          }
          workspaceLabel={
            selectedRoom
              ? [selectedRoom.name, dockAgent?.name].filter(Boolean).join(" / ")
              : undefined
          }
          approvalPolicy={
            view !== "building" && selectedRoom
              ? (selectedRoom.approvalPolicy ?? "auto")
              : undefined
          }
          leftCollapsed={leftCollapsed}
          onToggleLeft={toggleLeft}
          onRefreshHealth={refreshHealth}
          tasks={tasks}
          view={view}
          onViewChange={changeView}
          health={health}
          healthFailed={healthFailed}
          engines={engines}
          preview={preview}
          onTogglePreview={togglePreview}
          isLanClient={lan.isLanClient}
          lanStatus={lanStatus}
          onOpenLanModal={() => setShowLan(true)}
          rightCollapsed={rightCollapsed}
          onToggleRight={() => toggleRight()}
        />
      </ErrorBoundary>

      <ErrorBoundary label="命令面板" variant="toast" onReset={closePalette}>
        <CommandPalette
          open={paletteOpen}
          onClose={closePalette}
          rooms={visibleRooms}
          tasks={sidebarTasks}
          commands={paletteCommands}
          onRoom={handleSidebarRoom}
          onAgent={handleSidebarAgent}
          onTask={openSidebarTask}
        />
      </ErrorBoundary>
      <ErrorBoundary label="侧栏" area="sidebar" resetKey={roomId}>
        <WorkspaceSidebar
          rooms={visibleRooms}
          tasks={navigationTasks}
          selectedRoom={selectedRoom}
          preview={preview}
          collapsed={leftCollapsed}
          onToggle={toggleLeft}
          selectedAgentId={view !== "building" ? dockAgent?.id : undefined}
          terminalActive={terminalActive}
          onAgent={handleSidebarAgent}
          onRecent={openGoal}
          onNewGoal={startGoal}
          goalId={goal?.id}
          readingConversation={view === "workbench" && !terminalActive}
          onOpenPalette={openPalette}
          onTogglePreview={togglePreview}
          onRenameRoom={preview ? undefined : actions.renameRoom}
          onRemoveRoom={preview ? undefined : actions.removeRoom}
          onOpenLibrary={canOpenLibrary ? openLibrary : undefined}
          onOpenLan={
            lan.isLanClient || preview ? undefined : () => setShowLan(true)
          }
          pendingApprovalCount={
            lan.isLanClient ? allPendingApprovals.length : alerts.items.length
          }
          onOpenApprovals={
            lan.isLanClient
              ? () => openInspectorTab("overview")
              : openPendingApprovals
          }
          onOpenNotifications={
            preview || lan.isLanClient
              ? undefined
              : () => setInbox({ settings: true })
          }
          onInspect={openInspectorTab}
          onConfigureAgent={
            preview
              ? undefined
              : (rId, aId) => {
                  closeNavigation();
                  openProfile(rId, aId);
                }
          }
          onRoom={handleSidebarRoom}
          onCreate={() => {
            closeNavigation();
            startCreate();
          }}
        />
      </ErrorBoundary>
      {!leftCollapsed && (
        <button
          type="button"
          className="panel-scrim nav-scrim"
          aria-label="关闭工作区导航"
          onClick={closeNavigation}
        />
      )}
      {!rightCollapsed && (
        <button
          type="button"
          className="panel-scrim inspector-scrim"
          aria-label="关闭任务抽屉"
          onClick={() => toggleRight(false)}
        />
      )}

      <main className="studio-main">
        {selectedRoom && view === "studio" && (
          <StudioSceneBar
            room={selectedRoom}
            zoom={studioZoom}
            onZoom={setStudioZoom}
          />
        )}
        {tasksError && !preview && !showCreate && (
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
        <div
          className="studio-stage-canvas"
          style={{ "--studio-zoom": studioZoom / 100 } as React.CSSProperties}
        >
          <ErrorBoundary
            label={
              view === "building"
                ? "大楼总览"
                : view === "studio"
                  ? "2D 办公室"
                  : "工作台"
            }
            resetKey={`${view}:${memberKey}:${preview}`}
          >
            <Suspense
              fallback={
                <p className="m-auto text-muted-foreground" role="status">
                  正在加载场景…
                </p>
              }
            >
              {view === "building" ? (
                <BuildingStage
                  zoom={zoom}
                  onZoomChange={setZoom}
                  rooms={visibleRooms}
                  selectedRoomId={roomId}
                  selectedAgentId={agentId}
                  preview={preview}
                  onRoom={handleBuildingRoom}
                  onEnter={handleBuildingEnter}
                  onAgent={chooseAgent}
                  onCreate={startCreate}
                />
              ) : selectedRoom && view === "workbench" ? (
                <MemberWorkbench
                  key={`${memberKey}:${runKey}`}
                  room={selectedRoom}
                  agent={dockAgent}
                  health={health}
                  engines={engines}
                  thread={goal ? thread : undefined}
                  onContinueGoal={goal || preview ? undefined : continueTurn}
                  submittedTaskId={dispatch.submittedTaskId}
                  terminalActive={terminalActive}
                  onTerminalChange={(active) => {
                    setTerminalTabs((previous) => {
                      const next = new Set(previous);
                      if (active) next.add(memberKey);
                      else next.delete(memberKey);
                      return next;
                    });
                  }}
                  tasks={thread.tasks}
                  preview={preview}
                  loading={tasksLoading || thread.loading}
                  prompts={availableQuickPrompts}
                  approvals={pendingApprovals}
                  approvalNotes={approvalNotes}
                  onApprovalNoteChange={setApprovalNote}
                  onResolveApproval={actions.resolveApproval}
                  onInspectDiff={worktree.inspectDiff}
                  onMergeWorktree={worktree.mergeWorktree}
                  onRollbackMerge={worktree.rollbackMerge}
                  onStopTask={actions.stopAgent}
                  onSelect={
                    goal?.id === null
                      ? (id) => {
                          setRecipients((previous) => ({
                            ...previous,
                            [runKey]: id,
                          }));
                          document
                            .getElementById("office-instruction")
                            ?.focus();
                        }
                      : handleSceneAgent
                  }
                  onOpenTask={openTaskDetail}
                  onSettings={handleSceneConfigure}
                  onAddSpecialist={() => setMember({ agentId: null })}
                  onRefreshRoom={refreshRoom}
                  onTasksChanged={refreshTasks}
                  onOffice={() => setView("studio")}
                  onFeedback={() => openInspectorTab("feedback")}
                />
              ) : selectedRoom ? (
                <StudioScene
                  room={selectedRoom}
                  activeTasks={activeRoomTasks}
                  tasks={visibleTasks}
                  selectedAgentId={agentId}
                  preview={preview}
                  onAgent={handleSceneAgent}
                  onConfigureAgent={preview ? undefined : handleSceneConfigure}
                  onOpenFeedback={preview ? undefined : handleSceneFeedback}
                  onEmptySeat={preview ? undefined : handleEmptySeat}
                />
              ) : (
                <StudioWelcome
                  onCreate={startCreate}
                  onPreview={togglePreview}
                  onOpenLan={
                    !lan.isLanClient ? () => setShowLan(true) : undefined
                  }
                />
              )}
            </Suspense>
          </ErrorBoundary>
        </div>

        {canShowDock && !terminalActive && (
          <ErrorBoundary label="指令栏" variant="toast" resetKey={runKey}>
            <FloatingCommandDock
              preview={preview}
              isBuildingBroadcast={isBuildingBroadcast}
              visibleRoomsCount={visibleRooms.length}
              selectedRoom={selectedRoom}
              dockAgent={dockAgent}
              isPassThrough={isPassThrough}
              recipient={recipient}
              goalId={goal?.id}
              onRecipientChange={(to) =>
                setRecipients((previous) => ({ ...previous, [runKey]: to }))
              }
              engines={engines}
              dispatching={dispatch.dispatching}
              activeWorkerTasks={activeWorkerTasks}
              tasks={thread.tasks}
              connection={connection}
              health={health}
              healthFailed={healthFailed}
              output={dispatch.output}
              showOutput={dispatch.showOutput}
              onToggleOutput={(next) =>
                setShowOutput((prev) => (next !== undefined ? next : !prev))
              }
              availableQuickPrompts={availableQuickPrompts}
              onSubmitPrompt={submit}
              onSaveQuickPrompt={actions.saveQuickPrompt}
              onResetDockSession={actions.resetSession}
              onOpenAgentConfig={(targetAgentId) =>
                setMember({ agentId: targetAgentId, tab: "profile" })
              }
              onOpenTaskDetail={openTaskDetail}
              onOpenFeedback={() => openInspectorTab("feedback")}
              onOpenWorkflows={() => openInspectorTab("workflows")}
              onStopAgent={actions.stopAgent}
              onReturnToLead={
                selectedRoom && isPassThrough && lead
                  ? () => chooseAgent(selectedRoom.id, lead.id)
                  : undefined
              }
              approvalPolicy={selectedRoom?.approvalPolicy}
              savingApprovalPolicy={actions.savingApprovalPolicy}
              onChangeApprovalPolicy={actions.changeApprovalPolicy}
            />
          </ErrorBoundary>
        )}
      </main>

      <ErrorBoundary
        label="任务面板"
        area="inspector"
        resetKey={`${roomId}:${tab}`}
      >
        <InspectorDrawer
          collapsed={rightCollapsed}
          onCollapse={() => toggleRight(false)}
          tab={tab}
          onTabChange={setTab}
          roomId={roomId}
          room={selectedRoom}
          preview={preview}
          tasks={visibleTasks}
          tasksLoading={tasksLoading}
          tasksError={tasksError}
          selectedAgentId={dockAgent?.id}
          approvals={
            selectedRoom &&
            (!preview ||
              sampleApproval ||
              selectedRoom.id === DEFAULT_PREVIEW_ROOM) && (
              <ApprovalCards
                preview={preview}
                previewMessage={sampleApproval?.prompt}
                roomName={selectedRoom.name}
                approvals={pendingApprovals}
                notes={approvalNotes}
                onNoteChange={setApprovalNote}
                onResolve={actions.resolveApproval}
              />
            )
          }
          onRefreshTasks={refreshTasks}
          onRefreshRoom={refreshRoom}
          onRemoveRoom={actions.removeRoom}
          onSelectAgent={handleSceneAgent}
          onOpenTaskDetail={openTaskDetail}
          onOpenFilePreview={worktree.openFilePreview}
          onInspectDiff={worktree.inspectDiff}
          onMergeWorktree={worktree.mergeWorktree}
          onRollbackMerge={worktree.rollbackMerge}
          onCreate={startCreate}
        />
      </ErrorBoundary>

      <ErrorBoundary
        label="新建工作区"
        variant="toast"
        onReset={() => setShowCreate(false)}
      >
        <CreateRoomDialog
          open={showCreate}
          onClose={() => setShowCreate(false)}
          onCreated={(created) => {
            upsertRoom(created);
            selectRoom(created.id);
            setPreview(false);
            setView("workbench");
            setTab("overview");
            setShowCreate(false);
          }}
        />
      </ErrorBoundary>
    </div>
  );
}
