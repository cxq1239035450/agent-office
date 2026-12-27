import { useState } from "react";
import type {
  AgentProfile,
  CollaborationTrace,
  TaskRecord,
} from "@agent-office/shared";
import { Play } from "lucide-react";
import { api } from "../api/client";
import { isActiveTask } from "./agentFeedbackModel";
import { ModeIcon } from "./CollaborationMode";
import { modeLabel, stepLabel, ticketState } from "./collaborationPresentation";

export function CollaborationBoard({
  trace,
  agentsById,
  onOpenTask,
}: {
  trace: CollaborationTrace;
  agentsById?: ReadonlyMap<string, AgentProfile>;
  onOpenTask?: (id: string) => void;
}) {
  if (!trace.board?.length) return null;
  return (
    <details className="collab-board">
      <summary>
        {trace.mode === "pipeline" ? "交接记录" : "任务看板"} ·{" "}
        {
          trace.board.filter(
            (row) => row.status === "done" || row.status === "skipped",
          ).length
        }
        /{trace.board.length}
      </summary>
      <ol>
        {trace.board.map((row) => {
          const member =
            row.memberId &&
            (agentsById?.get(row.memberId)?.name ||
              row.memberName ||
              row.memberId);
          const info = [member, row.source].filter(Boolean).join(" · ");
          return (
            <li key={row.id} data-state={row.status}>
              <span>{row.id}</span>
              <div>
                {row.taskId && onOpenTask ? (
                  <button type="button" onClick={() => onOpenTask(row.taskId!)}>
                    {row.title}
                  </button>
                ) : (
                  row.title
                )}
                {info && <small>{info}</small>}
              </div>
              <span>{ticketState[row.status]}</span>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

export function CollaborationStatus({
  task,
  agentsById,
  byId,
  onOpenTask,
  preview,
}: {
  task: TaskRecord;
  agentsById?: ReadonlyMap<string, AgentProfile>;
  byId: ReadonlyMap<string, TaskRecord>;
  onOpenTask: (id: string) => void;
  preview?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const trace = task.collaboration;
  if (!trace) return null;
  const active = isActiveTask(task);
  const canResume =
    !preview &&
    trace.pipeline &&
    !trace.step &&
    ["failed", "cancelled", "stalled"].includes(task.status);
  const continued =
    canResume &&
    Array.from(byId.values()).some(
      (other) =>
        other.roomId === task.roomId &&
        other.collaboration?.pipeline?.resumeFrom === task.id,
    );
  async function resume() {
    if (pending || continued) return;
    setPending(true);
    setMessage("");
    try {
      await api.dispatchTask(task.roomId, task.agentId, {
        prompt: task.prompt,
        routeMode: "router",
        async: true,
        collaboration: { mode: "pipeline", resumeFrom: task.id },
      });
      setMessage("已提交续跑任务");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "继续流水线失败");
      setPending(false);
    }
  }
  return (
    <div className="collab-status">
      <div>
        <ModeIcon mode={trace.mode} size={15} />
        <strong>{modeLabel(trace)}</strong>
        {trace.step ? (
          <span>
            {stepLabel(trace.step)}
            {trace.step.readOnly && " · 只读"}
          </span>
        ) : (
          trace.requestedMode === "auto" && <span>{trace.reason}</span>
        )}
        {active && trace.stage && <span>{trace.stage}</span>}
        {trace.winnerTaskId && trace.decision && (
          <button type="button" onClick={() => onOpenTask(trace.winnerTaskId!)}>
            查看推荐方案
          </button>
        )}
        {canResume && !continued && (
          <button
            type="button"
            disabled={pending}
            onClick={() => void resume()}
            title="沿用已验收的步骤，从中断处继续"
          >
            <Play size={13} aria-hidden="true" />
            继续流水线
          </button>
        )}
        {message && !continued && <span role="status">{message}</span>}
      </div>
      <CollaborationBoard
        trace={trace}
        agentsById={agentsById}
        onOpenTask={preview ? undefined : onOpenTask}
      />
    </div>
  );
}
