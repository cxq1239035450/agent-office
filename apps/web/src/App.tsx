import { useOfficeConnection } from "./hooks/useOfficeConnection";
import { useLanSession, type LanClientState } from "./hooks/useLanSession";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type {
  ApprovalPolicy,
  LanAccessStatus,
  QuickPromptPreset,
  TaskRecord,
} from "@agent-office/shared";
import { api } from "./api/client";
import { APPROVAL_POLICY_OPTIONS } from "./components/ApprovalPolicyMenu";
import { MAX_ROOM_AGENTS } from "./components/teamPresets";
import type { AgentWorkbenchTab } from "./components/AgentConfigModal";
import type { CapabilityPage } from "./components/AbilityCenter";
import { AttentionInbox } from "./components/AttentionInbox";
import { useOfficeAlerts } from "./hooks/useOfficeAlerts";
import { ApprovalCards } from "./components/ApprovalCards";
import {
  CommandPalette,
  type PaletteCommand,
} from "./components/CommandPalette";
import { CreateRoomDialog } from "./components/CreateRoomDialog";
import { FloatingCommandDock } from "./components/FloatingCommandDock";
import {
  InspectorDrawer,
  type InspectorTab,
} from "./components/InspectorDrawer";
import { MobilePinGate } from "./components/MobilePinGate";
import { StudioHeader, type OfficeView } from "./components/StudioHeader";
import { StudioWelcome } from "./components/StudioWelcome";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { MemberWorkbench } from "./components/MemberWorkbench";
import { isActiveTask } from "./components/agentFeedbackModel";
import "./styles/studioHome.css";
import { Icon } from "./components/Icon";
import {
  DEFAULT_PREVIEW_ROOM,
  PREVIEW_ROOMS,
  previewAgentStates,
  previewSidebarTasks,
} from "./game/preview";
import { useEventCallback } from "./hooks/useEventCallback";
import { usePanelCollapse } from "./hooks/usePanelCollapse";
import { useWorktreeActions } from "./hooks/useWorktreeActions";
import { resolveQuickPrompts } from "./quickPrompts";
import {
  draftKey,
  selectDraft,
  clearDraftWhenAccepted,
  forgetRoomDrafts,
} from "./store/draftStore";
import { useCollaborationOptions } from "./store/uiPrefs";
import { modeLabel } from "./components/collaborationPresentation";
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
const AgentConfigModal = lazy(() =>
  import("./components/AgentConfigModal").then((m) => ({
    default: m.AgentConfigModal,
  })),
);
const TaskDetailModal = lazy(() =>
  import("./components/TaskDetailModal").then((m) => ({
    default: m.TaskDetailModal,
  })),
);
const CodePreviewModal = lazy(() =>
  import("./components/CodePreviewModal").then((m) => ({
    default: m.CodePreviewModal,
  })),
);
const AbilityCenter = lazy(() =>
  import("./components/AbilityCenter").then((m) => ({
    default: m.AbilityCenter,
  })),
);
const LanPairingModal = lazy(() =>
  import("./components/LanPairingModal").then((m) => ({
    default: m.LanPairingModal,
  })),
);
const MobileController = lazy(() =>
  import("./components/MobileController").then((m) => ({
    default: m.MobileController,
  })),
);

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const NO_TASKS: TaskRecord[] = [];
const PREVIEW_DEMO_TICK_MS = 4_000;
const INSPECTOR_COMMANDS: [
  InspectorTab,
  string,
  "clock" | "message" | "branch" | "file",
][] = [
  ["overview", "任务动态", "clock"],
  ["feedback", "员工反馈", "message"],
  ["workflows", "工作流", "branch"],
  ["files", "文件与日志", "file"],
];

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
  const removeRoomLocal = useOfficeStore((state) => state.removeRoomLocal);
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
  const [capabilityPage, setCapabilityPage] = useState<CapabilityPage | null>(
    null,
  );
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
  const [previewRoom, setPreviewRoom] = useState(DEFAULT_PREVIEW_ROOM);
  const [previewAgent, setPreviewAgent] = useState<string | null>(null);
  const [mobileBroadcast, setMobileBroadcast] = useState(false);
  const inFlight = useRef(new Set<string>());
  const [runs, setRuns] = useState<Record<string, boolean>>({});
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [recentTurn, setRecentTurn] = useState<{
    key: string;
    taskId: string;
  }>();
  const consumeRecentTurn = useCallback(() => setRecentTurn(undefined), []);
  const [lastDispatch, setLastDispatch] = useState<{
    key: string;
    taskId: string;
  }>();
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
  const [savingApprovalPolicy, setSavingApprovalPolicy] = useState(false);
  const [showLanModal, setShowLanModal] = useState(false);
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
  const runKey = draftKey(
    selectedRoom?.id,
    dockAgent?.id,
    isBuildingBroadcast,
    preview,
  );
  const output = preview ? undefined : outputs[runKey];
  const canShowDock = isBuildingBroadcast
    ? visibleRooms.length > 0
    : Boolean(selectedRoom);

  useLayoutEffect(() => {
    selectDraft(runKey);
  }, [runKey]);

  /** A late action result belongs to its original recipient. */
  const reportToDock = useEventCallback((text: string, key: string) => {
    if (!key || key === "preview") return;
    setOutputs((v) => ({ ...v, [key]: text }));
    if (key === runKey) setShowOutput(true);
  });

  const worktree = useWorktreeActions({
    room: selectedRoom,
    tasks,
    onTasksChanged: refreshTasks,
    onError: setError,
    onReport: (message) => reportToDock(message, runKey),
  });

  const openInspectorTab = (targetTab: InspectorTab) => {
    setTab(targetTab);
    if (rightCollapsed) toggleRight(true);
  };

  const chooseRoom = useEventCallback((id: string, enterStudio: boolean) => {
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

  async function handleResolveApproval(
    approvalId: string,
    decision: "approved" | "rejected",
  ) {
    const targetRoomId =
      approvals?.find((a) => a.id === approvalId)?.roomId ?? selectedRoomId;
    if (!targetRoomId) return;
    try {
      await api.resolveApproval(
        targetRoomId,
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
    if (!selectedRoom || !dockAgent || preview || isBuildingBroadcast) return;
    try {
      await api.resetAgentSession(selectedRoom.id, dockAgent.id);
      reportToDock(
        `已重置 ${dockAgent.name} 的短期 CLI 会话，文件夹内的长期记忆与 SOP 完整保留。`,
        runKey,
      );
    } catch (e) {
      setError(`重置会话失败：${message(e)}`);
    }
  }

  async function handleSaveQuickPrompt(promptText: string) {
    const trimmed = promptText.trim();
    if (!selectedRoom || !dockAgent || !trimmed) return;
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

  async function handleChangeApprovalPolicy(next: ApprovalPolicy) {
    if (!selectedRoom || preview) return;
    setSavingApprovalPolicy(true);
    try {
      const updated = await api.updateRoom(selectedRoom.id, {
        approvalPolicy: next,
      });
      upsertRoom(updated);
    } catch (e) {
      setError(`更新权限策略失败：${message(e)}`);
    } finally {
      setSavingApprovalPolicy(false);
    }
  }

  function handleStopDockAgent(taskId: string | undefined) {
    if (
      !selectedRoom ||
      !dockAgent ||
      preview ||
      !taskId ||
      isBuildingBroadcast
    )
      return;
    api
      .stopAgent(selectedRoom.id, dockAgent.id, taskId)
      .catch((e) => setError(message(e)));
  }

  async function renameRoom(id: string, name: string) {
    try {
      upsertRoom(await api.updateRoom(id, { name }));
      return true;
    } catch (e) {
      setError(`重命名工作区失败：${message(e)}`);
      return false;
    }
  }

  async function removeRoom(id: string) {
    if (
      !window.confirm(
        "移除此工作区将关闭其中的所有成员终端。本地工作文件会保留，继续吗？",
      )
    )
      return;
    try {
      await api.removeRoom(id);
      forgetRoomDrafts(id);
      removeRoomLocal(id);
      setTab("overview");
    } catch (e) {
      setError(message(e));
    }
  }

  const revealFailedDispatch = useEventCallback((key: string) => {
    if (!preview && key === runKey) setShowOutput(true);
  });

  async function handleSubmitPrompt(text: string) {
    if (
      preview ||
      !text ||
      !runKey ||
      !canShowDock ||
      inFlight.current.has(runKey)
    )
      return;
    const key = runKey;
    const accept = clearDraftWhenAccepted(key, text);
    inFlight.current.add(key);
    setRuns((v) => ({ ...v, [key]: true }));
    setShowOutput(isBuildingBroadcast || view !== "workbench");
    setOutputs((v) => ({ ...v, [key]: "正在提交任务…" }));
    try {
      if (isBuildingBroadcast) {
        const res = await api.broadcastToAllLeads({ prompt: text });
        if (res.dispatchedCount > 0) accept();
        const lines = res.results.map((r) =>
          r.ok
            ? `• ${r.roomName}（${r.leadName}）→ 任务 ${r.task.id}`
            : `• ${r.roomName} → 失败：${r.error}`,
        );
        setOutputs((v) => ({
          ...v,
          [key]: `已向大楼 ${res.dispatchedCount}/${res.totalRooms} 位楼层主管同步派发：\n${lines.join("\n")}`,
        }));
      } else if (selectedRoom && dockAgent) {
        const { task, queue } = await api.dispatchTask(
          selectedRoom.id,
          dockAgent.id,
          {
            prompt: text,
            routeMode: isPassThrough ? "pass_through" : "router",
            ...(!isPassThrough ? { collaboration } : {}),
            isolateWorktree: isPassThrough,
            async: true,
          },
        );
        accept();
        setLastDispatch({ key, taskId: task.id });
        const receipt = [
          task.collaboration
            ? `${modeLabel(task.collaboration)} · ${task.collaboration.memberIds.map((id) => selectedRoom.agents.find((a) => a.id === id)?.name ?? id).join(task.collaboration.mode === "pipeline" ? " → " : "、")}`
            : `已发送给 ${dockAgent.name}`,
          `任务: ${task.id}`,
          queue?.message,
          task.worktreeBranch && `分支: ${task.worktreeBranch}`,
        ]
          .filter(Boolean)
          .join("\n");
        setOutputs((v) => ({ ...v, [key]: receipt }));
      }
      refreshTasks();
    } catch (e) {
      setOutputs((v) => ({
        ...v,
        [key]: `${isBuildingBroadcast ? "群发" : "派发"}失败：${message(e)}`,
      }));
      revealFailedDispatch(key);
    } finally {
      inFlight.current.delete(key);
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

  const pendingApprovals = useMemo(
    () =>
      preview
        ? []
        : (approvals ?? []).filter((approval) => approval.roomId === roomId),
    [approvals, roomId, preview],
  );
  // Keep the same demo records in search, the live seat map and the sidebar until preview ends.
  const previewTasks = useMemo(
    () => (preview ? previewSidebarTasks() : NO_TASKS),
    [preview],
  );
  const sidebarTasks = preview ? previewTasks : tasks;
  const visibleTasks = useMemo(
    () =>
      sidebarTasks
        .filter((t) => t.roomId === roomId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [sidebarTasks, roomId],
  );
  // Scene and dock represent people, not queue entries. Preserve FIFO for a queue without a runner.
  const activeRoomTasks = useMemo(() => {
    const current = new Map<string, TaskRecord>();
    for (const task of visibleTasks) {
      if (!isActiveTask(task)) continue;
      const previous = current.get(task.agentId);
      if (!previous || previous.status === "queued")
        current.set(task.agentId, task);
    }
    return [...current.values()];
  }, [visibleTasks]);
  const leadAgentId = selectedRoom?.leadAgentId;
  const sampleApproval = preview
    ? activeRoomTasks.find((task) => task.status === "waiting_approval")
    : undefined;
  const activeWorkerTasks = useMemo(
    () =>
      leadAgentId
        ? activeRoomTasks.filter((t) => t.agentId !== leadAgentId)
        : NO_TASKS,
    [activeRoomTasks, leadAgentId],
  );
  const startCreate = useEventCallback(() => {
    setError("");
    setShowCreate(true);
  });
  const togglePreview = () => {
    setShowOutput(false);
    setPreview((value) => !value);
    if (view === "building") setView("workbench");
    setTab("overview");
  };

  const openProfile = useEventCallback((rId: string, aId: string) => {
    if (chooseAgent(rId, aId)) {
      setWorkbenchModal({ agentId: aId, tab: "profile" });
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
    setWorkbenchModal({ agentId: null, seatNumber: seatNo }),
  );
  const openTaskDetail = useCallback((id: string) => setDetailTaskId(id), []);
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
  const openRecentTurn = useEventCallback((task: TaskRecord) => {
    if (!chooseAgent(task.roomId, task.agentId)) return;
    closeNavigation();
    setView("workbench");
    const key = JSON.stringify([task.roomId, task.agentId]);
    setTerminalTabs((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
    setRecentTurn({ key, taskId: task.id });
  });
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
    setReturnToWorkbenchAgentId(null);
    setCapabilityPage("skills");
  });
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const canOpenLibrary = Boolean(selectedRoom) && !preview;
  const allPendingApprovals = useMemo(
    () => (preview ? [] : (approvals ?? [])),
    [approvals, preview],
  );
  const [inbox, setInbox] = useState<{
    focusId?: string;
    settings?: boolean;
  } | null>(null);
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
  const paletteCommands: PaletteCommand[] = [
    {
      id: "create",
      label: "新建工作区",
      icon: "plus",
      keywords: "create new room folder",
      disabled: preview,
      run: startCreate,
    },
    {
      id: "view-workbench",
      label: "切换到工作台",
      icon: "message",
      keywords: "workbench view",
      run: () => changeView("workbench"),
    },
    {
      id: "view-studio",
      label: "切换到 2D 办公室",
      icon: "office",
      keywords: "studio office view",
      run: () => changeView("studio"),
    },
    {
      id: "view-building",
      label: "切换到大楼总览",
      icon: "building",
      keywords: "building broadcast view",
      run: () => changeView("building"),
    },
    ...INSPECTOR_COMMANDS.map(([target, label, icon]) => ({
      id: `inspector-${target}`,
      label: `打开${label}`,
      icon,
      disabled: !selectedRoom || (preview && target !== "overview"),
      run: () => openInspectorTab(target),
    })),
    {
      id: "add-specialist",
      label: "快速组建团队 / 新增专员",
      icon: "team",
      keywords: "team preset specialist add agent 团队 专员 组建",
      hint: selectedRoom
        ? `${selectedRoom.agents.length}/${MAX_ROOM_AGENTS} 工位`
        : undefined,
      disabled:
        !selectedRoom ||
        preview ||
        selectedRoom.agents.length >= MAX_ROOM_AGENTS,
      run: () => setWorkbenchModal({ agentId: null }),
    },
    {
      id: "library",
      label: "打开公共能力库",
      icon: "layers",
      keywords: "skill mcp library",
      disabled: !canOpenLibrary,
      run: openLibrary,
    },
    ...(lan.isLanClient
      ? []
      : [
          {
            id: "lan",
            label: "手机局域网连接",
            icon: "smartphone" as const,
            keywords: "lan mobile qr",
            disabled: preview,
            run: () => setShowLanModal(true),
          },
        ]),
    {
      id: "toggle-left",
      label: leftCollapsed ? "展开侧边栏" : "收起侧边栏",
      icon: "panel-left",
      keywords: "sidebar",
      run: toggleLeft,
    },
    {
      id: "toggle-right",
      label: rightCollapsed ? "展开任务面板" : "收起任务面板",
      icon: "panel-right",
      keywords: "inspector panel",
      run: () => toggleRight(),
    },
    {
      id: "preview",
      label: preview ? "退出只读预览" : "进入只读设计预览",
      icon: "preview",
      keywords: "preview demo",
      run: togglePreview,
    },
    ...APPROVAL_POLICY_OPTIONS.map((option) => ({
      id: `policy-${option.id}`,
      label: `操作权限：${option.label}`,
      icon: "shield" as const,
      keywords: `approval permission policy 权限 批准 ${option.id} ${option.label}`,
      hint:
        (selectedRoom?.approvalPolicy ?? "auto") === option.id
          ? "当前已启用"
          : option.description,
      disabled: !selectedRoom || preview || savingApprovalPolicy,
      run: () => void handleChangeApprovalPolicy(option.id),
    })),
    {
      id: "theme",
      label:
        document.documentElement.dataset.theme === "dark"
          ? "切换到浅色模式"
          : "切换到深色模式",
      icon: document.documentElement.dataset.theme === "dark" ? "sun" : "moon",
      keywords: "theme dark light 主题 深色 浅色",
      hint:
        theme === "system"
          ? "当前跟随系统"
          : document.documentElement.dataset.theme === "dark"
            ? "当前深色模式"
            : "当前浅色模式",
      run: () =>
        setTheme(
          document.documentElement.dataset.theme === "dark" ? "light" : "dark",
        ),
    },
  ];

  const availableQuickPrompts = resolveQuickPrompts(selectedRoom, dockAgent);
  const diffModal = worktree.diffModal;

  const sharedModals = (
    <Suspense fallback={null}>
      {!preview && inbox && (
        <AttentionInbox
          key={inbox.focusId ?? (inbox.settings ? "settings" : "inbox")}
          {...alerts}
          {...inbox}
          rooms={rooms}
          approvals={allPendingApprovals}
          notes={approvalNotes}
          onNoteChange={(id, note) =>
            setApprovalNotes((prev) => ({ ...prev, [id]: note }))
          }
          onResolve={handleResolveApproval}
          onClose={() => setInbox(null)}
          onOpen={(task) => {
            setInbox(null);
            openSidebarTask(task);
          }}
        />
      )}
      {!preview && !lan.isLanClient && showLanModal && (
        <LanPairingModal
          open={showLanModal}
          status={lanStatus}
          onStatusChange={setLanStatus}
          onOpenMobilePreview={() => lan.setMobileView(true)}
          onClose={() => setShowLanModal(false)}
        />
      )}
      {workbenchModal && selectedRoom && !preview && (
        <AgentConfigModal
          room={selectedRoom}
          health={health}
          initialAgentId={workbenchModal.agentId}
          initialSeatNumber={workbenchModal.seatNumber}
          initialTab={workbenchModal.tab}
          onClose={() => setWorkbenchModal(null)}
          onRefreshRoom={refreshRoom}
          onSelectCreatedAgent={(createdId) =>
            chooseAgent(selectedRoom.id, createdId)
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
          refreshKey={taskRevision}
          tasks={visibleTasks}
          onConfigure={(id) =>
            setWorkbenchModal({
              agentId:
                selectedRoom.agents.find((agent) => agent.id === id)?.id ??
                null,
              tab: "profile",
            })
          }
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
      {diffModal && (
        <CodePreviewModal
          mode="diff"
          task={tasks.find((t) => t.id === diffModal.taskId)}
          title={`隔离分支变更预览 (${diffModal.taskId.slice(0, 8)})`}
          diff={diffModal.diff}
          loading={diffModal.loading}
          merged={diffModal.merged}
          error={diffModal.error}
          onMerge={() => worktree.mergeWorktree(diffModal.taskId)}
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
    </Suspense>
  );

  if (lan.mobileView && !preview) {
    return (
      <>
        {sharedModals}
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
            onApprovalNoteChange={(id, note) =>
              setApprovalNotes((prev) => ({ ...prev, [id]: note }))
            }
            onResolveApproval={handleResolveApproval}
            connection={connection}
            error={error}
            onDismissError={() => setError("")}
            dispatching={Boolean(runs[runKey])}
            broadcastMode={isBuildingBroadcast}
            setBroadcastMode={setMobileBroadcast}
            receipt={output}
            quickPrompts={availableQuickPrompts}
            isLanClient={lan.isLanClient}
            onSelectRoom={(id) => {
              chooseRoom(id, false);
            }}
            onSelectAgent={(rId, aId) => {
              chooseAgent(rId, aId);
            }}
            onSubmitPrompt={handleSubmitPrompt}
            onStopAgent={handleStopDockAgent}
            onResetSession={handleResetDockSession}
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
      </>
    );
  }

  return (
    <div className={shellClass}>
      {sharedModals}
      <StudioHeader
        connection={connection}
        folderPath={view !== "building" ? selectedRoom?.folderPath : undefined}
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
        previewUrl={selectedRoom?.previewUrl}
        pendingApprovalCount={pendingApprovals.length}
        onOpenApprovals={() => openInspectorTab("overview")}
        preview={preview}
        onTogglePreview={togglePreview}
        canOpenLibrary={canOpenLibrary}
        onOpenLibrary={openLibrary}
        isLanClient={lan.isLanClient}
        lanStatus={lanStatus}
        onOpenLanModal={() => setShowLanModal(true)}
        onEnterMobileView={() => lan.setMobileView(true)}
        rightCollapsed={rightCollapsed}
        onToggleRight={() => toggleRight()}
      />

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
      <WorkspaceSidebar
        rooms={visibleRooms}
        tasks={sidebarTasks}
        selectedRoom={selectedRoom}
        preview={preview}
        collapsed={leftCollapsed}
        onToggle={toggleLeft}
        selectedAgentId={view !== "building" ? dockAgent?.id : undefined}
        terminalActive={terminalActive}
        onAgent={handleSidebarAgent}
        onRecent={openRecentTurn}
        onOpenPalette={openPalette}
        onTogglePreview={togglePreview}
        onRenameRoom={preview ? undefined : renameRoom}
        onRemoveRoom={preview ? undefined : removeRoom}
        onOpenLibrary={canOpenLibrary ? openLibrary : undefined}
        onOpenLan={
          lan.isLanClient || preview ? undefined : () => setShowLanModal(true)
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
          <div className="studio-scene-bar">
            <Icon name="folder" size={15} />
            <strong>{selectedRoom.name}</strong>
            <span>{selectedRoom.agents.length} 位成员</span>
            <div
              className="scene-controls"
              role="group"
              aria-label="办公区缩放"
            >
              <button
                type="button"
                aria-label="缩小办公区"
                disabled={studioZoom <= 70}
                onClick={() => setStudioZoom((z) => z - 10)}
              >
                <Icon name="minus" size={14} />
              </button>
              <button
                type="button"
                aria-label="重置办公区缩放"
                title="适应窗口"
                onClick={() => setStudioZoom(100)}
              >
                {studioZoom}%
              </button>
              <button
                type="button"
                aria-label="放大办公区"
                disabled={studioZoom >= 180}
                onClick={() => setStudioZoom((z) => z + 10)}
              >
                <Icon name="plus" size={14} />
              </button>
            </div>
          </div>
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
                key={`${memberKey}:${preview}`}
                room={selectedRoom}
                agent={dockAgent}
                health={health}
                recentTurn={
                  recentTurn?.key === memberKey ? recentTurn : undefined
                }
                onRecentShown={consumeRecentTurn}
                submittedTaskId={
                  lastDispatch?.key === runKey ? lastDispatch.taskId : undefined
                }
                terminalActive={terminalActive}
                onTerminalChange={(active) => {
                  setTerminalTabs((previous) => {
                    const next = new Set(previous);
                    if (active) next.add(memberKey);
                    else next.delete(memberKey);
                    return next;
                  });
                }}
                tasks={visibleTasks}
                preview={preview}
                loading={tasksLoading}
                prompts={availableQuickPrompts}
                approvals={pendingApprovals}
                approvalNotes={approvalNotes}
                onApprovalNoteChange={(id, note) =>
                  setApprovalNotes((prev) => ({ ...prev, [id]: note }))
                }
                onResolveApproval={handleResolveApproval}
                onInspectDiff={worktree.inspectDiff}
                onMergeWorktree={worktree.mergeWorktree}
                onRollbackMerge={worktree.rollbackMerge}
                onStopTask={handleStopDockAgent}
                onSelect={handleSceneAgent}
                onOpenTask={openTaskDetail}
                onSettings={handleSceneConfigure}
                onAddSpecialist={() => setWorkbenchModal({ agentId: null })}
                onRefreshRoom={refreshRoom}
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
                  !lan.isLanClient ? () => setShowLanModal(true) : undefined
                }
              />
            )}
          </Suspense>
        </div>

        {canShowDock && !terminalActive && (
          <FloatingCommandDock
            preview={preview}
            isBuildingBroadcast={isBuildingBroadcast}
            visibleRoomsCount={visibleRooms.length}
            selectedRoom={selectedRoom}
            dockAgent={dockAgent}
            isPassThrough={isPassThrough}
            dispatching={!preview && !!runs[runKey]}
            activeWorkerTasks={activeWorkerTasks}
            tasks={visibleTasks}
            connection={connection}
            health={health}
            healthFailed={healthFailed}
            output={output}
            showOutput={showOutput}
            onToggleOutput={(next) =>
              setShowOutput((prev) => (next !== undefined ? next : !prev))
            }
            availableQuickPrompts={availableQuickPrompts}
            onSubmitPrompt={handleSubmitPrompt}
            onSaveQuickPrompt={handleSaveQuickPrompt}
            onResetDockSession={handleResetDockSession}
            onOpenAgentConfig={(targetAgentId) =>
              setWorkbenchModal({ agentId: targetAgentId, tab: "profile" })
            }
            onOpenTaskDetail={openTaskDetail}
            onOpenFeedback={() => openInspectorTab("feedback")}
            onOpenWorkflows={() => openInspectorTab("workflows")}
            onStopAgent={handleStopDockAgent}
            onReturnToLead={
              selectedRoom && isPassThrough && lead
                ? () => chooseAgent(selectedRoom.id, lead.id)
                : undefined
            }
            approvalPolicy={selectedRoom?.approvalPolicy}
            savingApprovalPolicy={savingApprovalPolicy}
            onChangeApprovalPolicy={handleChangeApprovalPolicy}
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
        onSelectAgent={handleSceneAgent}
        onOpenTaskDetail={openTaskDetail}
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
          setPreview(false);
          setView("workbench");
          setTab("overview");
          setShowCreate(false);
        }}
      />
    </div>
  );
}
