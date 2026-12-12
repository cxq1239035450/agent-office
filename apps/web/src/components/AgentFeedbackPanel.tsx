import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentProfile,
  AgentRuntimeState,
  RoomConfig,
  TaskDetailResponse,
  TaskRecord,
  TaskStatus,
} from "@agent-office/shared";
import { api } from "../api/client";
import { resolveSpriteKey } from "../game/pixelSprites";
import { STATUS_LABELS } from "../game/buildingModel";
import { Character } from "./Character";
import { FormattedMarkdown } from "./FormattedMarkdown";
import { Icon } from "./Icon";
import {
  groupAgentConversations,
  intermediateMessages,
  isActiveTask,
  mergeTasks,
  pickLatestFeedback,
  type AgentConversation,
} from "./agentFeedbackModel";
import "../styles/agentFeedback.css";

const HISTORY_LIMIT = 100;

const TASK_STATUS_TEXT: Record<TaskStatus, string> = {
  queued: "排队中",
  running: "执行中",
  waiting_approval: "待确认",
  completed: "已完成",
  failed: "失败",
  stalled: "已中止",
  cancelled: "已取消",
};

interface Props {
  room: RoomConfig;
  /** Live room tasks from the office snapshot. */
  tasks: TaskRecord[];
  agentStates: Record<string, AgentRuntimeState>;
  selectedAgentId?: string;
  onSelectAgent: (agentId: string) => void;
  onOpenTaskDetail: (taskId: string) => void;
}

interface DetailEntry {
  signature: string;
  detail?: TaskDetailResponse;
  error?: string;
}

const detailSignature = (task: TaskRecord) =>
  `${task.status}:${task.completedAt ?? ""}`;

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
          key={agent.id}
          room={room}
          agent={agent}
          tasks={tasks}
          runtime={agentStates[`${room.id}:${agent.id}`]}
          onOpenTaskDetail={onOpenTaskDetail}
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
}: {
  room: RoomConfig;
  agent: AgentProfile;
  tasks: TaskRecord[];
  runtime?: AgentRuntimeState;
  onOpenTaskDetail: (taskId: string) => void;
}) {
  const liveTasks = useMemo(
    () => tasks.filter((t) => t.roomId === room.id && t.agentId === agent.id),
    [tasks, room.id, agent.id],
  );
  const liveSignature = liveTasks
    .map((t) => `${t.id}:${t.status}:${t.sessionId ?? ""}`)
    .join("|");

  const [history, setHistory] = useState<TaskRecord[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .listTasks(room.id, HISTORY_LIMIT, { agentId: agent.id })
      .then((list) => {
        if (cancelled) return;
        setHistory(list);
        setHistoryError("");
      })
      .catch((err) => {
        if (!cancelled) {
          setHistoryError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [room.id, agent.id, liveSignature]);

  const agentTasks = useMemo(
    () => mergeTasks(liveTasks, history ?? []),
    [liveTasks, history],
  );
  const conversations = useMemo(
    () => groupAgentConversations(agentTasks),
    [agentTasks],
  );
  const { latest, lastFinished } = pickLatestFeedback(agentTasks);

  const [openConversations, setOpenConversations] = useState<Set<string> | null>(
    null,
  );
  const effectiveOpen =
    openConversations ?? new Set(conversations[0] ? [conversations[0].key] : []);
  const [expandedTurns, setExpandedTurns] = useState<Set<string>>(
    () => new Set(),
  );

  const [details, setDetails] = useState<Record<string, DetailEntry>>({});
  const requested = useRef(new Map<string, string>());
  const wanted = agentTasks.filter(
    (t) =>
      !isActiveTask(t) && (t.id === lastFinished?.id || expandedTurns.has(t.id)),
  );
  const wantedKey = wanted.map((t) => `${t.id}:${detailSignature(t)}`).join("|");
  useEffect(() => {
    for (const task of wanted) {
      const signature = detailSignature(task);
      if (requested.current.get(task.id) === signature) continue;
      requested.current.set(task.id, signature);
      api
        .getTaskDetail(room.id, task.id)
        .then((detail) =>
          setDetails((prev) => ({ ...prev, [task.id]: { signature, detail } })),
        )
        .catch((err) => {
          requested.current.delete(task.id);
          setDetails((prev) => ({
            ...prev,
            [task.id]: {
              signature,
              error: err instanceof Error ? err.message : String(err),
            },
          }));
        });
    }
    // `wantedKey` encodes every field of `wanted` that should trigger a refetch.
  }, [room.id, wantedKey]);

  const toggleConversation = (key: string, open: boolean) =>
    setOpenConversations(() => {
      const next = new Set(effectiveOpen);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  const toggleTurn = (taskId: string) =>
    setExpandedTurns((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });

  const spriteKey = resolveSpriteKey(
    agent.avatar?.sprite,
    agent.roleType,
    agent.provider,
  );
  const latestEntry = lastFinished ? details[lastFinished.id] : undefined;
  const [copied, setCopied] = useState(false);
  const copyLatest = async () => {
    const text = latestEntry?.detail?.fullResponse ?? lastFinished?.summary;
    if (!text) return;
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <>
      <article className="fb-latest" aria-label={`${agent.name} 的最新反馈`}>
        <header className="fb-latest-head">
          <Character id={spriteKey} size={34} />
          <div className="fb-latest-title">
            <strong>
              {agent.name}
              {agent.title ? <span> · {agent.title}</span> : null}
            </strong>
            <span className="fb-muted">
              {lastFinished
                ? `最新反馈 · ${formatTime(lastFinished.completedAt ?? lastFinished.createdAt)}`
                : "暂无反馈"}
            </span>
          </div>
          {lastFinished && (
            <div className="fb-latest-actions">
              <span className={`task-status-pill is-${lastFinished.status}`}>
                {TASK_STATUS_TEXT[lastFinished.status]}
              </span>
              <button type="button" className="fb-mini-btn" onClick={copyLatest}>
                {copied ? "已复制" : "复制"}
              </button>
              <button
                type="button"
                className="fb-mini-btn"
                onClick={() => onOpenTaskDetail(lastFinished.id)}
              >
                详情
              </button>
            </div>
          )}
        </header>

        {latest && isActiveTask(latest) && (
          <button
            type="button"
            className="fb-live"
            onClick={() => onOpenTaskDetail(latest.id)}
            title="查看实时任务详情"
          >
            <i className="fb-live-dot" aria-hidden="true" />
            <span className="fb-live-text">
              {TASK_STATUS_TEXT[latest.status]}：{latest.prompt}
              {runtime?.bubbleText ? ` · ${runtime.bubbleText}` : ""}
            </span>
          </button>
        )}

        {lastFinished ? (
          <>
            <p className="fb-ask" title={lastFinished.prompt}>
              <span>{askerLabel(lastFinished, room)}：</span>
              {lastFinished.prompt}
            </p>
            {lastFinished.error && (
              <p className="fb-error" role="alert">
                {lastFinished.error}
              </p>
            )}
            <div className="fb-reply">
              {latestEntry?.detail ? (
                <FormattedMarkdown content={latestEntry.detail.fullResponse} />
              ) : latestEntry?.error ? (
                <p className="fb-error">读取完整回复失败：{latestEntry.error}</p>
              ) : (
                <p className="fb-summary">
                  {lastFinished.summary || "正在读取完整回复…"}
                </p>
              )}
            </div>
            {latestEntry?.detail && (
              <ProcessRecord detail={latestEntry.detail} />
            )}
          </>
        ) : (
          !latest && <p className="fb-empty">{agent.name} 还没有执行过任务</p>
        )}
      </article>

      <div className="fb-history-head">
        <h3>历史对话</h3>
        <span className="fb-muted">
          {conversations.length} 段 · {agentTasks.length} 轮
        </span>
      </div>
      {historyError && (
        <p className="fb-error" role="alert">
          历史记录加载失败：{historyError}
        </p>
      )}
      {!history && !historyError && agentTasks.length === 0 ? (
        <p className="fb-empty" role="status">
          正在加载历史对话…
        </p>
      ) : conversations.length === 0 ? (
        <p className="fb-empty">暂无历史对话</p>
      ) : (
        <div className="fb-conversations">
          {conversations.map((conversation, index) => (
            <ConversationBlock
              key={conversation.key}
              room={room}
              conversation={conversation}
              number={conversations.length - index}
              isLatest={index === 0}
              open={effectiveOpen.has(conversation.key)}
              onToggle={(open) => toggleConversation(conversation.key, open)}
              expandedTurns={expandedTurns}
              onToggleTurn={toggleTurn}
              details={details}
              onOpenTaskDetail={onOpenTaskDetail}
            />
          ))}
        </div>
      )}
      {history && history.length >= HISTORY_LIMIT && (
        <p className="fb-muted fb-limit-note">
          仅显示最近 {HISTORY_LIMIT} 轮，更早的记录可在“文件与日志”中查看
        </p>
      )}
    </>
  );
}

function ConversationBlock({
  room,
  conversation,
  number,
  isLatest,
  open,
  onToggle,
  expandedTurns,
  onToggleTurn,
  details,
  onOpenTaskDetail,
}: {
  room: RoomConfig;
  conversation: AgentConversation;
  number: number;
  isLatest: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
  expandedTurns: Set<string>;
  onToggleTurn: (taskId: string) => void;
  details: Record<string, DetailEntry>;
  onOpenTaskDetail: (taskId: string) => void;
}) {
  return (
    <details
      className="fb-conversation"
      open={open}
      onToggle={(e) => {
        const nowOpen = e.currentTarget.open;
        if (nowOpen !== open) onToggle(nowOpen);
      }}
    >
      <summary>
        <span className="fb-conv-title">
          对话 {number}
          {isLatest && <em className="fb-conv-badge">最近</em>}
        </span>
        <span className="fb-muted">
          {conversation.turns.length} 轮 · {formatTime(conversation.startedAt)}
          {conversation.turns.length > 1
            ? ` – ${formatTime(conversation.lastTurnAt)}`
            : ""}
        </span>
      </summary>
      <ol className="fb-turns">
        {conversation.turns.map((turn) => {
          const expanded = expandedTurns.has(turn.id);
          const entry = details[turn.id];
          const active = isActiveTask(turn);
          return (
            <li key={turn.id} className={`fb-turn status-${turn.status}`}>
              <p className="fb-turn-ask" title={turn.prompt}>
                <span>{askerLabel(turn, room)}：</span>
                {turn.prompt}
              </p>
              <div className="fb-turn-reply">
                <div className="fb-turn-meta">
                  <span className={`task-status-pill is-${turn.status}`}>
                    {TASK_STATUS_TEXT[turn.status]}
                  </span>
                  <span className="fb-muted">
                    {formatTime(turn.completedAt ?? turn.createdAt)}
                  </span>
                  <span className="fb-spacer" />
                  {!active && (
                    <button
                      type="button"
                      className="fb-mini-btn"
                      aria-expanded={expanded}
                      onClick={() => onToggleTurn(turn.id)}
                    >
                      {expanded ? "收起" : "展开全文与过程"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="fb-mini-btn"
                    onClick={() => onOpenTaskDetail(turn.id)}
                  >
                    {active ? "实时详情" : "详情"}
                  </button>
                </div>
                {turn.error && <p className="fb-error">{turn.error}</p>}
                {expanded && !active ? (
                  entry?.detail ? (
                    <>
                      <FormattedMarkdown content={entry.detail.fullResponse} />
                      <ProcessRecord detail={entry.detail} />
                    </>
                  ) : entry?.error ? (
                    <p className="fb-error">读取失败：{entry.error}</p>
                  ) : (
                    <p className="fb-muted">正在读取完整回复…</p>
                  )
                ) : (
                  <p className="fb-summary is-clamped">
                    {active
                      ? "正在执行，完成后在此显示最终回复"
                      : turn.summary || "(暂无回复文本)"}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

/** Intermediate assistant messages and tool steps, folded away from the final reply. */
function ProcessRecord({ detail }: { detail: TaskDetailResponse }) {
  const messages = intermediateMessages(detail.messages, detail.fullResponse);
  if (messages.length === 0 && detail.steps.length === 0) {
    return <p className="fb-muted fb-process-empty">无中间过程记录</p>;
  }
  return (
    <details className="fb-process">
      <summary>
        过程记录 · {messages.length} 条中间消息 · {detail.steps.length} 个步骤
      </summary>
      {messages.length > 0 && (
        <ol className="fb-process-messages">
          {messages.map((message, idx) => (
            <li key={idx}>
              <FormattedMarkdown content={message} />
            </li>
          ))}
        </ol>
      )}
      {detail.steps.length > 0 && (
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
}
