import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  ArrowUp,
  ListChecks,
  ListPlus,
  MessageSquareText,
  Monitor,
  RefreshCw,
  ShieldAlert,
  Square,
  SquareTerminal,
  Terminal,
} from "lucide-react";
import type {
  AgentProfile,
  ApprovalRequest,
  QuickPromptPreset,
  RoomConfig,
  TaskRecord,
  TerminalKind,
  TerminalSessionSummary,
} from "@agent-office/shared";
import { api } from "../api/client";
import { ENGINE_LABELS } from "../engines";
import { resolveSpriteKey } from "../game/pixelSprites";
import { useTaskReply } from "../hooks/useTaskReply";
import { setDraftPrompt, useDraftStore } from "../store/draftStore";
import { useAgentRuntime } from "../store/officeStore";
import { ApprovalCards } from "./ApprovalCards";
import { CollaborationMenu } from "./CollaborationMenu";
import {
  CollaborationHint,
  useCollaborationPreview,
} from "./CollaborationMode";
import { useCollaborationOptions } from "../store/uiPrefs";
import { Character } from "./Character";
import { CollaborationStatus } from "./CollaborationStatus";
import { DelegationTreeCard } from "./DelegationTreeCard";
import { FormattedMarkdown } from "./FormattedMarkdown";
import { Icon } from "./Icon";
import { isActiveTask } from "./agentFeedbackModel";
import { liveStep, TASK_LABELS, taskResult } from "./roleOverview";
import { mergeBlockReason, ReviewBadge } from "./TaskReviewPanel";
import { groupDelegations, taskGoal } from "./taskPresentation";
import { turnProgress } from "./memberWorkbenchModel";
import { DeliverySummaryButton } from "./DeliverySummarySheet";
import { Button } from "./ui/button";
import "../styles/lanMobile.css";

const MemberTerminal = lazy(() => import("./MemberTerminal"));
const Reply = memo(FormattedMarkdown);

type MobileTab = "agent" | "terminal" | "ops";

interface MobileTurnProps {
  task: TaskRecord;
  agent: AgentProfile;
  byId: Map<string, TaskRecord>;
  latest: boolean;
  childrenTasks?: TaskRecord[];
  agentsById: ReadonlyMap<string, AgentProfile>;
  onSelectAgent: (agentId: string) => void;
  onOpenTask: (taskId: string) => void;
}

function MobileTurn({
  task,
  agent,
  byId,
  latest,
  childrenTasks,
  agentsById,
  onSelectAgent,
  onOpenTask,
}: MobileTurnProps) {
  const active = isActiveTask(task);
  const { coordinating } = turnProgress(task, childrenTasks, byId);
  const runtime = useAgentRuntime(active ? task.roomId : undefined, agent.id);
  const step =
    runtime?.taskId === task.id ? liveStep(task, runtime) : undefined;
  const { detail } = useTaskReply(
    task,
    latest && task.status === "completed" && !task.error,
  );
  const replyText =
    (latest && task.status === "completed" && detail?.fullResponse) ||
    step ||
    taskResult(task, byId);

  return (
    <article className="mob-turn">
      <div className="mob-turn-goal">{taskGoal(task, byId)}</div>
      <div className="mob-turn-reply">
        <div className="mob-turn-meta">
          <strong>{agent.name}</strong>
          <span
            className={
              active || coordinating
                ? "is-live"
                : task.error
                  ? "is-err"
                  : undefined
            }
          >
            {coordinating ? "协作中" : TASK_LABELS[task.status]}
          </span>
          <time dateTime={task.createdAt}>
            {new Date(task.createdAt).toLocaleTimeString("zh-CN", {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
          <button
            type="button"
            className="mob-link-btn"
            onClick={() => onOpenTask(task.id)}
          >
            详情
          </button>
        </div>
        <CollaborationStatus
          task={task}
          agentsById={agentsById}
          byId={byId}
          onOpenTask={onOpenTask}
        />
        {replyText ? (
          <div className="mob-markdown">
            <Reply content={replyText} />
          </div>
        ) : (
          <p className="muted">{active ? "等待成员输出…" : "暂无回复内容"}</p>
        )}
        <DeliverySummaryButton
          task={task}
          byId={byId}
          hasChildren={Boolean(childrenTasks?.length)}
          onOpenTask={onOpenTask}
        />
        {childrenTasks && (
          <DelegationTreeCard
            parentTask={task}
            childrenTasks={childrenTasks}
            defaultCollapsed={!latest && !active && !coordinating}
            agentsById={agentsById}
            byId={byId}
            onSelectAgent={onSelectAgent}
            onOpenTask={onOpenTask}
          />
        )}
      </div>
    </article>
  );
}

function MemberChip({
  room,
  agent,
  selected,
  hasLiveTerminal,
  onSelect,
}: {
  room: RoomConfig;
  agent: AgentProfile;
  selected: boolean;
  hasLiveTerminal: boolean;
  onSelect: () => void;
}) {
  const runtime = useAgentRuntime(room.id, agent.id);
  const busy =
    runtime &&
    runtime.status !== "idle" &&
    runtime.status !== "error" &&
    runtime.status !== "queued";
  const waiting = runtime?.status === "waiting_approval";
  const isLead = agent.id === room.leadAgentId;

  return (
    <button
      type="button"
      className={`mob-member-chip${selected ? " is-selected" : ""}`}
      aria-pressed={selected}
      onClick={onSelect}
    >
      <Character
        id={resolveSpriteKey(
          agent.avatar?.sprite,
          agent.roleType,
          agent.provider,
        )}
        size={34}
      />
      <span className="mob-member-chip-text">
        <strong>
          {agent.name}
          {isLead && <em>主管</em>}
        </strong>
        <small>
          {waiting
            ? "待审批"
            : runtime?.status === "queued"
              ? "排队中"
              : busy
                ? "执行中"
                : hasLiveTerminal
                  ? "终端在线"
                  : ENGINE_LABELS[agent.provider]}
        </small>
      </span>
      <i
        className={`mob-dot${waiting ? " is-amber" : busy || hasLiveTerminal ? " is-green" : ""}`}
        aria-hidden="true"
      />
    </button>
  );
}

export interface MobileControllerProps {
  rooms: RoomConfig[];
  selectedRoom: RoomConfig | null;
  selectedAgent: AgentProfile | undefined;
  tasks: TaskRecord[];
  allApprovals: ApprovalRequest[];
  approvalNotes: Record<string, string>;
  onApprovalNoteChange: (id: string, note: string) => void;
  onResolveApproval: (id: string, decision: "approved" | "rejected") => void;
  connection: string;
  error?: string;
  onDismissError?: () => void;
  dispatching: boolean;
  broadcastMode: boolean;
  setBroadcastMode: (value: boolean) => void;
  receipt?: string;
  quickPrompts: QuickPromptPreset[];
  isLanClient: boolean;
  onSelectRoom: (roomId: string) => void;
  onSelectAgent: (roomId: string, agentId: string) => void;
  onSubmitPrompt: (prompt: string) => Promise<void>;
  onStopAgent: (taskId?: string) => void;
  onResetSession: () => void;
  onOpenTaskDetail: (taskId: string) => void;
  onInspectDiff: (taskId: string) => void;
  onMergeWorktree: (taskId: string) => Promise<void>;
  onExitMobileView: () => void;
  onLogoutLan?: () => Promise<void>;
}

/**
 * Dedicated thumb-friendly mobile remote controller for steering coding agents,
 * handling live approvals, and operating PTY terminals over LAN.
 */
export function MobileController({
  rooms,
  selectedRoom,
  selectedAgent,
  tasks,
  allApprovals,
  approvalNotes,
  onApprovalNoteChange,
  onResolveApproval,
  connection,
  error,
  onDismissError,
  dispatching,
  broadcastMode,
  setBroadcastMode,
  receipt,
  quickPrompts,
  isLanClient,
  onSelectRoom,
  onSelectAgent,
  onSubmitPrompt,
  onStopAgent,
  onResetSession,
  onOpenTaskDetail,
  onInspectDiff,
  onMergeWorktree,
  onExitMobileView,
  onLogoutLan,
}: MobileControllerProps) {
  const [tab, setTab] = useState<MobileTab>("agent");
  const feed = useRef<HTMLDivElement>(null);
  const memberStrip = useRef<HTMLDivElement>(null);
  const [terminalKind, setTerminalKind] = useState<TerminalKind>("agent");
  const [terminalMountKey, setTerminalMountKey] = useState(0);
  const [activeTerminals, setActiveTerminals] = useState<
    TerminalSessionSummary[]
  >([]);

  const prompt = useDraftStore((state) => state.prompt);
  const collaboration = useCollaborationOptions(selectedRoom);
  const hint = useCollaborationPreview(
    !broadcastMode && selectedAgent?.id === selectedRoom?.leadAgentId
      ? selectedRoom
      : null,
    prompt,
    collaboration,
    tasks,
  );
  const runtime = useAgentRuntime(selectedRoom?.id, selectedAgent?.id);
  const running =
    dispatching ||
    Boolean(
      !broadcastMode &&
      runtime &&
      runtime.status !== "idle" &&
      runtime.status !== "error",
    );

  // Poll live PTY terminal list so mobile badges reflect desktop/mobile sessions
  useEffect(() => {
    let cancelled = false;
    const loadTerminals = async () => {
      try {
        const list = await api.listActiveTerminals();
        if (!cancelled) setActiveTerminals(list);
      } catch {
        // Ignore transient network hiccups; connection status already reports it.
      }
    };
    void loadTerminals();
    const timer = setInterval(() => void loadTerminals(), 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [tab, selectedRoom?.id, selectedAgent?.id]);

  const liveTerminalSet = useMemo(
    () => new Set(activeTerminals.map((t) => `${t.roomId}:${t.agentId}`)),
    [activeTerminals],
  );

  const roomApprovals = useMemo(
    () =>
      selectedRoom
        ? allApprovals.filter((a) => a.roomId === selectedRoom.id)
        : allApprovals,
    [allApprovals, selectedRoom],
  );

  const [byId, memberTurns] = useMemo(() => {
    const map = new Map(tasks.map((t) => [t.id, t]));
    const list = tasks
      .filter(
        (t) => t.roomId === selectedRoom?.id && t.agentId === selectedAgent?.id,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-15);
    return [map, list] as const;
  }, [tasks, selectedRoom?.id, selectedAgent?.id]);

  const [assignments, agentsById] = useMemo(
    () =>
      [
        groupDelegations(tasks, selectedRoom?.id ?? ""),
        new Map(selectedRoom?.agents.map((agent) => [agent.id, agent])),
      ] as const,
    [tasks, selectedRoom],
  );

  const newest = memberTurns.at(-1)?.id;
  useLayoutEffect(() => {
    const el = feed.current;
    if (el && newest && !broadcastMode) {
      // Start at the newest goal even when the conversation history is taller than the screen.
      const last = el.lastElementChild;
      el.scrollTop = last ? el.scrollHeight - last.clientHeight - 20 : 0;
    }
  }, [tab, newest, broadcastMode]);
  useLayoutEffect(() => {
    memberStrip.current
      ?.querySelector('[aria-pressed="true"]')
      ?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
  }, [selectedAgent?.id, selectedRoom?.id, broadcastMode]);

  const roomTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.roomId === selectedRoom?.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 25),
    [tasks, selectedRoom?.id],
  );

  const stopTask =
    running && !dispatching && !broadcastMode && runtime?.taskId
      ? memberTurns.find(
          (task) =>
            task.id === runtime.taskId &&
            (task.status === "running" || task.status === "waiting_approval"),
        )
      : undefined;

  function handleSend(e: FormEvent) {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (
      !trimmed ||
      hint?.error ||
      dispatching ||
      (!broadcastMode && !selectedAgent)
    )
      return;
    void onSubmitPrompt(trimmed);
  }

  function switchTerminalKind(kind: TerminalKind) {
    setTerminalKind(kind);
    setTerminalMountKey((k) => k + 1);
  }

  const currentMemberTerminal = activeTerminals.find(
    (t) => t.roomId === selectedRoom?.id && t.agentId === selectedAgent?.id,
  );

  return (
    <div className="mob-shell">
      <header className="mob-topbar">
        <div className="mob-room-picker">
          <span
            className={`mob-conn-dot ${connection === "实时连接" ? "is-online" : "is-offline"}`}
            title={connection}
          />
          {rooms.length > 0 ? (
            <select
              aria-label="选择工作区或全楼群发"
              value={broadcastMode ? "__broadcast__" : (selectedRoom?.id ?? "")}
              onChange={(e) => {
                const val = e.target.value;
                if (val === "__broadcast__") {
                  setBroadcastMode(true);
                  setTab("agent");
                } else {
                  setBroadcastMode(false);
                  onSelectRoom(val);
                }
              }}
            >
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}（{r.agents.length}人）
                </option>
              ))}
              {rooms.length > 1 && (
                <option value="__broadcast__">
                  全楼群发（全部 {rooms.length} 位主管）
                </option>
              )}
            </select>
          ) : (
            <strong>暂无工作区</strong>
          )}
        </div>

        <div className="mob-top-actions">
          <button
            type="button"
            className="mob-icon-btn"
            onClick={onExitMobileView}
            title="切换到完整桌面工作台视图"
            aria-label="切换到桌面视图"
          >
            <Monitor size={16} aria-hidden="true" />
            <span>桌面版</span>
          </button>
          {isLanClient && onLogoutLan && (
            <button
              type="button"
              className="mob-icon-btn"
              onClick={() => void onLogoutLan()}
              title="退出当前手机配对"
              aria-label="退出手机配对"
            >
              <Icon name="logout" size={15} />
            </button>
          )}
        </div>
      </header>

      {connection !== "实时连接" && (
        <div className="mob-conn-banner" role="status">
          {connection} · 正在同步主机最新状态…
        </div>
      )}

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={onDismissError}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {allApprovals.length > 0 && (tab !== "ops" || !roomApprovals.length) && (
        <button
          type="button"
          className="mob-approval-alert"
          onClick={() => {
            setBroadcastMode(false);
            if (!roomApprovals.length) onSelectRoom(allApprovals[0].roomId);
            setTab("ops");
          }}
        >
          <ShieldAlert size={16} aria-hidden="true" />
          <span>
            {roomApprovals.length
              ? `当前工作区有 ${roomApprovals.length} 项待审批`
              : `其他工作区有 ${allApprovals.length} 项待审批`}
            ，点击查看
          </span>
        </button>
      )}

      {!broadcastMode && selectedRoom && (
        <div
          className="mob-member-strip"
          ref={memberStrip}
          role="group"
          aria-label="切换控制成员"
        >
          {selectedRoom.agents.map((agent) => (
            <MemberChip
              key={agent.id}
              room={selectedRoom}
              agent={agent}
              selected={agent.id === selectedAgent?.id}
              hasLiveTerminal={liveTerminalSet.has(
                `${selectedRoom.id}:${agent.id}`,
              )}
              onSelect={() => onSelectAgent(selectedRoom.id, agent.id)}
            />
          ))}
        </div>
      )}

      <main className="mob-stage">
        {!selectedRoom ? (
          <div className="mob-empty-state">
            <Character id="lead" size={76} />
            <h2>主机尚未创建工作区</h2>
            <p>请在电脑端点击「新建工作区」选择一个本地项目目录。</p>
          </div>
        ) : tab === "agent" ? (
          <section className="mob-agent-pane" aria-label="智能体远程对话与调度">
            <div className="mob-feed" ref={feed}>
              {broadcastMode ? (
                <div className="mob-empty-state">
                  <Icon name="building" size={32} />
                  <h2>全楼主管群发模式</h2>
                  <p>
                    发送指令将同步派发给全部 {rooms.length} 个工作区的统筹主管。
                  </p>
                </div>
              ) : selectedAgent && memberTurns.length > 0 ? (
                memberTurns.map((task, idx) => (
                  <MobileTurn
                    key={task.id}
                    task={task}
                    agent={selectedAgent}
                    byId={byId}
                    latest={idx === memberTurns.length - 1}
                    childrenTasks={assignments.get(task.id)}
                    agentsById={agentsById}
                    onSelectAgent={(id) => onSelectAgent(selectedRoom.id, id)}
                    onOpenTask={onOpenTaskDetail}
                  />
                ))
              ) : (
                <div className="mob-empty-state">
                  {selectedAgent && (
                    <Character
                      id={resolveSpriteKey(
                        selectedAgent.avatar?.sprite,
                        selectedAgent.roleType,
                        selectedAgent.provider,
                      )}
                      size={72}
                    />
                  )}
                  <h2>
                    {selectedAgent
                      ? `遥控 ${selectedAgent.name}`
                      : "请选择一位成员"}
                  </h2>
                  <p>
                    {selectedAgent?.id === selectedRoom.leadAgentId
                      ? "描述目标，自动选择协作方式，或在下方手动切换。"
                      : "指令将直接发给这位专员。"}
                  </p>
                </div>
              )}
            </div>

            {!broadcastMode && selectedAgent && (
              <div className="mob-quick-strip">
                {selectedAgent.id === selectedRoom.leadAgentId && (
                  <CollaborationMenu
                    key={selectedRoom.id}
                    room={selectedRoom}
                  />
                )}
                {quickPrompts.slice(0, 4).map((qp) => (
                  <button
                    key={qp.id}
                    type="button"
                    className="mob-prompt-pill"
                    onClick={() =>
                      setDraftPrompt(
                        prompt ? `${prompt}\n${qp.prompt}` : qp.prompt,
                      )
                    }
                  >
                    {qp.label}
                  </button>
                ))}
                <button
                  type="button"
                  className="mob-prompt-pill is-muted"
                  onClick={onResetSession}
                  disabled={running}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  轻装新会话
                </button>
              </div>
            )}

            {receipt &&
              (receipt.includes("\n") ? (
                <details className="mob-receipt" key={receipt}>
                  <summary>{receipt.split("\n", 1)[0]}</summary>
                  {receipt.slice(receipt.indexOf("\n") + 1)}
                </details>
              ) : (
                <p className="mob-receipt" role="status">
                  {receipt}
                </p>
              ))}
            <CollaborationHint value={hint} />
            <form
              className="mob-composer"
              onSubmit={handleSend}
              aria-busy={dispatching}
            >
              <textarea
                rows={2}
                value={prompt}
                onChange={(e) => setDraftPrompt(e.target.value)}
                placeholder={
                  broadcastMode
                    ? `向全部 ${rooms.length} 位主管群发任务…`
                    : running
                      ? "输入下一条指令加入队列…"
                      : selectedAgent?.id === selectedRoom.leadAgentId
                        ? `给主管 ${selectedAgent.name} 发送任务目标…`
                        : `给专员 ${selectedAgent?.name ?? ""} 发送直通指令…`
                }
                aria-label="远程任务指令输入"
              />
              {stopTask && (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="mob-stop-btn"
                  onClick={() => onStopAgent(stopTask.id)}
                >
                  <Square size={13} fill="currentColor" aria-hidden="true" />
                  停止
                </Button>
              )}
              {(!stopTask || prompt.trim()) && (
                <button
                  type="submit"
                  className="mob-send-btn"
                  disabled={
                    dispatching ||
                    !prompt.trim() ||
                    !!hint?.error ||
                    (!broadcastMode && !selectedAgent)
                  }
                  aria-label={
                    dispatching ? "正在提交" : running ? "加入队列" : "发送指令"
                  }
                >
                  {running ? (
                    <ListPlus size={18} aria-hidden="true" />
                  ) : (
                    <ArrowUp size={18} strokeWidth={2.3} aria-hidden="true" />
                  )}
                </button>
              )}
            </form>
          </section>
        ) : tab === "terminal" ? (
          <section className="mob-terminal-pane" aria-label="成员远程终端">
            {selectedAgent ? (
              <>
                <div className="mob-term-mode-bar">
                  <div
                    className="mob-term-kind-switch"
                    role="group"
                    aria-label="终端模式启动切换"
                  >
                    <button
                      type="button"
                      disabled={
                        Boolean(currentMemberTerminal) &&
                        currentMemberTerminal?.kind !== "agent"
                      }
                      title={
                        currentMemberTerminal &&
                        currentMemberTerminal.kind !== "agent"
                          ? "当前已运行系统 Shell，关闭终端后可切换至 AI CLI"
                          : undefined
                      }
                      aria-pressed={
                        (currentMemberTerminal?.kind ?? terminalKind) ===
                        "agent"
                      }
                      onClick={() => switchTerminalKind("agent")}
                    >
                      <SquareTerminal size={13} aria-hidden="true" />
                      {ENGINE_LABELS[selectedAgent.provider]}
                    </button>
                    <button
                      type="button"
                      disabled={
                        Boolean(currentMemberTerminal) &&
                        currentMemberTerminal?.kind !== "shell"
                      }
                      title={
                        currentMemberTerminal &&
                        currentMemberTerminal.kind !== "shell"
                          ? "当前已运行 AI CLI，关闭终端后可切换至系统 Shell"
                          : undefined
                      }
                      aria-pressed={
                        (currentMemberTerminal?.kind ?? terminalKind) ===
                        "shell"
                      }
                      onClick={() => switchTerminalKind("shell")}
                    >
                      <Terminal size={13} aria-hidden="true" />
                      系统 Shell
                    </button>
                  </div>
                  <span className="mob-term-hint">
                    {currentMemberTerminal
                      ? "已连接主机常驻会话"
                      : "独立于自动派单"}
                  </span>
                </div>
                <div className="mob-term-body">
                  <Suspense
                    fallback={
                      <p className="p-4 text-sm text-muted-foreground">
                        正在加载远程终端…
                      </p>
                    }
                  >
                    <MemberTerminal
                      key={`${selectedRoom.id}:${selectedAgent.id}:${terminalMountKey}`}
                      roomId={selectedRoom.id}
                      agent={selectedAgent}
                      initialKind={terminalKind}
                      mobileMode
                    />
                  </Suspense>
                </div>
              </>
            ) : (
              <div className="mob-empty-state">
                <p>请先在上方选择要连接终端的成员</p>
              </div>
            )}
          </section>
        ) : (
          <section className="mob-ops-pane" aria-label="人工审批与任务动态">
            {roomApprovals.length > 0 && (
              <div className="mob-ops-block">
                <h3>待处理人工审批（{roomApprovals.length}）</h3>
                <ApprovalCards
                  preview={false}
                  roomName={selectedRoom.name}
                  approvals={roomApprovals}
                  notes={approvalNotes}
                  onNoteChange={onApprovalNoteChange}
                  onResolve={onResolveApproval}
                />
              </div>
            )}

            <div className="mob-ops-block">
              <h3>工作区近期任务（{roomTasks.length}）</h3>
              {roomTasks.length === 0 ? (
                <p className="muted">当前工作区暂无任务记录。</p>
              ) : (
                <ul className="mob-task-list">
                  {roomTasks.map((t) => {
                    const canMerge =
                      Boolean(t.worktreeBranch) && !mergeBlockReason(t);
                    return (
                      <li key={t.id} className="mob-task-card">
                        <div className="mob-task-top">
                          <strong>{t.agentName}</strong>
                          <span
                            className={`badge ${
                              isActiveTask(t)
                                ? "badge-emerald"
                                : t.status === "failed" ||
                                    t.status === "stalled"
                                  ? "badge-danger"
                                  : "badge-neutral"
                            }`}
                          >
                            {TASK_LABELS[t.status]}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="mob-task-goal"
                          onClick={() => onOpenTaskDetail(t.id)}
                        >
                          {taskGoal(t, byId)}
                        </button>
                        <div className="mob-task-actions">
                          <ReviewBadge
                            task={t}
                            onOpen={() => onOpenTaskDetail(t.id)}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => onOpenTaskDetail(t.id)}
                          >
                            任务详情
                          </Button>
                          {t.worktreeBranch && (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={() => onInspectDiff(t.id)}
                            >
                              查看 Diff
                            </Button>
                          )}
                          {canMerge && (
                            <Button
                              type="button"
                              size="xs"
                              onClick={() => void onMergeWorktree(t.id)}
                            >
                              合并分支
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        )}
      </main>

      <nav className="mob-bottom-nav" aria-label="掌上遥控主导航">
        <button
          type="button"
          aria-pressed={tab === "agent"}
          onClick={() => setTab("agent")}
        >
          <MessageSquareText size={18} aria-hidden="true" />
          <span>智能体</span>
        </button>
        <button
          type="button"
          aria-pressed={tab === "terminal"}
          disabled={broadcastMode}
          onClick={() => {
            setBroadcastMode(false);
            setTab("terminal");
          }}
        >
          <SquareTerminal size={18} aria-hidden="true" />
          <span>终端</span>
          {currentMemberTerminal && <i className="mob-nav-badge is-green" />}
        </button>
        <button
          type="button"
          aria-pressed={tab === "ops"}
          onClick={() => setTab("ops")}
        >
          <ListChecks size={18} aria-hidden="true" />
          <span>动态与审批</span>
          {allApprovals.length > 0 && (
            <em className="mob-nav-count">{allApprovals.length}</em>
          )}
        </button>
      </nav>
    </div>
  );
}
