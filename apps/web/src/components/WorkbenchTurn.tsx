import { memo, useEffect, useState } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  TaskRecord,
  EngineStates,
  RoomConfig,
} from "@agent-office/shared";
import {
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  GitBranch,
  Link2,
  MessageCircleReply,
  Pencil,
  RotateCcw,
  Square,
} from "lucide-react";
import { resolveSpriteKey } from "../game/pixelSprites";
import { useTaskReply } from "../hooks/useTaskReply";
import { useAgentRuntime, useRoomEvents } from "../store/officeStore";
import { ApprovalCards } from "./ApprovalCards";
import { Character } from "./Character";
import { DeliverySummaryButton } from "./DeliverySummarySheet";
import { CollaborationStatus } from "./CollaborationStatus";
import { DelegationTreeCard } from "./DelegationTreeCard";
import { FormattedMarkdown } from "./FormattedMarkdown";
import { isActiveTask } from "./agentFeedbackModel";
import {
  formatElapsed,
  hasWorktree,
  stepTrail,
  turnDuration,
  turnOrigin,
  turnProgress,
} from "./memberWorkbenchModel";
import {
  liveStep,
  sanitizeSummary,
  TASK_LABELS,
  taskResult,
} from "./roleOverview";
import { reviewHandoff, taskGoal } from "./taskPresentation";
import { resolveUpstreamDeps } from "./taskLineageModel";
import { mergeBlockReason } from "./TaskReviewPanel";
import { Button } from "./ui/button";
import {
  EngineTag,
  PeerRows,
  ReassignButtons,
  SummarizeButton,
} from "./TaskFlow";

const Reply = memo(FormattedMarkdown);
const COPIED_MS = 1600;

function TurnTime({ value }: { value: string }) {
  const date = new Date(value);
  return (
    <time dateTime={value} title={date.toLocaleString("zh-CN")}>
      {date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
    </time>
  );
}

export interface TurnHandlers {
  engines?: EngineStates;
  onTasksChanged?: () => void;
  onOpenTask: (id: string) => void;
  /** Puts an earlier instruction back into the composer. */
  onReuse: (prompt: string) => void;
  onContinueGoal?: (task: TaskRecord) => void;
  onSelectAgent?: (agentId: string) => void;
  onInspectDiff?: (taskId: string) => void;
  onMergeWorktree?: (taskId: string) => Promise<void> | void;
  onRollbackMerge?: (taskId: string) => Promise<void> | void;
  onStopTask?: (taskId: string) => void;
  onApprovalNoteChange?: (approvalId: string, note: string) => void;
  onResolveApproval?: (
    approvalId: string,
    decision: "approved" | "rejected",
  ) => void;
}

interface Props extends TurnHandlers {
  task: TaskRecord;
  agent: AgentProfile;
  roomName: string;
  room?: RoomConfig;
  /** Member whose thread is open; differs from the speaker on direct lead-thread goals. */
  threadAgentId?: string;
  byId: Map<string, TaskRecord>;
  agentsById?: ReadonlyMap<string, AgentProfile>;
  delegatedChildren?: TaskRecord[];
  preview: boolean;
  /** The newest turn always shows its complete reply. */
  latest: boolean;
  approvals?: ApprovalRequest[];
  approvalNotes?: Record<string, string>;
}

function useNow(enabled: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

function FullReply({
  task,
  onText,
}: {
  task: TaskRecord;
  onText: (text: string) => void;
}) {
  const { detail, error } = useTaskReply(task);
  const text = detail?.fullResponse || sanitizeSummary(task.summary);
  const loaded = detail?.fullResponse;
  useEffect(() => {
    if (loaded) onText(loaded);
  }, [loaded, onText]);
  return (
    <>
      {text && <Reply content={text} />}
      {error && (
        <p className="text-xs text-destructive" role="alert">
          未能读取完整回复，打开任务详情可重试。
        </p>
      )}
    </>
  );
}

/** Recent steps of a running turn. Only running turns subscribe to the room's event stream. */
function LiveSteps({ task, step }: { task: TaskRecord; step?: string }) {
  const events = useRoomEvents(task.roomId);
  const trail = stepTrail(task, events);
  // After a reload the event buffer is empty, while the snapshot still knows the current step.
  const steps =
    step && trail[trail.length - 1] !== step ? [...trail, step] : trail;
  if (!steps.length) {
    return (
      <p className="bench-waiting" role="status">
        {task.status === "queued" ? "排队等待执行…" : "正在处理…"}
      </p>
    );
  }
  return (
    <ol className="bench-steps" aria-label="执行步骤">
      {steps.map((text, index) => (
        <li
          key={`${index}:${text}`}
          aria-current={index === steps.length - 1 ? "step" : undefined}
        >
          {text}
        </li>
      ))}
    </ol>
  );
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      onClick={() => {
        // The Clipboard API is missing on plain-HTTP LAN pages.
        const write = navigator.clipboard?.writeText(text);
        if (!write) setState("failed");
        else
          write.then(
            () => setState("done"),
            () => setState("failed"),
          );
      }}
    >
      {state === "done" ? (
        <Check aria-hidden="true" />
      ) : (
        <Copy aria-hidden="true" />
      )}
      <span>
        {state === "done"
          ? "已复制"
          : state === "failed"
            ? "复制失败"
            : "复制回复"}
      </span>
    </Button>
  );
}

/** One instruction and the member's answer, with the actions that apply to that task. */
export function WorkbenchTurn({
  task,
  agent,
  roomName,
  room,
  threadAgentId,
  byId,
  agentsById,
  delegatedChildren,
  engines,
  onTasksChanged,
  preview,
  latest,
  approvals,
  approvalNotes,
  onOpenTask,
  onReuse,
  onContinueGoal,
  onSelectAgent,
  onInspectDiff,
  onMergeWorktree,
  onRollbackMerge,
  onStopTask,
  onApprovalNoteChange,
  onResolveApproval,
}: Props) {
  const active = isActiveTask(task);
  const { coordinating } = turnProgress(task, delegatedChildren, byId);
  const live = active && !preview;
  const runtime = useAgentRuntime(live ? task.roomId : undefined, task.agentId);
  const step =
    runtime?.taskId === task.id ? liveStep(task, runtime) : undefined;
  const threadRoot = task.goalId ? byId.get(task.goalId) : task;
  const result = taskResult(task, byId);
  const origin = turnOrigin(task);
  const goal = taskGoal(task, byId);
  const now = useNow(live);
  const duration = turnDuration(task, now);
  const handoff = active ? undefined : reviewHandoff(task);
  const upstreamDeps = resolveUpstreamDeps(task, byId);
  const peerChildren = delegatedChildren?.filter((child) => child.peer) ?? [];
  const parentTask = task.parentTaskId
    ? byId.get(task.parentTaskId)
    : undefined;
  const sourceLinkId = task.reviewOf ?? task.reworkOf ?? task.parentTaskId;
  const settledWorktree =
    !preview && hasWorktree(task) && !task.reviewOf && !active;
  const mergeReason = settledWorktree ? mergeBlockReason(task) : undefined;

  const hasFullReply =
    !preview && task.status === "completed" && !task.reviewOf && !task.error;
  const [expanded, setExpanded] = useState(false);
  const [fullText, setFullText] = useState("");
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  const showFull = hasFullReply && (latest || expanded);
  const copyText = (showFull && fullText) || result || "";

  return (
    <article
      data-task-id={task.id}
      className="bench-turn flex min-w-0 flex-col gap-4 py-4 [overflow-wrap:anywhere]"
    >
      <div className="flex max-w-[88%] flex-col items-end gap-1.5 self-end text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          {origin && <span>{origin}</span>}
          <TurnTime value={task.createdAt} />
        </div>
        <div className="bench-prompt max-w-full whitespace-pre-wrap">
          {goal}
        </div>
      </div>
      <div className="flex min-w-0 items-start gap-2">
        <Character
          id={resolveSpriteKey(
            agent.avatar?.sprite,
            agent.roleType,
            agent.provider,
          )}
          size={40}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-h-8 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <strong className="font-semibold text-foreground">
              {agent.name}
            </strong>
            <EngineTag task={task} />
            {threadAgentId &&
              task.agentId !== threadAgentId &&
              onSelectAgent && (
                <button
                  type="button"
                  className="flow-recipient"
                  onClick={() => onSelectAgent(task.agentId)}
                >
                  发给 {agent.name}
                </button>
              )}
            <TurnTime value={task.completedAt ?? task.createdAt} />
            <span
              className={
                active || coordinating
                  ? "text-brand"
                  : task.error
                    ? "text-destructive"
                    : undefined
              }
            >
              {coordinating ? "协作中" : TASK_LABELS[task.status]}
            </span>
            {!preview && duration !== undefined && (
              <span className="tabular-nums">
                {task.status === "queued"
                  ? "已等待 "
                  : active
                    ? "已用时 "
                    : "用时 "}
                {formatElapsed(duration)}
              </span>
            )}
            {!preview && handoff && (
              <span className="bench-handoff">{handoff}</span>
            )}
            {!preview && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onOpenTask(task.id)}
              >
                任务详情
                <ChevronRight aria-hidden="true" />
              </Button>
            )}
          </div>
          {!preview && (sourceLinkId || upstreamDeps.length > 0) && (
            <div className="bench-lineage-strip" aria-label="任务交接链路">
              {sourceLinkId && (
                <button
                  type="button"
                  className="bench-lineage-chip"
                  onClick={() => onOpenTask(sourceLinkId)}
                  title="打开关联上游任务详情"
                >
                  <GitBranch size={11} aria-hidden="true" />
                  <span>
                    {task.reviewOf
                      ? "原任务"
                      : task.reworkOf
                        ? "返工原任务"
                        : parentTask
                          ? `来自 ${parentTask.agentName}`
                          : "查看上级任务"}
                  </span>
                </button>
              )}
              {upstreamDeps.map((dep) => (
                <button
                  key={dep.id}
                  type="button"
                  className="bench-lineage-chip"
                  onClick={() => onOpenTask(dep.id)}
                  title={`前置依赖：${dep.agentName} · ${dep.goal}`}
                >
                  <Link2 size={11} aria-hidden="true" />
                  <span>依赖 {dep.agentName}</span>
                </button>
              ))}
            </div>
          )}
          {room && (
            <ReassignButtons
              room={room}
              task={task}
              engines={engines}
              tasks={[...byId.values()]}
              onChanged={onTasksChanged}
            />
          )}
          <CollaborationStatus
            task={task}
            agentsById={agentsById}
            byId={byId}
            preview={preview}
            onOpenTask={onOpenTask}
          />
          {live ? (
            <LiveSteps task={task} step={step} />
          ) : showFull ? (
            <FullReply
              key={task.completedAt}
              task={task}
              onText={setFullText}
            />
          ) : (
            result && <Reply content={result} />
          )}
          <PeerRows tasks={peerChildren} onOpenTask={onOpenTask} />
          <DeliverySummaryButton
            task={task}
            byId={byId}
            preview={preview}
            hasChildren={Boolean(delegatedChildren?.length)}
            onOpenTask={onOpenTask}
          />
          {delegatedChildren && delegatedChildren.length > 0 && agentsById && (
            <DelegationTreeCard
              parentTask={task}
              childrenTasks={delegatedChildren}
              agentsById={agentsById}
              room={room}
              onTasksChanged={onTasksChanged}
              byId={byId}
              preview={preview}
              onOpenTask={onOpenTask}
              onSelectAgent={onSelectAgent}
              onInspectDiff={onInspectDiff}
              onMergeWorktree={onMergeWorktree}
              onRollbackMerge={onRollbackMerge}
            />
          )}
          {!preview && approvals && approvals.length > 0 && (
            <div className="bench-approval">
              <ApprovalCards
                preview={false}
                roomName={roomName}
                approvals={approvals}
                notes={approvalNotes ?? {}}
                onNoteChange={(id, note) => onApprovalNoteChange?.(id, note)}
                onResolve={(id, decision) => onResolveApproval?.(id, decision)}
              />
            </div>
          )}
          {!preview && (
            <div
              className="bench-turn-actions"
              role="group"
              aria-label="对话操作"
            >
              {copyText && <CopyButton text={copyText} />}
              {hasFullReply && !latest && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((value) => !value)}
                >
                  {expanded ? (
                    <ChevronsDownUp aria-hidden="true" />
                  ) : (
                    <ChevronsUpDown aria-hidden="true" />
                  )}
                  {expanded ? "收起全文" : "展开全文"}
                </Button>
              )}
              {room &&
                task.routeMode === "pass_through" &&
                !task.parentTaskId &&
                !isActiveTask(task) &&
                task.status !== "cancelled" && (
                  <SummarizeButton
                    room={room}
                    task={task}
                    onChanged={onTasksChanged}
                  />
                )}
              {!origin &&
                !task.parentTaskId &&
                onContinueGoal &&
                threadRoot && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    title="打开这个目标，带上之前的结果继续提问"
                    onClick={() => onContinueGoal(threadRoot)}
                  >
                    <MessageCircleReply aria-hidden="true" />
                    追问
                  </Button>
                )}
              {!origin && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  title="把这条指令填入输入框，修改后重新发送"
                  onClick={() => onReuse(task.prompt)}
                >
                  <Pencil aria-hidden="true" />
                  重新编辑
                </Button>
              )}
              {onInspectDiff && hasWorktree(task) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  title={task.worktreeBranch}
                  onClick={() => onInspectDiff(task.id)}
                >
                  <GitBranch aria-hidden="true" />
                  查看改动
                </Button>
              )}
              {settledWorktree &&
                (task.mergedAt
                  ? onRollbackMerge && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={worktreeBusy}
                        title="从合并备份快照撤销本次合并"
                        onClick={async () => {
                          setWorktreeBusy(true);
                          try {
                            await onRollbackMerge(task.id);
                          } finally {
                            setWorktreeBusy(false);
                          }
                        }}
                      >
                        <RotateCcw aria-hidden="true" />
                        撤销合并
                      </Button>
                    )
                  : onMergeWorktree && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={Boolean(mergeReason) || worktreeBusy}
                        title={mergeReason ?? "将该分支改动合并回主目录"}
                        onClick={async () => {
                          setWorktreeBusy(true);
                          try {
                            await onMergeWorktree(task.id);
                          } finally {
                            setWorktreeBusy(false);
                          }
                        }}
                      >
                        <Check aria-hidden="true" />
                        合并到主目录
                      </Button>
                    ))}
              {onStopTask && active && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="bench-stop"
                  onClick={() => onStopTask(task.id)}
                >
                  <Square fill="currentColor" aria-hidden="true" />
                  {task.status === "queued" ? "取消排队" : "停止"}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
