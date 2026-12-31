import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DropdownMenu } from "radix-ui";
import type {
  AgentProfile,
  ApprovalRequest,
  QuickPromptPreset,
  RoomConfig,
  TaskRecord,
  TerminalKind,
  EngineStates,
} from "@agent-office/shared";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  FolderClosed,
  GitBranch,
  History,
  LayoutGrid,
  MessageSquareText,
  Search,
  Settings2,
  Sparkles,
  SquareTerminal,
  Terminal,
  UserPlus,
  X,
} from "lucide-react";
import { api, type HealthResponse } from "../api/client";
import { ENGINE_LABELS } from "../engines";
import { STATUS_LABELS } from "../game/buildingModel";
import { resolveSpriteKey } from "../game/pixelSprites";
import { sampleTasks } from "../game/preview";
import { appendDraftPrompt } from "../store/draftStore";
import { useAgentRuntime } from "../store/officeStore";
import { ApprovalCards } from "./ApprovalCards";
import { Character } from "./Character";
import { isActiveTask, mergeTasks } from "./agentFeedbackModel";
import {
  assignApprovals,
  filterTurns,
  TURN_FILTERS,
  type TurnFilter,
} from "./memberWorkbenchModel";
import { groupDelegations, taskGoal } from "./taskPresentation";
import { Button } from "./ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { TeamPresetPicker } from "./TeamPresetPicker";
import { MAX_ROOM_AGENTS } from "./teamPresets";
import { WorkbenchTurn } from "./WorkbenchTurn";

const MemberTerminal = lazy(() => import("./MemberTerminal"));

/** Turns revealed at first and by each "load earlier" step. */
const PAGE_SIZE = 12;
const HISTORY_LIMIT = 100;
const NO_APPROVALS: ApprovalRequest[] = [];

interface Props {
  room: RoomConfig;
  agent?: AgentProfile;
  tasks: TaskRecord[];
  health?: HealthResponse | null;
  engines?: EngineStates;
  preview: boolean;
  /** Only successful submissions from this member's own composer follow a new turn. */
  submittedTaskId?: string;
  /** An explicit sidebar selection should reveal a turn once, even from a filtered transcript. */
  recentTurn?: { taskId: string };
  onRecentShown?: () => void;
  terminalActive: boolean;
  onTerminalChange: (active: boolean) => void;
  loading: boolean;
  prompts: QuickPromptPreset[];
  /** Pending approvals of this room; each one is answered inside the turn that asked. */
  approvals?: ApprovalRequest[];
  approvalNotes?: Record<string, string>;
  onApprovalNoteChange?: (approvalId: string, note: string) => void;
  onResolveApproval?: (
    approvalId: string,
    decision: "approved" | "rejected",
  ) => void;
  onInspectDiff?: (taskId: string) => void;
  onMergeWorktree?: (taskId: string) => Promise<void> | void;
  onRollbackMerge?: (taskId: string) => Promise<void> | void;
  onStopTask?: (taskId: string) => void;
  onSelect: (id: string) => void;
  onSettings: (id: string) => void;
  onAddSpecialist?: () => void;
  onRefreshRoom?: () => Promise<void>;
  onTasksChanged?: () => void;
  onOffice: () => void;
  onFeedback: () => void;
  onOpenTask: (id: string) => void;
}

const portrait = (a: AgentProfile) =>
  resolveSpriteKey(a.avatar?.sprite, a.roleType, a.provider);

function insertPrompt(prompt: string) {
  appendDraftPrompt(prompt);
  document.getElementById("office-instruction")?.focus();
}

function ConversationStart({
  room,
  agent,
  health,
  preview,
  prompts,
  history,
  onLoadHistory,
  onSelect,
  onAddSpecialist,
  onRefreshRoom,
  onOffice,
}: Props & {
  agent: AgentProfile;
  history: "unknown" | "loading" | "error" | "empty";
  onLoadHistory: () => void;
}) {
  const others = room.agents.filter((a) => a.id !== agent.id).slice(0, 4);
  const members = [...others];
  members.splice(Math.floor(members.length / 2), 0, agent);
  const isSoloLead =
    !preview && agent.id === room.leadAgentId && room.agents.length === 1;
  const canQuickAdd =
    !preview &&
    agent.id === room.leadAgentId &&
    room.agents.length > 1 &&
    room.agents.length < MAX_ROOM_AGENTS;
  return (
    <div className="bench-start m-auto flex w-full max-w-2xl flex-col items-center gap-3 px-4 py-6 text-center">
      <div
        className="flex items-end justify-center"
        role="group"
        aria-label="团队成员"
      >
        {members.map((member) =>
          member === agent ? (
            <Character
              key={member.id}
              id={portrait(member)}
              size={88}
              label={member.name}
            />
          ) : (
            <Button
              key={member.id}
              type="button"
              variant="ghost"
              className="h-auto px-0"
              title={member.name}
              aria-label={`切换到${member.name}`}
              onClick={() => onSelect(member.id)}
            >
              <Character id={portrait(member)} size={62} />
            </Button>
          ),
        )}
      </div>
      <div className="w-full">
        <h2 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
          与{agent.name}对话
        </h2>
        <p className="mt-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {agent.id === room.leadAgentId
            ? others.length
              ? `主管可以协调 ${room.agents.length - 1} 位专员共同完成任务`
              : "直接发送任务给主管，或一键组建多专员协作小队"
            : "指令将直接发送给这位成员"}
        </p>
      </div>
      {isSoloLead && onRefreshRoom && (
        <TeamPresetPicker
          room={room}
          health={health}
          onRefreshRoom={onRefreshRoom}
          onCustomAdd={onAddSpecialist}
        />
      )}
      {!preview && prompts.length > 0 && (
        <div
          className="mt-3 flex w-full max-w-sm flex-col gap-1"
          aria-label="常用指令"
        >
          {prompts.slice(0, 3).map((item) => (
            <Button
              key={item.id}
              size="sm"
              variant="ghost"
              className="h-10 justify-start gap-3 text-muted-foreground"
              type="button"
              title={item.prompt}
              onClick={() => insertPrompt(item.prompt)}
            >
              <Sparkles aria-hidden="true" className="text-brand" />
              <span className="truncate text-foreground">{item.label}</span>
              <ArrowUpRight className="ml-auto" aria-hidden="true" />
            </Button>
          ))}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        {canQuickAdd && onAddSpecialist && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onAddSpecialist}
            className="text-xs"
          >
            <UserPlus aria-hidden="true" />
            扩充团队 / 新增专员
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onOffice}
          className="text-xs"
        >
          <LayoutGrid aria-hidden="true" />
          进入 2D 办公室
        </Button>
        {!preview && history !== "empty" && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-xs text-muted-foreground"
            disabled={history === "loading"}
            onClick={onLoadHistory}
          >
            <History aria-hidden="true" />
            {history === "loading"
              ? "正在查找…"
              : history === "error"
                ? "读取失败，重试"
                : "查找更早的对话"}
          </Button>
        )}
      </div>
      {!preview && history === "empty" && (
        <p className="text-xs text-muted-foreground" role="status">
          这位成员还没有历史对话
        </p>
      )}
    </div>
  );
}

/** Live state of the member in the header, so a busy or queued member is visible at a glance. */
function MemberStatus({
  roomId,
  agentId,
  current,
  queued,
}: {
  roomId: string;
  agentId: string;
  current?: TaskRecord;
  queued: number;
}) {
  const runtime = useAgentRuntime(roomId, agentId);
  const busy =
    runtime &&
    runtime.status !== "idle" &&
    runtime.status !== "error" &&
    runtime.status !== "queued";
  const tone =
    current?.status === "waiting_approval" ||
    runtime?.status === "waiting_approval"
      ? "waiting"
      : busy || current
        ? "busy"
        : runtime?.status === "error"
          ? "error"
          : queued
            ? "queued"
            : "idle";
  const label = busy
    ? STATUS_LABELS[runtime.status]
    : current
      ? current.status === "waiting_approval"
        ? STATUS_LABELS.waiting_approval
        : STATUS_LABELS.thinking
      : runtime?.status === "error"
        ? STATUS_LABELS.error
        : queued
          ? "排队中"
          : STATUS_LABELS.idle;
  return (
    <span className={`bench-status is-${tone}`} role="status">
      <i aria-hidden="true" />
      {label}
      {queued > 0 && tone !== "queued" && ` · 排队 ${queued}`}
    </span>
  );
}

/**
 * A member's conversation. It starts from the snapshot's recent turns and pages into the
 * stored history on request; search and filters run over everything loaded so far.
 */
export function MemberWorkbench(props: Props) {
  const {
    room,
    agent,
    tasks,
    preview,
    loading,
    approvals = NO_APPROVALS,
    approvalNotes,
    onApprovalNoteChange,
    onResolveApproval,
    onInspectDiff,
    onMergeWorktree,
    onRollbackMerge,
    onStopTask,
    onFeedback,
    onSettings,
    onOffice,
    onOpenTask,
    terminalActive,
    onTerminalChange,
  } = props;
  const showTerminal = !preview && !!agent && terminalActive;
  const [launchKind, setLaunchKind] = useState<TerminalKind>();
  const openTerminal = (kind: TerminalKind) => {
    setLaunchKind(kind);
    onTerminalChange(true);
  };

  const [older, setOlder] = useState<TaskRecord[] | null>(null);
  const [historyState, setHistoryState] = useState<
    "idle" | "loading" | "error"
  >("idle");
  const historyRequest = useRef<Promise<TaskRecord[]> | null>(null);
  const [visible, setVisible] = useState(PAGE_SIZE);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TurnFilter>("all");
  const searchInput = useRef<HTMLInputElement>(null);

  const [byId, all, childrenByParent, agentsById] = useMemo(() => {
    const source = preview
      ? sampleTasks(room)
      : older
        ? mergeTasks(tasks, older)
        : tasks;
    const byId = new Map(source.map((task) => [task.id, task]));
    const agentsById = new Map(room.agents.map((a) => [a.id, a]));
    const childrenByParent = groupDelegations(source, room.id);
    // The lead thread is the goal inbox: direct assignments stay visible next to router goals.
    const all = source
      .filter(
        (task) =>
          task.roomId === room.id &&
          (task.agentId === agent?.id ||
            (agent?.id === room.leadAgentId &&
              task.routeMode === "pass_through" &&
              !task.parentTaskId &&
              !task.reviewOf &&
              !task.reworkOf)),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return [byId, all, childrenByParent, agentsById] as const;
  }, [room, agent, tasks, older, preview]);

  const isSpecialist = Boolean(agent && agent.id !== room.leadAgentId);
  const leadAgent = agentsById.get(room.leadAgentId);
  const delegatedContext = useMemo(() => {
    if (!isSpecialist) return undefined;
    for (let idx = all.length - 1; idx >= 0; idx -= 1) {
      const t = all[idx];
      if (t.routeMode === "delegated" && t.parentTaskId) {
        const parent = byId.get(t.parentTaskId);
        if (parent)
          return { parentId: parent.id, goal: taskGoal(parent, byId) };
      }
    }
    return undefined;
  }, [isSpecialist, all, byId]);

  const { recentTurn, onRecentShown } = props;
  const [appliedTurn, setAppliedTurn] = useState<Props["recentTurn"]>();
  // Reset a filtered transcript before committing it. The layout effect only needs to scroll.
  if (recentTurn && recentTurn !== appliedTurn) {
    const index = all.findIndex((task) => task.id === recentTurn.taskId);
    if (index >= 0) {
      setAppliedTurn(recentTurn);
      setSearchOpen(false);
      setQuery("");
      setFilter("all");
      setVisible(Math.max(visible, all.length - index));
    }
  }

  const filtering = searchOpen && (query.trim() !== "" || filter !== "all");
  const turns = useMemo(
    () =>
      filtering
        ? filterTurns(all, byId, { query, filter }, childrenByParent)
        : all.slice(-visible),
    [all, byId, filtering, query, filter, visible, childrenByParent],
  );
  const turnApprovals = useMemo(
    () =>
      preview || !agent
        ? new Map<string, ApprovalRequest[]>()
        : assignApprovals(
            approvals.filter((approval) => approval.roomId === room.id),
            turns,
            agent.id === room.leadAgentId ? "" : agent.id,
          ),
    [approvals, turns, agent, room.id, room.leadAgentId, preview],
  );
  const looseApprovals = turnApprovals.get("");
  const queued = all.filter((task) => task.status === "queued").length;
  const current = all
    .filter((task) => isActiveTask(task) && task.status !== "queued")
    .pop();

  function loadHistory() {
    if (!agent || preview || historyState === "loading") return;
    setHistoryState("loading");
    const pending = api.listTasks(room.id, HISTORY_LIMIT, {
      agentId: agent.id,
    });
    historyRequest.current = pending;
    pending.then(
      (list) => {
        if (pending !== historyRequest.current) return;
        setOlder(list);
        setHistoryState("idle");
      },
      () => {
        if (pending === historyRequest.current) setHistoryState("error");
      },
    );
  }

  const feed = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  // Static sample conversations should open on the goal, including on narrow screens.
  const follow = useRef(!preview);
  const [away, setAway] = useState(false);
  const [unseen, setUnseen] = useState(false);

  /** Distance from the bottom to restore once earlier turns have been prepended. */
  const anchor = useRef<number | null>(null);

  function showEarlier() {
    const scroller = feed.current;
    // Prepending must not pull the reader down to the newest turn, nor up to the oldest.
    follow.current = false;
    if (scroller) anchor.current = scroller.scrollHeight - scroller.scrollTop;
    if (all.length <= visible && !older) loadHistory();
    setVisible((count) => count + PAGE_SIZE);
  }

  function toggleSearch() {
    if (searchOpen) {
      setSearchOpen(false);
      setQuery("");
      setFilter("all");
      return;
    }
    setSearchOpen(true);
    // The snapshot only holds recent turns; a search should also reach the stored history.
    if (!preview && !older) loadHistory();
  }
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);

  function jumpToLatest() {
    const scroller = feed.current;
    if (!scroller) return;
    follow.current = true;
    scroller.scrollTop = scroller.scrollHeight;
    setAway(false);
    setUnseen(false);
  }

  // The socket snapshot and the POST receipt may arrive in either order.
  // Consume each local submission once, so later background activity never
  // drags a reader away from an older message or an active search.
  const followedSubmission = useRef<string | undefined>(undefined);
  const submittedTaskId = props.submittedTaskId;
  const submittedVisible = submittedTaskId && byId.has(submittedTaskId);
  useLayoutEffect(() => {
    if (
      !submittedTaskId ||
      !submittedVisible ||
      showTerminal ||
      preview ||
      followedSubmission.current === submittedTaskId
    )
      return;
    followedSubmission.current = submittedTaskId;
    anchor.current = null;
    setSearchOpen(false);
    setQuery("");
    setFilter("all");
    jumpToLatest();
  }, [submittedTaskId, submittedVisible, showTerminal, preview]);

  useLayoutEffect(() => {
    const scroller = feed.current;
    const content = transcript.current;
    if (!scroller || !content) return;
    // A full reply or a live CLI event may arrive after the snapshot has rendered.
    const followLatest = () => {
      if (follow.current) scroller.scrollTop = scroller.scrollHeight;
    };
    followLatest();
    const observer = new ResizeObserver(followLatest);
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [turns.length, showTerminal, filtering]);

  useLayoutEffect(() => {
    const scroller = feed.current;
    if (anchor.current === null || !scroller) return;
    // Wait for the stored history when the click had nothing left to reveal locally.
    if (historyState === "loading") return;
    scroller.scrollTop = scroller.scrollHeight - anchor.current;
    anchor.current = null;
  }, [turns.length, historyState]);

  useLayoutEffect(() => {
    const scroller = feed.current;
    if (!recentTurn || !scroller || showTerminal) return;
    if (appliedTurn !== recentTurn) {
      if (!props.loading) onRecentShown?.();
      return;
    }
    anchor.current = null;
    follow.current = false;
    const row = Array.from(
      scroller.querySelectorAll<HTMLElement>("[data-task-id]"),
    ).find((el) => el.dataset.taskId === recentTurn.taskId);
    if (row) {
      scroller.scrollTop +=
        row.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top -
        12;
      follow.current =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
      if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        row
          .querySelector(".bench-prompt")
          ?.animate(
            [
              { boxShadow: "0 0 0 3px var(--accent-soft)" },
              { boxShadow: "0 0 0 0 transparent" },
            ],
            { duration: 1200, easing: "ease-out" },
          );
      }
    }
    onRecentShown?.();
  }, [recentTurn, appliedTurn, onRecentShown, showTerminal, props.loading]);

  const newest = all[all.length - 1];
  const newestKey = newest ? `${newest.id}:${newest.status}` : "";
  const lastNewestKey = useRef(newestKey);
  useEffect(() => {
    if (lastNewestKey.current === newestKey) return;
    lastNewestKey.current = newestKey;
    if (!follow.current) setUnseen(true);
  }, [newestKey]);

  const canLoadEarlier =
    !preview && !filtering && (all.length > visible || !older);
  const handlers = {
    onOpenTask,
    engines: props.engines,
    onTasksChanged: props.onTasksChanged,
    onReuse: insertPrompt,
    onSelectAgent: props.onSelect,
    onInspectDiff,
    onMergeWorktree,
    onRollbackMerge,
    onStopTask,
    onApprovalNoteChange,
    onResolveApproval,
  };

  return (
    <Tabs
      className="member-bench min-h-0 flex-1 gap-0"
      aria-label="成员工作台"
      value={showTerminal ? "terminal" : "chat"}
      activationMode="manual"
      onValueChange={(value) =>
        value === "terminal" ? openTerminal("agent") : onTerminalChange(false)
      }
    >
      <header className="bench-header flex h-11 shrink-0 items-center gap-2 border-0 border-b border-solid border-border px-3 text-xs text-muted-foreground">
        <FolderClosed size={15} className="bench-folder" aria-hidden="true" />
        <span
          title={room.folderPath}
          className="bench-folder max-w-[28%] truncate"
        >
          {room.name}
        </span>
        {agent && (
          <>
            <ChevronRight
              size={13}
              className="bench-folder"
              aria-hidden="true"
            />
            <strong
              title={agent.name}
              className="truncate font-medium text-foreground"
            >
              {agent.name}
            </strong>
            {!showTerminal && (
              <>
                <span className="bench-model min-w-0 truncate">
                  {agent.model || ENGINE_LABELS[agent.provider]}
                </span>
                <MemberStatus
                  roomId={room.id}
                  agentId={agent.id}
                  current={preview ? undefined : current}
                  queued={preview ? 0 : queued}
                />
              </>
            )}
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {isSpecialist && leadAgent && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="bench-back-lead"
              title={`返回 ${leadAgent.name} 对话`}
              onClick={() => props.onSelect(leadAgent.id)}
            >
              <ArrowLeft aria-hidden="true" />
              <span>返回主管</span>
            </Button>
          )}
          {agent && (
            <>
              <div className="bench-modes">
                <TabsList aria-label="成员视图">
                  <TabsTrigger value="chat">
                    <MessageSquareText aria-hidden="true" />
                    对话
                  </TabsTrigger>
                  <TabsTrigger
                    value="terminal"
                    disabled={preview}
                    title={
                      preview
                        ? "退出预览后可用"
                        : "连接已有终端，或启动该成员的 CLI"
                    }
                  >
                    <SquareTerminal aria-hidden="true" />
                    终端
                  </TabsTrigger>
                </TabsList>
                {!showTerminal && !preview && (
                  <DropdownMenu.Root modal={false}>
                    <DropdownMenu.Trigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="选择终端类型"
                        title="选择终端类型"
                      >
                        <ChevronDown aria-hidden="true" />
                      </Button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        className="dock-quick-list bench-terminal-menu"
                        aria-label="终端类型"
                        sideOffset={6}
                        align="end"
                        collisionPadding={8}
                      >
                        <DropdownMenu.Label>
                          已有终端时继续连接
                        </DropdownMenu.Label>
                        <DropdownMenu.Item
                          onSelect={() => openTerminal("agent")}
                        >
                          <SquareTerminal size={15} aria-hidden="true" />
                          {ENGINE_LABELS[agent.provider]}
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          onSelect={() => openTerminal("shell")}
                        >
                          <Terminal size={15} aria-hidden="true" />
                          系统 Shell
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                )}
              </div>
              {!showTerminal && (
                <Button
                  variant="ghost"
                  type="button"
                  size="icon-sm"
                  className="bench-action"
                  aria-label={preview ? "搜索示例" : "搜索对话"}
                  title={preview ? "搜索示例" : "搜索对话"}
                  aria-pressed={searchOpen}
                  onClick={toggleSearch}
                >
                  <Search aria-hidden="true" />
                  <span>搜索</span>
                </Button>
              )}
              <Button
                variant="ghost"
                type="button"
                size="icon-sm"
                disabled={preview}
                className="bench-action"
                aria-label={preview ? "历史（退出预览后可用）" : "查看历史对话"}
                title={preview ? "退出预览后可用" : "查看历史对话"}
                onClick={preview ? undefined : onFeedback}
              >
                <History aria-hidden="true" />
                <span>历史</span>
              </Button>
              <Button
                variant="ghost"
                type="button"
                size="icon-sm"
                className="bench-action"
                disabled={preview}
                aria-label={preview ? "偏好设置（退出预览后可用）" : "成员设置"}
                title={preview ? "退出预览后可用" : "成员设置"}
                onClick={preview ? undefined : () => onSettings(agent.id)}
              >
                <Settings2 aria-hidden="true" />
                <span>偏好设置</span>
              </Button>
            </>
          )}
        </div>
      </header>
      {searchOpen && !showTerminal && (
        <div className="bench-search" role="search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchInput}
            type="search"
            aria-label="搜索对话内容"
            placeholder="搜索指令或回复"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                toggleSearch();
              }
            }}
          />
          <div className="bench-filters" role="group" aria-label="筛选对话">
            {TURN_FILTERS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="bench-search-count" role="status">
            {historyState === "loading"
              ? "正在读取历史…"
              : historyState === "error"
                ? "历史读取失败"
                : filtering
                  ? `${turns.length} 条`
                  : ""}
          </span>
          <Button
            variant="ghost"
            type="button"
            size="icon-xs"
            aria-label="关闭搜索"
            title="关闭搜索"
            onClick={toggleSearch}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      )}
      {agent && !preview && (
        <TabsContent value="terminal" className="min-h-0">
          <Suspense
            fallback={
              <p role="status" className="p-4 text-sm text-muted-foreground">
                正在加载终端…
              </p>
            }
          >
            <MemberTerminal
              roomId={room.id}
              agent={agent}
              initialKind={launchKind}
            />
          </Suspense>
        </TabsContent>
      )}
      <TabsContent
        value="chat"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
        style={{ overflowAnchor: away ? "auto" : "none" }}
        ref={feed}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          setAway(!follow.current);
          if (follow.current) setUnseen(false);
          if (anchor.current !== null)
            anchor.current = el.scrollHeight - el.scrollTop;
        }}
      >
        {!agent ? (
          <Button
            variant="outline"
            className="m-auto"
            type="button"
            onClick={onOffice}
          >
            进入办公室添加成员
          </Button>
        ) : turns.length || looseApprovals ? (
          <div
            ref={transcript}
            className="bench-transcript mx-auto w-full max-w-3xl px-4 py-2 sm:px-7"
            aria-label={filtering ? "搜索结果" : "最近对话"}
          >
            {isSpecialist && delegatedContext && leadAgent && (
              <div className="bench-delegated-pill-row">
                <button
                  type="button"
                  className="bench-delegated-pill"
                  onClick={() =>
                    preview
                      ? props.onSelect(leadAgent.id)
                      : onOpenTask(delegatedContext.parentId)
                  }
                  title={`关联主管任务：${delegatedContext.goal}`}
                >
                  <GitBranch size={13} aria-hidden="true" />
                  <span>主管派单</span>
                  <span aria-hidden="true">·</span>
                  <span className="bench-delegated-goal">
                    {delegatedContext.goal}
                  </span>
                </button>
              </div>
            )}
            {canLoadEarlier ? (
              <div className="bench-earlier">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={historyState === "loading"}
                  onClick={showEarlier}
                >
                  <History aria-hidden="true" />
                  {historyState === "loading"
                    ? "正在读取…"
                    : historyState === "error"
                      ? "读取失败，重试"
                      : "加载更早的对话"}
                </Button>
              </div>
            ) : (
              !preview &&
              !filtering &&
              all.length > PAGE_SIZE && (
                <p className="bench-earlier" role="status">
                  已显示全部 {all.length} 条对话
                </p>
              )
            )}
            {turns.map((task, i) => (
              <WorkbenchTurn
                key={task.id}
                task={task}
                byId={byId}
                agentsById={agentsById}
                delegatedChildren={
                  agent?.id === room.leadAgentId
                    ? childrenByParent.get(task.id)
                    : undefined
                }
                agent={agentsById.get(task.agentId) ?? agent}
                roomName={room.name}
                room={room}
                threadAgentId={agent.id}
                preview={preview}
                latest={!filtering && i === turns.length - 1}
                approvals={turnApprovals.get(task.id)}
                approvalNotes={approvalNotes}
                {...handlers}
              />
            ))}
            {looseApprovals && (
              <div className="bench-approval py-4">
                <ApprovalCards
                  preview={false}
                  roomName={room.name}
                  approvals={looseApprovals}
                  notes={approvalNotes ?? {}}
                  onNoteChange={(id, note) => onApprovalNoteChange?.(id, note)}
                  onResolve={(id, decision) =>
                    onResolveApproval?.(id, decision)
                  }
                />
              </div>
            )}
          </div>
        ) : filtering ? (
          <p className="m-auto text-sm text-muted-foreground" role="status">
            {historyState === "loading" ? "正在读取历史…" : "没有匹配的对话"}
          </p>
        ) : loading && !preview ? (
          <p className="m-auto text-muted-foreground" role="status">
            正在加载对话…
          </p>
        ) : (
          <ConversationStart
            {...props}
            agent={agent}
            history={
              historyState === "idle"
                ? older
                  ? "empty"
                  : "unknown"
                : historyState
            }
            onLoadHistory={loadHistory}
          />
        )}
        {away && turns.length > 0 && (
          <div className="bench-jump">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={jumpToLatest}
            >
              <ArrowDown aria-hidden="true" />
              {unseen ? "有新动态" : "回到最新"}
              {unseen && <i aria-hidden="true" />}
            </Button>
          </div>
        )}
      </TabsContent>
    </Tabs>
  );
}
