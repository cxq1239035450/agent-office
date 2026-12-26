import { memo, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentProfile,
  AgentRuntimeState,
  RoomConfig,
  TaskDetailResponse,
  TaskRecord,
} from "@agent-office/shared";
import { api } from "../api/client";
import { useTaskReply } from "../hooks/useTaskReply";
import { resolveSpriteKey } from "../game/pixelSprites";
import { STATUS_LABELS } from "../game/buildingModel";
import { Character } from "./Character";
import { FormattedMarkdown } from "./FormattedMarkdown";
import { hasWorktree } from "./memberWorkbenchModel";
import { liveStep, sanitizeSummary, TASK_LABELS } from "./roleOverview";
import {
  getSourceReview,
  reviewHandoff,
  reviewSummary,
  reviewVerdict,
  taskGoal,
} from "./taskPresentation";
import {
  groupAgentConversations,
  intermediateMessages,
  isActiveTask,
  mergeTasks,
  pickLatestFeedback,
} from "./agentFeedbackModel";
import "../styles/agentFeedback.css";
import "../styles/taskReview.css";

const HISTORY_LIMIT = 100;
const ReplyMarkdown = memo(FormattedMarkdown);

interface Props {
  room: RoomConfig;
  /** Live room tasks from the office snapshot. */
  tasks: TaskRecord[];
  agentStates: Record<string, AgentRuntimeState>;
  selectedAgentId?: string;
  onSelectAgent: (agentId: string) => void;
  onOpenTaskDetail: (taskId: string) => void;
  onInspectDiff?: (taskId: string) => void;
}

function formatTime(timestamp?: string) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function askerLabel(task: TaskRecord, room: RoomConfig) {
  if (task.reviewOf) return "独立复查";
  if (task.reworkOf) return "返工修复";
  if (task.routeMode === "delegated") return "主管派发";
  if (task.parentTaskId && task.agentId === room.leadAgentId) return "团队回执";
  return "你";
}

export function AgentFeedbackPanel({
  room,
  tasks,
  agentStates,
  selectedAgentId,
  onSelectAgent,
  onOpenTaskDetail,
  onInspectDiff,
}: Props) {
  const agent =
    room.agents.find((a) => a.id === selectedAgentId) ??
    room.agents.find((a) => a.id === room.leadAgentId) ??
    room.agents[0];

  return (
    <section className="feedback-panel" aria-label="员工反馈">
      <div className="fb-agents" role="group" aria-label="选择员工">
        {room.agents.map((member) => {
          const status =
            agentStates[`${room.id}:${member.id}`]?.status ?? "idle";
          return (
            <button
              key={member.id}
              type="button"
              className={`fb-agent-chip status-${status}`}
              aria-pressed={member.id === agent?.id}
              onClick={() => onSelectAgent(member.id)}
              title={`${member.name} · ${STATUS_LABELS[status]}`}
            >
              <i className="fb-agent-dot" aria-hidden="true" />
              <span>{member.name}</span>
            </button>
          );
        })}
      </div>
      {agent ? (
        <AgentFeedbackBody
          key={`${room.id}:${agent.id}`}
          room={room}
          agent={agent}
          tasks={tasks}
          runtime={agentStates[`${room.id}:${agent.id}`]}
          onOpenTaskDetail={onOpenTaskDetail}
          onInspectDiff={onInspectDiff}
        />
      ) : (
        <p className="fb-empty">当前工作区还没有成员</p>
      )}
    </section>
  );
}

function AgentFeedbackBody({
  room,
  agent,
  tasks,
  runtime,
  onOpenTaskDetail,
  onInspectDiff,
}: {
  room: RoomConfig;
  agent: AgentProfile;
  tasks: TaskRecord[];
  runtime?: AgentRuntimeState;
  onOpenTaskDetail: (taskId: string) => void;
  onInspectDiff?: (taskId: string) => void;
}) {
  const liveTasks = useMemo(
    () => tasks.filter((t) => t.roomId === room.id && t.agentId === agent.id),
    [tasks, room.id, agent.id],
  );
  const [history, setHistory] = useState<TaskRecord[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const previous = useRef<TaskRecord[] | null>(null);
  const request = useRef<Promise<TaskRecord[]> | null>(null);

  function loadHistory() {
    setHistoryError("");
    const pending = api.listTasks(room.id, HISTORY_LIMIT, {
      agentId: agent.id,
    });
    request.current = pending;
    pending.then(
      (list) => {
        if (pending === request.current) setHistory(list);
      },
      (error) => {
        if (pending === request.current) {
          setHistoryError(
            error instanceof Error ? error.message : String(error),
          );
        }
      },
    );
  }

  useEffect(() => {
    // Every active task is in the snapshot. Only refill when a task falls out
    // of its bounded window, not on each status, session or heartbeat change.
    const ids = new Set(liveTasks.map((task) => task.id));
    if (
      !previous.current ||
      previous.current.some((task) => !ids.has(task.id))
    ) {
      loadHistory();
    }
    previous.current = liveTasks;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- liveTasks already changes with room and agent; loadHistory is a per-render closure
  }, [liveTasks]);

  const roomTasks = useMemo(
    () =>
      mergeTasks(
        tasks.filter((t) => t.roomId === room.id),
        history ?? [],
      ),
    [room.id, tasks, history],
  );
  const byId = useMemo(
    () => new Map(roomTasks.map((task) => [task.id, task])),
    [roomTasks],
  );
  const {
    latest,
    lastFinished,
    queued,
    history: older,
  } = useMemo(
    () => pickLatestFeedback(roomTasks.filter((t) => t.agentId === agent.id)),
    [roomTasks, agent.id],
  );
  const conversations = useMemo(() => groupAgentConversations(older), [older]);
  const active = latest && isActiveTask(latest) ? latest : undefined;
  const activity =
    active &&
    runtime?.taskId === active.id &&
    runtime.roomId === room.id &&
    runtime.agentId === agent.id
      ? liveStep(active, runtime)
      : undefined;
  const spriteKey = resolveSpriteKey(
    agent.avatar?.sprite,
    agent.roleType,
    agent.provider,
  );

  return (
    <>
      <article className="fb-latest" aria-label={`${agent.name} 的最新反馈`}>
        <header className="fb-latest-head">
          <Character id={spriteKey} size={34} />
          <div className="fb-latest-title">
            <strong>
              {agent.name}
              {agent.title && agent.title !== agent.name && (
                <span> · {agent.title}</span>
              )}
            </strong>
          </div>
          {active && (
            <span className={`task-status-pill is-${active.status}`}>
              {TASK_LABELS[active.status]}
            </span>
          )}
        </header>
        {active && (
          <button
            type="button"
            className="fb-live"
            onClick={() => onOpenTaskDetail(active.id)}
            title="查看实时任务详情"
          >
            <span className="fb-live-text">
              {askerLabel(active, room)} · {taskGoal(active, byId)}
            </span>
            {activity && <span className="fb-activity">{activity}</span>}
          </button>
        )}
        {queued.length > 0 && (
          <details className="fb-queue">
            <summary>后续排队 · {queued.length} 项</summary>
            {queued.map((task) => (
              <button
                key={task.id}
                type="button"
                onClick={() => onOpenTaskDetail(task.id)}
              >
                {askerLabel(task, room)} · {taskGoal(task, byId)}
              </button>
            ))}
          </details>
        )}

        {lastFinished ? (
          <LatestReply
            key={`${lastFinished.id}:${lastFinished.status}:${lastFinished.completedAt}`}
            task={lastFinished}
            room={room}
            tasks={byId}
            onOpen={onOpenTaskDetail}
            onInspectDiff={onInspectDiff}
          />
        ) : (
          !active &&
          history && <p className="fb-empty">{agent.name} 还没有执行过任务</p>
        )}
      </article>

      {(conversations.length > 0 || !history || historyError) && (
        <div className="fb-history-head">
          <h3>历史对话</h3>
          <div className="fb-history-actions">
            {conversations.length > 0 && (
              <span className="fb-muted">
                {conversations.length} 段 · {older.length} 轮
              </span>
            )}
            <button
              type="button"
              className="fb-mini-btn"
              onClick={loadHistory}
              title="重新读取历史对话"
            >
              刷新
            </button>
          </div>
        </div>
      )}
      {historyError ? (
        <p className="fb-error" role="alert">
          历史记录加载失败：{historyError}{" "}
          <button type="button" className="fb-mini-btn" onClick={loadHistory}>
            重试
          </button>
        </p>
      ) : (
        !history && (
          <p className="fb-muted" role="status">
            正在加载历史对话…
          </p>
        )
      )}
      {conversations.length > 0 && (
        <div className="fb-conversations">
          {conversations.map((conversation, index) => (
            <details
              key={conversation.key}
              className="fb-conversation"
              open={index === 0}
            >
              <summary>
                <span className="fb-conv-title">
                  对话 {conversations.length - index}
                </span>
                <span className="fb-muted">
                  {conversation.turns.length} 轮 ·{" "}
                  {formatTime(conversation.startedAt)}
                  {conversation.turns.length > 1 &&
                    ` – ${formatTime(conversation.lastTurnAt)}`}
                </span>
              </summary>
              <ol className="fb-turns">
                {conversation.turns.map((turn) => (
                  <li key={turn.id} className={`fb-turn status-${turn.status}`}>
                    <TaskSubject task={turn} room={room} tasks={byId} />
                    <div className="fb-turn-meta">
                      <TaskOutcome task={turn} tasks={byId} />
                      <span className="fb-muted">
                        {formatTime(turn.completedAt ?? turn.createdAt)}
                      </span>
                      <span className="fb-spacer" />
                      <button
                        type="button"
                        className="fb-mini-btn"
                        onClick={() => onOpenTaskDetail(turn.id)}
                      >
                        全文与过程
                      </button>
                    </div>
                    {turn.error && <p className="fb-error">{turn.error}</p>}
                    <p className="fb-summary is-clamped">
                      {replyText(turn, byId)}
                    </p>
                  </li>
                ))}
              </ol>
            </details>
          ))}
        </div>
      )}
      {history && history.length >= HISTORY_LIMIT && (
        <p className="fb-muted fb-limit-note">
          历史记录加载了最近 {HISTORY_LIMIT} 轮
        </p>
      )}
    </>
  );
}

interface ReplyProps {
  task: TaskRecord;
  room: RoomConfig;
  tasks: ReadonlyMap<string, TaskRecord>;
}

function TaskSubject({ task, room, tasks }: ReplyProps) {
  const goal = taskGoal(task, tasks);
  return (
    <p className="fb-ask" title={goal}>
      <span>{askerLabel(task, room)} · </span>
      {goal}
    </p>
  );
}

function TaskOutcome({ task, tasks }: Pick<ReplyProps, "task" | "tasks">) {
  const source =
    task.reviewOf && getSourceReview(task, tasks)
      ? tasks.get(task.reviewOf)
      : task;
  if (task.status === "completed" && source) {
    const handoff = reviewHandoff(source);
    const verdict = source.review && reviewVerdict(source.review);
    if (
      handoff &&
      !(task.reviewOf && verdict === "passed" && !source.mergedAt)
    ) {
      return (
        <span className="review-badge" data-review={verdict}>
          {handoff}
        </span>
      );
    }
    if (task.reviewOf) return null;
  }
  return (
    <span className={`task-status-pill is-${task.status}`}>
      {TASK_LABELS[task.status]}
    </span>
  );
}

function replyText(
  task: TaskRecord,
  tasks: ReplyProps["tasks"],
  detail?: TaskDetailResponse,
) {
  if (task.reviewOf) {
    return reviewSummary(task, tasks) || "请查看本轮任务详情核对复查记录。";
  }
  const reply = detail?.fullResponse || task.report || sanitizeSummary(task.summary);
  return reply && reply !== task.error ? reply : "";
}

function LatestReply({
  task,
  room,
  tasks,
  onOpen,
  onInspectDiff,
}: ReplyProps & {
  onOpen: (id: string) => void;
  onInspectDiff?: (taskId: string) => void;
}) {
  const { detail, error } = useTaskReply(task);
  const [copyLabel, setCopyLabel] = useState("复制");
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const text = replyText(task, tasks, detail);
  const copyLatest = async () => {
    if (!navigator.clipboard?.writeText) {
      setCopyLabel("复制失败");
    } else {
      try {
        await navigator.clipboard.writeText(text);
        setCopyLabel("已复制");
      } catch {
        setCopyLabel("复制失败");
      }
    }
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyLabel("复制"), 1500);
  };

  return (
    <>
      <div className="fb-turn-meta">
        <span className="fb-muted">
          最新反馈 · {formatTime(task.completedAt ?? task.createdAt)}
        </span>
        <TaskOutcome task={task} tasks={tasks} />
        <span className="fb-spacer" />
        {text && (
          <button type="button" className="fb-mini-btn" onClick={copyLatest}>
            {copyLabel}
          </button>
        )}
        {onInspectDiff && hasWorktree(task) && !task.reviewOf && (
          <button
            type="button"
            className="fb-mini-btn"
            onClick={() => onInspectDiff(task.id)}
          >
            查看变更
          </button>
        )}
        {task.reviewOf && (
          <button
            type="button"
            className="fb-mini-btn"
            onClick={() => onOpen(task.reviewOf!)}
          >
            原任务
          </button>
        )}
        <button
          type="button"
          className="fb-mini-btn"
          onClick={() => onOpen(task.id)}
        >
          详情
        </button>
      </div>
      <TaskSubject task={task} room={room} tasks={tasks} />
      {task.review?.issues[0] && (
        <p className="fb-summary is-clamped">
          复查意见 · {task.review.issues[0]}
        </p>
      )}
      {task.error && (
        <p className="fb-error" role="alert">
          {task.error}
        </p>
      )}
      {error && (
        <p className="fb-error" role="alert">
          读取完整回复失败：{error}
        </p>
      )}
      {text ? (
        <div className="fb-reply">
          <ReplyMarkdown content={text} />
        </div>
      ) : (
        !task.error &&
        !error && (
          <span className="fb-muted">
            {detail ? "没有回复文本" : "正在读取完整回复…"}
          </span>
        )
      )}
      {detail && <ProcessRecord detail={detail} />}
    </>
  );
}

/** Intermediate assistant messages and tool steps, folded away from the final reply. */
const ProcessRecord = memo(function ProcessRecord({
  detail,
}: {
  detail: TaskDetailResponse;
}) {
  const [open, setOpen] = useState(false);
  const messages = intermediateMessages(detail.messages, detail.fullResponse);
  if (messages.length === 0 && detail.steps.length === 0) {
    return null;
  }
  return (
    <details
      className="fb-process"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        过程记录 · {messages.length} 条中间消息 · {detail.steps.length} 个步骤
      </summary>
      {open && messages.length > 0 && (
        <ol className="fb-process-messages">
          {messages.map((message, idx) => (
            <li key={idx}>
              <FormattedMarkdown content={message} />
            </li>
          ))}
        </ol>
      )}
      {open && detail.steps.length > 0 && (
        <ul className="fb-process-steps">
          {detail.steps.map((step) => (
            <li key={step.id}>
              <span className="fb-step-kind">
                {step.kind === "mcp" ? "工具" : "命令"}
              </span>
              <code>{step.title}</code>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
});
