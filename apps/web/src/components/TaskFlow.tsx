import { useState } from "react";
import {
  ENGINE_FAILURE_LABELS,
  engineName,
  reassignCandidates,
  type EngineStates,
  type RoomConfig,
  type TaskRecord,
} from "@agent-office/shared";
import {
  ArrowRightLeft,
  CornerDownRight,
  MessageCircleQuestion,
} from "lucide-react";
import { api } from "../api/client";
import { isActiveTask } from "./agentFeedbackModel";
import { useOfficeStore } from "../store/officeStore";
import "../styles/taskFlow.css";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Engine and model a task ran on, so a reader can tell several engines apart in one list. */
export function EngineTag({ task }: { task: TaskRecord }) {
  const engine = engineName(task.provider);
  return (
    <span className="flow-engine" title={`执行引擎：${engine}`}>
      {task.model ? `${engine} · ${task.model}` : engine}
    </span>
  );
}

/**
 * Offers the members on another engine who can take over a task that failed because of its
 * engine or account. Renders nothing for any other task.
 */
export function ReassignButtons({
  room,
  task,
  engines,
  tasks,
  onChanged,
}: {
  room: RoomConfig;
  task: TaskRecord;
  engines?: EngineStates;
  tasks?: readonly TaskRecord[];
  onChanged?: () => void;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  if (!task.engineFailure) return null;
  const candidates = reassignCandidates(room, task, engines, tasks);
  const reason = ENGINE_FAILURE_LABELS[task.engineFailure.kind];
  if (!candidates.length) {
    return (
      <span className="flow-reassign" role="group" aria-label="引擎问题">
        <span className="flow-failure">引擎问题：{reason}</span>
        {task.engineFailure.reassignedTo && <span>已改派</span>}
      </span>
    );
  }
  return (
    <span className="flow-reassign" role="group" aria-label="改派给其他引擎">
      <span className="flow-failure">引擎问题：{reason}</span>
      {candidates.map((agent) => (
        <button
          key={agent.id}
          type="button"
          className="flow-chip is-action"
          disabled={Boolean(busy)}
          title={`把这项任务交给 ${agent.name}，在 ${engineName(agent.provider)} 上重新执行`}
          onClick={async () => {
            setBusy(agent.id);
            setError("");
            try {
              await api.reassignTask(room.id, task.id, agent.id);
              onChanged?.();
            } catch (e) {
              setError(message(e));
            } finally {
              setBusy("");
            }
          }}
        >
          <ArrowRightLeft size={12} aria-hidden="true" />
          {busy === agent.id
            ? "改派中…"
            : `改派给 ${agent.name}（${engineName(agent.provider)}）`}
        </button>
      ))}
      {error && (
        <span className="flow-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** Asks the lead for one report after work sent straight to a member has settled. */
export function SummarizeButton({
  room,
  task,
  onChanged,
}: {
  room: RoomConfig;
  task: TaskRecord;
  onChanged?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <span className="flow-reassign">
      <button
        type="button"
        className="flow-chip"
        disabled={busy}
        title="让主管读取这次直接派发的结果，整理后向你汇报"
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await api.summarizeTask(room.id, task.id);
            onChanged?.();
          } catch (e) {
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "正在请求汇总…" : "让主管汇总"}
      </button>
      {error && (
        <span className="flow-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** Workspace policy: even one direct member result gets a closing report from the lead. */
export function ClosingSummaryToggle({ room }: { room: RoomConfig }) {
  const upsertRoom = useOfficeStore((state) => state.upsertRoom);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <label className="collab-checkbox closing-summary-toggle">
      <input
        type="checkbox"
        checked={room.closingSummary === "always"}
        disabled={busy}
        onChange={async (event) => {
          setBusy(true);
          setError("");
          try {
            upsertRoom(
              await api.updateRoom(room.id, {
                closingSummary: event.target.checked ? "always" : "team",
              }),
            );
          } catch (e) {
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      />
      总是由主管汇总（包括直接派给一位员工的任务）
      {error && (
        <span className="flow-error" role="alert">
          {error}
        </span>
      )}
    </label>
  );
}
function peerState(task: TaskRecord) {
  const consult = task.peer?.kind === "consult";
  if (task.status === "queued") return consult ? "等待答复" : "等待接手";
  if (isActiveTask(task)) return consult ? "答复中" : "处理中";
  if (task.status === "completed") return consult ? "已答复" : "已完成";
  if (task.status === "cancelled") return "已取消";
  return consult ? "未答复" : "未完成";
}

/** Questions and handoffs a member sent straight to a colleague while working on a task. */
export function PeerRows({
  tasks,
  onOpenTask,
}: {
  tasks: readonly TaskRecord[];
  onOpenTask?: (taskId: string) => void;
}) {
  if (!tasks.length) return null;
  return (
    <ul className="flow-peers" aria-label="成员协同">
      {tasks.map((task) => {
        const consult = task.peer?.kind === "consult";
        const Glyph = consult ? MessageCircleQuestion : CornerDownRight;
        const text = `${task.peer?.fromAgentName} ${consult ? "请教" : "转交"} ${task.agentName}`;
        return (
          <li key={task.id}>
            <button
              type="button"
              className="flow-peer"
              data-state={task.status}
              disabled={!onOpenTask}
              title={`${text}：${task.prompt}`}
              onClick={() => onOpenTask?.(task.id)}
            >
              <Glyph size={13} aria-hidden="true" />
              <strong>{text}</strong>
              <span className="flow-peer-goal">{task.prompt}</span>
              <em>{peerState(task)}</em>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
