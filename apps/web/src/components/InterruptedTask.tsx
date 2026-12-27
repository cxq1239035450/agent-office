import { useState } from "react";
import { PauseCircle, Play } from "lucide-react";
import type { TaskRecord } from "@agent-office/shared";
import { api } from "../api/client";
import { Button } from "./ui/button";

/** Controller stages always go back to the owner. An interrupted approval never grants permission. */
export function InterruptedTask({
  task,
  onOpen,
  onChanged,
}: {
  task: TaskRecord;
  onOpen: (id: string) => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trace = task.collaboration;
  const source =
    task.reviewOf ??
    task.reworkOf ??
    (trace?.step ? task.parentTaskId : undefined);
  const managed =
    trace &&
    !trace.step &&
    trace.mode !== "supervisor" &&
    !(trace.mode === "solo" && trace.memberIds[0] === task.agentId);
  const primary = source
    ? "查看原任务"
    : managed
      ? trace.pipeline
        ? "继续流水线"
        : "重新发起协作"
      : "继续执行";
  const hint = source
    ? "请回到原任务核对执行结果，复查和协作步骤不能单独续跑。"
    : managed
      ? trace.pipeline
        ? "将核对已完成阶段的版本，从需要处理的阶段继续。"
        : "会创建新一轮协作，已执行的步骤可能重新运行。请先核对原有改动。"
      : [
          task.sessionId
            ? "将使用原 CLI 会话。"
            : "未记录会话，将带上原指令开始新会话。",
          task.worktreePath ? "保留原工作树。" : "",
          "请先核对进度，原审批不会自动通过。",
        ].join("");
  async function act(resume: boolean) {
    if (busy) return;
    if (resume && source) {
      onOpen(source);
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (resume) {
        const result = await api.resumeTask(task.roomId, task.id);
        if (result.task.id !== task.id) onOpen(result.task.id);
      } else await api.dismissInterrupted(task.roomId, task.id);
      onChanged();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "暂时无法更新任务。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="task-detail-box task-interrupted" aria-label="中断任务">
      <strong>
        <PauseCircle size={16} aria-hidden="true" />
        服务重启，任务已中断
      </strong>
      <p>{hint}</p>
      {error && <p role="alert">{error}</p>}
      <div className="task-review-row">
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void act(true)}
        >
          <Play size={13} aria-hidden="true" />
          {primary}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void act(false)}
        >
          结束任务
        </Button>
      </div>
    </section>
  );
}
