import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  AgentProfile,
  AgentWorkStatus,
  GoalListItem,
  RoomConfig,
  TaskRecord,
} from "@agent-office/shared";
import { Bell, FolderPlus, SquarePen } from "lucide-react";
import { useGoalIndex } from "../hooks/useGoalThread";
import { GoalRows } from "./GoalRows";
import { Icon, type IconName } from "./Icon";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./ui/tooltip";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Character } from "./Character";
import { buildingFloors } from "../game/buildingModel";
import { resolveSpriteKey } from "../game/pixelSprites";
import { useAgentRuntime, useOfficeStore } from "../store/officeStore";
import {
  clampSidebarWidth,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useUiPrefs,
  type SidebarSort,
  type ThemePreference,
} from "../store/uiPrefs";
import type { InspectorTab } from "./InspectorDrawer";
import "../styles/workspaceSidebar.css";

export interface WorkspaceSidebarProps {
  rooms: RoomConfig[];
  /** Recent tasks of every room, newest first or unsorted. */
  tasks: TaskRecord[];
  selectedRoom: RoomConfig | null;
  selectedAgentId?: string;
  terminalActive: boolean;
  preview: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onRoom: (id: string) => void;
  onAgent: (roomId: string, agentId: string) => void;
  onInspect: (tab: InspectorTab) => void;
  onRecent: (task: GoalListItem) => void;
  goalId?: string | null;
  readingConversation: boolean;
  onNewGoal: () => void;
  onCreate: () => void;
  onOpenPalette: () => void;
  onTogglePreview: () => void;
  /** Omitted in read-only preview, which hides the per-member settings action. */
  onConfigureAgent?: (roomId: string, agentId: string) => void;
  /** Resolves to whether the new name was saved; omitted in preview. */
  onRenameRoom?: (roomId: string, name: string) => Promise<boolean>;
  onRemoveRoom?: (roomId: string) => void;
  onOpenLibrary?: () => void;
  onOpenLan?: () => void;
  pendingApprovalCount?: number;
  onOpenApprovals?: () => void;
  onOpenNotifications?: () => void;
}

const tools: [InspectorTab, IconName, string][] = [
  ["overview", "clock", "任务动态"],
  ["feedback", "message", "员工反馈"],
  ["workflows", "branch", "工作流"],
  ["files", "file", "文件与日志"],
];

const SORT_LABEL: Record<SidebarSort, string> = {
  floor: "按楼层",
  recent: "最近活跃",
  name: "按名称",
  custom: "自定义顺序",
};

const THEME_LABEL: Record<ThemePreference, [string, IconName]> = {
  light: ["浅色", "sun"],
  dark: ["深色", "moon"],
  system: ["跟随系统", "monitor"],
};

const TERMINAL = new Set(["completed", "failed", "cancelled", "stalled"]);

const normalize = (v: string) =>
  v.trim().toLocaleLowerCase().replace(/\\/g, "/");

const memberKey = (roomId: string, agentId: string) => `${roomId}:${agentId}`;

const goalKey = (roomId: string, id: string) =>
  JSON.stringify(["goal", roomId, id]);

/** Attribute a completed assignment or review to its original conversation. */
function owningGoal(task: TaskRecord, byId: ReadonlyMap<string, TaskRecord>) {
  let current = task;
  const visited = new Set<string>();
  while (!visited.has(current.id)) {
    visited.add(current.id);
    const source = current.reviewOf ?? current.reworkOf ?? current.parentTaskId;
    if (!source) return current.goalId ?? current.id;
    const parent = byId.get(source);
    if (!parent || parent.roomId !== task.roomId) return undefined;
    current = parent;
  }
  return undefined;
}

const sortMembers = (room: RoomConfig) =>
  [...room.agents].sort(
    (a, b) =>
      Number(b.id === room.leadAgentId) - Number(a.id === room.leadAgentId),
  );

const STATUS_LABEL: Partial<
  Record<AgentWorkStatus, { label: string; tone: string }>
> = {
  thinking: { label: "思考中", tone: "busy" },
  queued: { label: "排队中", tone: "queued" },
  reading: { label: "阅读中", tone: "busy" },
  writing: { label: "编写中", tone: "busy" },
  running_cmd: { label: "执行中", tone: "busy" },
  calling_mcp: { label: "调用工具", tone: "busy" },
  delegating: { label: "派单中", tone: "busy" },
  waiting_approval: { label: "待审批", tone: "approval" },
  error: { label: "异常", tone: "error" },
};

function MemberRow({
  room,
  agent,
  active,
  unread,
  terminalActive,
  onSelect,
  onConfigure,
}: {
  room: RoomConfig;
  agent: AgentProfile;
  active: boolean;
  unread: boolean;
  terminalActive: boolean;
  onSelect: () => void;
  onConfigure?: () => void;
}) {
  const runtime = useAgentRuntime(room.id, agent.id);
  const status = runtime ? STATUS_LABEL[runtime.status] : undefined;
  const isLead = agent.id === room.leadAgentId;
  const sprite = resolveSpriteKey(
    agent.avatar?.sprite,
    agent.roleType,
    agent.provider,
  );
  return (
    <div className="sb-member-item">
      <button
        type="button"
        className="sb-member"
        data-nav="member"
        aria-pressed={active}
        title={`与 ${agent.name} 对话 · ${agent.title}${status ? ` · ${status.label}` : ""}${unread ? " · 有新完成的任务" : ""}`}
        onClick={onSelect}
      >
        <span className="sb-portrait" data-sprite={sprite}>
          <Character id={sprite} size={36} />
        </span>
        <span className="sb-member-name">{agent.name}</span>
        <span className="sb-member-title">{agent.title}</span>
        {status ? (
          <span className="sb-member-status" data-tone={status.tone}>
            <i aria-hidden="true" />
            {status.label}
          </span>
        ) : active ? (
          <span className="sb-member-meta">
            <Icon name={terminalActive ? "terminal" : "message"} size={13} />
          </span>
        ) : (
          isLead && <span className="sb-member-meta">主管</span>
        )}
        {unread && (
          <span className="sb-unread" role="img" aria-label="有新完成的任务" />
        )}
      </button>
      {onConfigure && (
        <button
          type="button"
          className="sb-member-action"
          aria-label={`${agent.name} 的成员设置`}
          title="成员设置"
          onClick={onConfigure}
        >
          <Icon name="settings" size={13} />
        </button>
      )}
    </div>
  );
}

const BUSY_STATUSES = new Set<AgentWorkStatus>([
  "thinking",
  "reading",
  "writing",
  "running_cmd",
  "calling_mcp",
  "delegating",
]);

/** Folded folders hide member rows, so the folder itself surfaces running and blocked members. */
function FolderActivity({ room }: { room: RoomConfig }) {
  // A string selector keeps the subscription stable, so unrelated frames do not re-render the row.
  const summary = useOfficeStore((state) => {
    let busy = 0;
    let queued = 0;
    let approval = 0;
    let error = 0;
    for (const agent of room.agents) {
      const status = state.agentStates[memberKey(room.id, agent.id)]?.status;
      if (status === "waiting_approval") approval += 1;
      else if (status === "queued") queued += 1;
      else if (status === "error") error += 1;
      else if (status && BUSY_STATUSES.has(status)) busy += 1;
    }
    return `${busy}:${approval}:${error}:${queued}`;
  });
  const [busy, approval, error, queued] = summary.split(":").map(Number);
  const parts = [
    approval && `${approval} 位待审批`,
    error && `${error} 位异常`,
    busy && `${busy} 位运行中`,
    queued && `${queued} 位排队中`,
  ].filter(Boolean);
  if (!parts.length) return null;
  // Show the item that most needs attention; the tooltip lists the full breakdown.
  const [tone, label] = approval
    ? ["approval", `${approval} 待审批`]
    : error
      ? ["error", `${error} 异常`]
      : busy
        ? ["busy", `${busy} 运行中`]
        : ["queued", `${queued} 排队中`];
  return (
    <span
      className="sb-member-status"
      data-tone={tone}
      title={parts.join("，")}
    >
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

function SettingsMenu({
  trigger,
  side,
  preview,
  onOpenPalette,
  onTogglePreview,
  onOpenLibrary,
  onOpenLan,
  onOpenNotifications,
}: {
  trigger: ReactNode;
  side: "top" | "right";
  preview: boolean;
  onOpenPalette: () => void;
  onTogglePreview: () => void;
  onOpenLibrary?: () => void;
  onOpenLan?: () => void;
  onOpenNotifications?: () => void;
}) {
  const theme = useUiPrefs((s) => s.theme);
  const setTheme = useUiPrefs((s) => s.setTheme);
  const width = useUiPrefs((s) => s.sidebarWidth);
  const setWidth = useUiPrefs((s) => s.setSidebarWidth);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent side={side} align="start" className="w-56">
        <DropdownMenuLabel>外观</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={theme}
          onValueChange={(v) => setTheme(v as ThemePreference)}
        >
          {(Object.keys(THEME_LABEL) as ThemePreference[]).map((key) => (
            <DropdownMenuRadioItem key={key} value={key}>
              <Icon name={THEME_LABEL[key][1]} size={14} />
              {THEME_LABEL[key][0]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {onOpenNotifications && (
          <DropdownMenuItem onSelect={onOpenNotifications}>
            <Bell size={14} aria-hidden="true" />
            通知设置
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={onOpenPalette}>
          <Icon name="search" size={14} />
          命令面板
          <DropdownMenuShortcut>Ctrl K</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!onOpenLibrary} onSelect={onOpenLibrary}>
          <Icon name="layers" size={14} />
          公共能力库
        </DropdownMenuItem>
        {onOpenLan && (
          <DropdownMenuItem onSelect={onOpenLan}>
            <Icon name="smartphone" size={14} />
            手机局域网连接
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={onTogglePreview}>
          <Icon name="preview" size={14} />
          {preview ? "退出预览" : "只读设计预览"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={width === null}
          onSelect={() => setWidth(null)}
        >
          <Icon name="panel-left" size={14} />
          重置侧栏宽度
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Moves focus through visible rows like a tree; buttons keep their own click semantics. */
function handleTreeKeys(
  e: React.KeyboardEvent<HTMLElement>,
  setFolder: (roomId: string, open: boolean) => void,
) {
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-nav]")];
  const el = document.activeElement as HTMLElement | null;
  const index = el ? rows.indexOf(el) : -1;
  if (index < 0 || !el) return;
  const focus = (target?: HTMLElement | null) => {
    if (!target) return;
    e.preventDefault();
    target.focus();
  };
  const isFolder = el.dataset.nav === "folder";
  const roomId = el.dataset.room;
  const expanded = el.getAttribute("aria-expanded") === "true";
  switch (e.key) {
    case "ArrowDown":
      return focus(rows[index + 1]);
    case "ArrowUp":
      return focus(rows[index - 1]);
    case "Home":
      return focus(rows[0]);
    case "End":
      return focus(rows[rows.length - 1]);
    case "ArrowRight":
      if (isFolder && roomId && !expanded) {
        e.preventDefault();
        setFolder(roomId, true);
      } else if (isFolder) focus(rows[index + 1]);
      return;
    case "ArrowLeft":
      if (isFolder && roomId && expanded) {
        e.preventDefault();
        setFolder(roomId, false);
      } else if (!isFolder)
        focus(
          el
            .closest(".sb-folder")
            ?.querySelector<HTMLElement>('[data-nav="folder"]'),
        );
      return;
  }
}

export function WorkspaceSidebar({
  rooms,
  tasks,
  selectedRoom,
  selectedAgentId,
  terminalActive,
  preview,
  collapsed,
  onToggle,
  onRoom,
  onAgent,
  onInspect,
  onRecent,
  goalId,
  readingConversation,
  onNewGoal,
  onCreate,
  onOpenPalette,
  onTogglePreview,
  onConfigureAgent,
  onRenameRoom,
  onRemoveRoom,
  onOpenLibrary,
  onOpenLan,
  pendingApprovalCount = 0,
  onOpenApprovals,
  onOpenNotifications,
}: WorkspaceSidebarProps) {
  const navRef = useRef<HTMLElement>(null);
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  // Escape unmounts the input, and some engines still deliver its blur; that must not save.
  const renameCancelled = useRef(false);
  const renameFocus = useRef(false);
  const [drag, setDrag] = useState<{
    id: string;
    over?: string;
    after?: boolean;
  } | null>(null);
  const folders = useUiPrefs((s) => s.folders);
  const pinned = useUiPrefs((s) => s.pinned);
  const sort = useUiPrefs((s) => s.sort);
  const order = useUiPrefs((s) => s.order);
  const seen = useUiPrefs((s) => s.seen);
  const seenSince = useUiPrefs((s) => s.seenSince);
  const sidebarWidth = useUiPrefs((s) => s.sidebarWidth);
  const { setFolder, togglePin, setSort, setOrder, markSeen, setSidebarWidth } =
    useUiPrefs.getState();
  const q = normalize(query);
  const goals = useGoalIndex(rooms, tasks, query, preview);
  const [teams, setTeams] = useState<Record<string, boolean>>({});

  const activeKey =
    readingConversation &&
    !preview &&
    selectedRoom &&
    selectedAgentId &&
    goalId !== null
      ? goalId
        ? goalKey(selectedRoom.id, goalId)
        : memberKey(selectedRoom.id, selectedAgentId)
      : undefined;
  const activity = useMemo(() => {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const unread = new Set<string>();
    const unreadGoals = new Set<string>();
    const roomActive = new Map<string, string>();
    let lastViewed = "";
    for (const task of tasks) {
      const touched = task.completedAt ?? task.createdAt;
      if ((roomActive.get(task.roomId) ?? "") < touched)
        roomActive.set(task.roomId, touched);
      if (
        preview ||
        !TERMINAL.has(task.status) ||
        !task.completedAt ||
        task.completedAt <= seenSince
      )
        continue;
      const member = memberKey(task.roomId, task.agentId);
      const root = owningGoal(task, byId);
      const thread = root && goalKey(task.roomId, root);
      if (activeKey && (member === activeKey || thread === activeKey)) {
        if (lastViewed < task.completedAt) lastViewed = task.completedAt;
        continue;
      }
      if (
        task.completedAt <= (seen[member] ?? "") ||
        (thread && task.completedAt <= (seen[thread] ?? ""))
      )
        continue;
      unread.add(member);
      if (root) unreadGoals.add(root);
    }
    return { lastViewed, unread, unreadGoals, roomActive };
  }, [tasks, preview, seen, seenSince, activeKey]);

  // A goal reads replies from all its participants without acknowledging their
  // work on unrelated goals. The blank composer reads nothing.
  useEffect(() => {
    if (activeKey && activity.lastViewed)
      markSeen(activeKey, activity.lastViewed);
  }, [activeKey, activity.lastViewed, markSeen]);

  const isUnread = (roomId: string, agentId: string) =>
    activity.unread.has(memberKey(roomId, agentId));

  const floors = buildingFloors(rooms);
  const rank = new Map(order.map((id, i) => [id, i]));
  const ordered = [...floors].sort((a, b) => {
    const pin =
      Number(pinned.includes(b.room.id)) - Number(pinned.includes(a.room.id));
    if (pin) return pin;
    if (sort === "name")
      return a.room.name.localeCompare(b.room.name, "zh-Hans-CN");
    if (sort === "recent") {
      const at = (r: RoomConfig) =>
        activity.roomActive.get(r.id) ?? r.updatedAt;
      return at(b.room).localeCompare(at(a.room));
    }
    if (sort === "custom")
      return (
        (rank.get(a.room.id) ?? Infinity) - (rank.get(b.room.id) ?? Infinity)
      );
    return 0;
  });
  const displayIds = ordered.map(({ room }) => room.id);

  const tree = ordered.flatMap(({ room, floor }) => {
    const members = sortMembers(room);
    if (!q) return [{ room, floor, members, forced: false }];
    if (normalize(`${room.name}\n${room.folderPath}`).includes(q))
      return [{ room, floor, members, forced: true }];
    const matched = members.filter((a) =>
      normalize(`${a.name}\n${a.title}`).includes(q),
    );
    return matched.length || goals.groups.has(room.id)
      ? [{ room, floor, members: matched, forced: true }]
      : [];
  });

  const move = (id: string, target: string, after: boolean) => {
    if (id === target) return;
    const next = displayIds.filter((x) => x !== id);
    const at = next.indexOf(target);
    if (at < 0) return;
    next.splice(after ? at + 1 : at, 0, id);
    setOrder(next);
  };
  const shift = (id: string, delta: number) => {
    const index = displayIds.indexOf(id);
    const target = displayIds[index + delta];
    if (target) move(id, target, delta > 0);
  };

  // The width lives on the shell so the header brand column stays aligned with the sidebar.
  useLayoutEffect(() => {
    const shell = navRef.current?.closest<HTMLElement>(".office-shell");
    if (!shell) return;
    if (!collapsed && sidebarWidth)
      shell.style.setProperty("--left-w", `${sidebarWidth}px`);
    else shell.style.removeProperty("--left-w");
  }, [collapsed, sidebarWidth]);

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const nav = navRef.current;
    const shell = nav?.closest<HTMLElement>(".office-shell");
    if (!nav || !shell || e.button !== 0) return;
    e.preventDefault();
    const left = nav.getBoundingClientRect().left;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("sb-resizing");
    let width = nav.offsetWidth;
    const onMove = (ev: PointerEvent) => {
      width = clampSidebarWidth(ev.clientX - left);
      shell.style.setProperty("--left-w", `${width}px`);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("sb-resizing");
      setSidebarWidth(width);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };

  const commitRename = async (room: RoomConfig) => {
    if (renameCancelled.current) return;
    const name = draftName.trim();
    if (!name || name === room.name || !onRenameRoom) {
      setRenaming(null);
      return;
    }
    if (await onRenameRoom(room.id, name)) setRenaming(null);
  };

  const desktop = Boolean(window.agentOfficeDesktop?.isDesktop);
  const settingsProps = {
    preview,
    onOpenPalette,
    onTogglePreview,
    onOpenLibrary,
    onOpenLan,
    onOpenNotifications,
  };

  return (
    <nav ref={navRef} className="studio-sidebar" aria-label="工作区导航">
      {collapsed && (
        <TooltipProvider delayDuration={350}>
          <div className="sb-rail">
            <button
              type="button"
              aria-label="工作区列表"
              title="工作区列表"
              aria-pressed={!collapsed}
              onClick={onToggle}
            >
              <Icon name="layers" size={17} />
            </button>
            <button
              type="button"
              aria-label="新目标"
              title="新目标"
              disabled={preview || !selectedRoom}
              aria-current={goalId === null ? "page" : undefined}
              onClick={onNewGoal}
            >
              <SquarePen size={17} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="命令面板"
              title="命令面板 (Ctrl K)"
              onClick={onOpenPalette}
            >
              <Icon name="search" size={17} />
            </button>
            {onOpenApprovals && pendingApprovalCount > 0 && (
              <button
                type="button"
                className="sb-rail-pending"
                aria-label={`待我处理（${pendingApprovalCount} 项）`}
                title={`待我处理（${pendingApprovalCount} 项）`}
                disabled={preview}
                onClick={onOpenApprovals}
              >
                <Icon name="shield" size={17} />
                <span aria-hidden="true">{pendingApprovalCount}</span>
              </button>
            )}
            {tools.map(([tab, icon, label]) => (
              <Tooltip key={tab}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={label}
                    disabled={!selectedRoom || (preview && tab !== "overview")}
                    onClick={() => onInspect(tab)}
                  >
                    <Icon name={icon} size={17} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right" sideOffset={6}>
                  {label}
                </TooltipContent>
              </Tooltip>
            ))}
            <div className="sb-rail-bottom">
              <button
                type="button"
                title="新建工作区"
                aria-label="新建工作区"
                onClick={onCreate}
                disabled={preview}
              >
                <Icon name="plus" size={17} />
              </button>
              <SettingsMenu
                side="right"
                {...settingsProps}
                trigger={
                  <button type="button" aria-label="设置" title="设置">
                    <Icon name="settings" size={17} />
                  </button>
                }
              />
            </div>
          </div>
        </TooltipProvider>
      )}
      {!collapsed && (
        <div className="sb-content">
          <div className="sb-nav">
            <button
              type="button"
              className="sb-nav-row sb-create"
              disabled={preview || !selectedRoom}
              title={
                selectedRoom
                  ? `在${selectedRoom.name}中开始新目标`
                  : "请先选择工作区"
              }
              onClick={onNewGoal}
              aria-current={goalId === null ? "page" : undefined}
            >
              <SquarePen size={17} aria-hidden="true" />
              <span>新目标</span>
            </button>
            <button
              type="button"
              className="sb-nav-row"
              disabled={preview}
              title={preview ? "预览模式不可新建" : "新建工作区"}
              onClick={onCreate}
            >
              <FolderPlus size={17} aria-hidden="true" />
              <span>新建工作区</span>
            </button>
            <button
              type="button"
              className="sb-nav-row"
              title="搜索命令、工作区、成员或任务"
              onClick={onOpenPalette}
            >
              <Icon name="search" size={15} />
              <span>搜索</span>
              <kbd>Ctrl K</kbd>
            </button>
            {onOpenApprovals && (
              <button
                type="button"
                className={`sb-nav-row${pendingApprovalCount > 0 ? " is-pending-inbox" : ""}`}
                disabled={preview}
                title={
                  pendingApprovalCount > 0
                    ? `有 ${pendingApprovalCount} 项待处理事项`
                    : "暂无待处理事项"
                }
                onClick={onOpenApprovals}
              >
                <Icon name="shield" size={15} />
                <span>待我处理</span>
                {pendingApprovalCount > 0 && (
                  <strong className="sb-pending-pill">
                    {pendingApprovalCount}
                  </strong>
                )}
              </button>
            )}
            <button
              type="button"
              className="sb-nav-row"
              disabled={!selectedRoom}
              onClick={() => onInspect("overview")}
            >
              <Icon name="clock" size={17} />
              <span>任务动态</span>
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="sb-nav-row"
                  aria-label="更多工具"
                >
                  <Icon name="layers" size={17} />
                  <span>更多工具</span>
                  <Icon name="chevron-right" size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                side="right"
                sideOffset={5}
                className="w-44"
              >
                {tools.slice(1).map(([tab, icon, label]) => (
                  <DropdownMenuItem
                    key={tab}
                    disabled={!selectedRoom || preview}
                    onSelect={() => onInspect(tab)}
                  >
                    <Icon name={icon} size={16} />
                    {label}
                  </DropdownMenuItem>
                ))}
                {preview && (
                  <DropdownMenuLabel>退出预览后可用</DropdownMenuLabel>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <label className="sb-search">
            <Icon name="search" size={14} />
            <input
              type="search"
              aria-label="筛选目标、成员或工作区"
              placeholder="筛选目标、成员或工作区"
              maxLength={200}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !e.nativeEvent.isComposing)
                  setQuery("");
              }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="sb-scroll">
            <section className="sb-tree" aria-label="工作区列表">
              <h2>
                工作区
                {rooms.length > 0 && <span>{rooms.length}</span>}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className="sb-head-action"
                      aria-label={`排序方式：${SORT_LABEL[sort]}`}
                      title={`排序：${SORT_LABEL[sort]}`}
                    >
                      <Icon name="sort" size={13} />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuLabel>排序方式</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={sort}
                      onValueChange={(v) => setSort(v as SidebarSort)}
                    >
                      {(Object.keys(SORT_LABEL) as SidebarSort[]).map((key) => (
                        <DropdownMenuRadioItem key={key} value={key}>
                          {SORT_LABEL[key]}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="leading-snug">
                      拖动工作区可自定义顺序，置顶的工作区始终在最前。
                    </DropdownMenuLabel>
                  </DropdownMenuContent>
                </DropdownMenu>
              </h2>
              <ul
                aria-label="工作区与成员"
                onKeyDown={(e) => handleTreeKeys(e, setFolder)}
              >
                {tree.map(({ room, floor, members, forced }) => {
                  const selected = room.id === selectedRoom?.id;
                  // A new profile can start in an empty preset room. Keep its most
                  // recent real project reachable until the user explicitly folds it.
                  const recentRoom =
                    room.id === goals.latestRoomId &&
                    (!selectedRoom || !goals.groups.has(selectedRoom.id));
                  const open =
                    forced || (folders[room.id] ?? (selected || recentRoom));
                  const groupId = `sb-room-${room.id}`;
                  const rows = goals.groups.get(room.id);
                  const showMembers =
                    !rows?.length ||
                    !!q ||
                    (teams[room.id] ?? (!selected || goalId === undefined));
                  const isPinned = pinned.includes(room.id);
                  const folderUnread = room.agents.some((a) =>
                    isUnread(room.id, a.id),
                  );
                  const position = displayIds.indexOf(room.id);
                  const dropEdge =
                    drag && drag.over === room.id && drag.id !== room.id
                      ? drag.after
                        ? "after"
                        : "before"
                      : undefined;
                  return (
                    <li
                      key={room.id}
                      className="sb-folder"
                      data-drop={dropEdge}
                      data-dragging={drag?.id === room.id || undefined}
                      onDragOver={(e) => {
                        if (!drag || drag.id === room.id) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        const box = e.currentTarget.getBoundingClientRect();
                        const after = e.clientY > box.top + box.height / 2;
                        if (drag.over !== room.id || drag.after !== after)
                          setDrag({ ...drag, over: room.id, after });
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (drag?.over) move(drag.id, drag.over, !!drag.after);
                        setDrag(null);
                      }}
                    >
                      <div
                        className="sb-folder-item"
                        draggable={!q && renaming !== room.id}
                        onDragStart={(e) => {
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", room.id);
                          setDrag({ id: room.id });
                        }}
                        onDragEnd={() => setDrag(null)}
                      >
                        {renaming === room.id ? (
                          <form
                            className="sb-rename"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void commitRename(room);
                            }}
                          >
                            <Icon name="folder" size={15} />
                            <input
                              aria-label={`重命名工作区 ${room.name}`}
                              value={draftName}
                              maxLength={60}
                              onFocus={(e) => e.currentTarget.select()}
                              onChange={(e) => setDraftName(e.target.value)}
                              onBlur={() => void commitRename(room)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  renameCancelled.current = true;
                                  setRenaming(null);
                                }
                              }}
                            />
                          </form>
                        ) : (
                          <button
                            type="button"
                            className="sb-folder-row"
                            data-nav="folder"
                            data-room={room.id}
                            aria-pressed={selected}
                            aria-expanded={open}
                            aria-controls={open ? groupId : undefined}
                            title={`${floor}F ${room.name}\n${room.folderPath}\n${room.agents.length} 位成员${folderUnread ? "\n有新完成的任务" : ""}`}
                            onClick={() => {
                              if (!selected) {
                                onRoom(room.id);
                                if (!open) setFolder(room.id, true);
                              } else if (!forced) setFolder(room.id, !open);
                            }}
                          >
                            <span className="sb-folder-icon" aria-hidden="true">
                              <span className="sb-folder-glyph">
                                <Icon
                                  name={open ? "folder-open" : "folder"}
                                  size={15}
                                />
                              </span>
                              <span className="sb-folder-chevron">
                                <Icon
                                  name={open ? "chevron-down" : "chevron-right"}
                                  size={14}
                                />
                              </span>
                            </span>
                            <span className="sb-floor-name">{room.name}</span>
                            {isPinned && (
                              <span className="sb-pin" title="已置顶">
                                <Icon name="pin" size={11} />
                              </span>
                            )}
                            <FolderActivity room={room} />
                            {folderUnread && (
                              <span
                                className="sb-unread"
                                role="img"
                                aria-label="有新完成的任务"
                              />
                            )}
                            <span className="sb-floor-no">{floor}F</span>
                          </button>
                        )}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              className="sb-folder-action"
                              aria-label={`${room.name} 的更多操作`}
                              title="更多操作"
                            >
                              <Icon name="more" size={14} />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="start"
                            onCloseAutoFocus={(e) => {
                              // Returning focus to the trigger would blur and submit the rename field.
                              if (!renameFocus.current) return;
                              renameFocus.current = false;
                              e.preventDefault();
                              navRef.current
                                ?.querySelector<HTMLInputElement>(
                                  ".sb-rename input",
                                )
                                ?.focus();
                            }}
                          >
                            <DropdownMenuItem
                              onSelect={() => togglePin(room.id)}
                            >
                              <Icon
                                name={isPinned ? "pin-off" : "pin"}
                                size={14}
                              />
                              {isPinned ? "取消置顶" : "置顶"}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={!onRenameRoom}
                              onSelect={() => {
                                renameCancelled.current = false;
                                renameFocus.current = true;
                                setDraftName(room.name);
                                setRenaming(room.id);
                              }}
                            >
                              <Icon name="pencil" size={14} />
                              重命名
                            </DropdownMenuItem>
                            {desktop && (
                              <DropdownMenuItem
                                disabled={preview}
                                onSelect={() =>
                                  void window.agentOfficeDesktop?.openPath(
                                    room.folderPath,
                                  )
                                }
                              >
                                <Icon name="folder-open" size={14} />
                                在资源管理器中打开
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                              onSelect={() =>
                                void navigator.clipboard
                                  ?.writeText(room.folderPath)
                                  .catch(() => undefined)
                              }
                            >
                              <Icon name="copy" size={14} />
                              复制文件夹路径
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              disabled={position <= 0}
                              onSelect={() => shift(room.id, -1)}
                            >
                              <Icon name="arrow-up" size={14} />
                              上移
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={position >= displayIds.length - 1}
                              onSelect={() => shift(room.id, 1)}
                            >
                              <Icon name="arrow-down" size={14} />
                              下移
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              disabled={!onRemoveRoom}
                              onSelect={() => onRemoveRoom?.(room.id)}
                            >
                              <Icon name="trash" size={14} />
                              移除工作区
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                      {open && (
                        <div id={groupId}>
                          {!!rows?.length && (
                            <GoalRows
                              room={room}
                              rows={rows}
                              unread={activity.unreadGoals}
                              search={!!q}
                              active={
                                selected ? (goalId ?? undefined) : undefined
                              }
                              onOpen={(goal) => {
                                setFolder(room.id, true);
                                onRecent(goal);
                              }}
                            />
                          )}
                          {!!rows?.length && !q && (
                            <button
                              type="button"
                              data-nav="members"
                              className="sb-team-toggle"
                              aria-expanded={showMembers}
                              aria-label={`${room.name} 的成员`}
                              onClick={() =>
                                setTeams((prev) => ({
                                  ...prev,
                                  [room.id]: !showMembers,
                                }))
                              }
                            >
                              <Icon
                                name={
                                  showMembers ? "chevron-down" : "chevron-right"
                                }
                                size={13}
                              />
                              成员 <span>{members.length}</span>
                            </button>
                          )}
                          {showMembers && members.length > 0 && (
                            <ul className="sb-folder-members">
                              {members.map((agent) => (
                                <li key={agent.id}>
                                  <MemberRow
                                    room={room}
                                    agent={agent}
                                    active={
                                      selected &&
                                      goalId === undefined &&
                                      agent.id === selectedAgentId
                                    }
                                    unread={isUnread(room.id, agent.id)}
                                    terminalActive={terminalActive}
                                    onSelect={() => onAgent(room.id, agent.id)}
                                    onConfigure={
                                      onConfigureAgent &&
                                      (() =>
                                        onConfigureAgent(room.id, agent.id))
                                    }
                                  />
                                </li>
                              ))}
                            </ul>
                          )}
                          {!room.agents.length && (
                            <div className="sb-folder-empty">暂无成员</div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {tree.length === 0 &&
                !goals.loading &&
                !goals.error &&
                (rooms.length ? (
                  <p className="sb-empty">没有匹配的目标、成员或工作区</p>
                ) : (
                  <div className="sb-empty">
                    <p>还没有工作区</p>
                    <span>选择一个本地文件夹，为它配置主管和专员。</span>
                    {!preview && (
                      <button
                        type="button"
                        className="sb-empty-cta"
                        onClick={onCreate}
                      >
                        <Icon name="plus" size={14} />
                        新建工作区
                      </button>
                    )}
                  </div>
                ))}
            </section>
            {goals.loading && q && (
              <p className="sb-goal-status" role="status">
                正在查找目标…
              </p>
            )}
            {(goals.hasMore || goals.error) && (
              <button
                type="button"
                className="sb-older-goals"
                disabled={goals.loading}
                onClick={goals.loadMore}
              >
                {goals.loading
                  ? "正在加载…"
                  : goals.error
                    ? "读取目标失败，重试"
                    : "加载更早的目标"}
              </button>
            )}
          </div>
          <div className="sb-footer">
            <SettingsMenu
              side="top"
              {...settingsProps}
              trigger={
                <button type="button" className="sb-tool-btn">
                  <Icon name="settings" size={15} />
                  <span>设置</span>
                </button>
              }
            />
          </div>
          <div
            className="sb-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧栏宽度，双击恢复默认"
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            aria-valuenow={sidebarWidth ?? undefined}
            tabIndex={0}
            title="拖动调整宽度，双击恢复默认"
            onPointerDown={startResize}
            onDoubleClick={() => setSidebarWidth(null)}
            onKeyDown={(e) => {
              const base = sidebarWidth ?? navRef.current?.offsetWidth ?? 280;
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                setSidebarWidth(base + (e.key === "ArrowRight" ? 16 : -16));
              } else if (e.key === "Enter" || e.key === "Home") {
                e.preventDefault();
                setSidebarWidth(null);
              }
            }}
          />
        </div>
      )}
    </nav>
  );
}
