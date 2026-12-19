import { useRef, type FormEvent } from "react";
import type {
  AgentProfile,
  QuickPromptPreset,
  RoomConfig,
  TaskRecord,
} from "@agent-office/shared";
import type { HealthResponse } from "../api/client";
import { ENGINE_LABELS } from "../engines";
import { setDraftPrompt, useDraftStore } from "../store/draftStore";
import { useAgentRuntime } from "../store/officeStore";
import { Icon } from "./Icon";
import { taskGoal } from "./taskPresentation";
import { liveStep, TASK_LABELS } from "./roleOverview";

function ActiveWorkerPill({
  roomId,
  task,
  tasks,
  onOpenTaskDetail,
}: {
  roomId: string | undefined;
  task: TaskRecord;
  tasks: TaskRecord[];
  onOpenTaskDetail: (taskId: string) => void;
}) {
  const rt = useAgentRuntime(roomId, task.agentId);
  const stepHint =
    (rt?.taskId === task.id && liveStep(task, rt)) ||
    (task.status === "running" &&
      (task.reviewOf ? "独立复查" : task.reworkOf ? "返工修复" : "")) ||
    TASK_LABELS[task.status];
  return (
    <button
      type="button"
      className="dock-worker-live-pill"
      onClick={() => onOpenTaskDetail(task.id)}
      title={`${task.agentName} · ${taskGoal(task, tasks)}\n${stepHint}`}
    >
      <i className="dock-worker-live-dot" aria-hidden="true" />
      <span>
        {task.agentName} · {stepHint.slice(0, 18)}
      </span>
    </button>
  );
}

interface FloatingCommandDockProps {
  preview: boolean;
  isBuildingBroadcast: boolean;
  visibleRoomsCount: number;
  selectedRoom: RoomConfig | null;
  dockAgent: AgentProfile | undefined;
  isPassThrough: boolean;
  /** A dispatch request for the current target is in flight. */
  dispatching: boolean;
  activeWorkerTasks: TaskRecord[];
  tasks: TaskRecord[];
  connection: string;
  health: HealthResponse | null;
  healthFailed: boolean;
  output: string | undefined;
  showOutput: boolean;
  onToggleOutput: (next?: boolean) => void;
  availableQuickPrompts: QuickPromptPreset[];
  onSubmitPrompt: (text: string) => Promise<void> | void;
  onSaveQuickPrompt: (text: string) => Promise<void> | void;
  onResetDockSession: () => void;
  onOpenAgentConfig: (agentId: string) => void;
  onOpenTaskDetail: (taskId: string) => void;
  onOpenFeedback: () => void;
  onOpenWorkflows: () => void;
  onStopAgent: (taskId: string | undefined) => void;
}

/**
 * Floating composer, dispatch receipt and live worker strip at the bottom of the stage.
 * The unsent prompt lives in the draft store and live seat status is read per seat here, so
 * typing and streamed agent frames re-render only the dock, never the App shell.
 */
export function FloatingCommandDock({
  preview,
  isBuildingBroadcast,
  visibleRoomsCount,
  selectedRoom,
  dockAgent,
  isPassThrough,
  dispatching,
  activeWorkerTasks,
  tasks,
  connection,
  health,
  healthFailed,
  output,
  showOutput,
  onToggleOutput,
  availableQuickPrompts,
  onSubmitPrompt,
  onSaveQuickPrompt,
  onResetDockSession,
  onOpenAgentConfig,
  onOpenTaskDetail,
  onOpenFeedback,
  onOpenWorkflows,
  onStopAgent,
}: FloatingCommandDockProps) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const prompt = useDraftStore((state) => state.prompt);
  const dockRuntime = useAgentRuntime(
    isBuildingBroadcast ? undefined : selectedRoom?.id,
    dockAgent?.id,
  );
  const running =
    dispatching ||
    Boolean(
      !preview &&
      !isBuildingBroadcast &&
      dockRuntime &&
      dockRuntime.status !== "idle" &&
      dockRuntime.status !== "error",
    );
  const hasTarget = isBuildingBroadcast
    ? visibleRoomsCount > 0
    : Boolean(selectedRoom && dockAgent);
  const trimmed = prompt.trim();

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    if (preview || !trimmed || !hasTarget) return;
    setDraftPrompt("");
    void onSubmitPrompt(trimmed);
  }

  return (
    <section className="floating-dock-wrap" aria-label="指令对话栏">
      {showOutput && (output || running) && (
        <div
          id="studio-output"
          className="floating-output-drawer"
          role="status"
        >
          <div className="floating-output-head">
            <strong>
              {isBuildingBroadcast
                ? "全部楼层主管 · 群发回执"
                : `${dockAgent?.name ?? "成员"} · 执行回执`}
            </strong>
            <button
              type="button"
              className="btn-icon"
              aria-label="关闭回执"
              onClick={() => onToggleOutput(false)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
          <pre>
            {[output, dockRuntime?.bubbleText].filter(Boolean).join("\n\n") ||
              "正在思考并执行任务…"}
          </pre>
        </div>
      )}

      {!preview && !isBuildingBroadcast && activeWorkerTasks.length > 0 && (
        <div className="dock-active-workers" role="status" aria-live="polite">
          {activeWorkerTasks.map((wt) => (
            <ActiveWorkerPill
              key={wt.id}
              roomId={selectedRoom?.id}
              task={wt}
              tasks={tasks}
              onOpenTaskDetail={onOpenTaskDetail}
            />
          ))}
        </div>
      )}

      <div className="dock-status-links">
        {!preview && connection !== "实时连接" && (
          <span className="dock-warn-pill" role="status">
            {connection}
          </span>
        )}
        {!preview &&
          !isBuildingBroadcast &&
          dockAgent &&
          (healthFailed ||
            (health && !health.providers[dockAgent.provider]?.available)) && (
            <span className="dock-warn-pill" role="status">
              {ENGINE_LABELS[dockAgent.provider]}{" "}
              {healthFailed ? "离线" : "未就绪"}
            </span>
          )}
        {!preview && !isBuildingBroadcast && selectedRoom && dockAgent && (
          <>
            {dockAgent.id === selectedRoom.leadAgentId && (
              <button
                type="button"
                className="dock-subtle-btn"
                onClick={onOpenWorkflows}
              >
                <Icon name="branch" size={12} /> 工作流
              </button>
            )}
            <button
              type="button"
              className="dock-subtle-btn"
              onClick={() => onOpenAgentConfig(dockAgent.id)}
              title={`打开 ${dockAgent.name} 的配置、Skills 与长期记忆（双击画布人物同样可打开）`}
            >
              {dockAgent.name} · 配置与记忆
            </button>
            <button
              type="button"
              className="dock-subtle-btn"
              onClick={onOpenFeedback}
              title={`在右侧面板阅读 ${dockAgent.name} 的最新反馈与历史对话`}
            >
              查看反馈
            </button>
            <button
              type="button"
              className="dock-subtle-btn"
              onClick={onResetDockSession}
              title="清空短期 CLI 会话加速响应，保留文件夹长期记忆"
            >
              轻装新会话
            </button>
          </>
        )}
        {(output || running) && (
          <button
            type="button"
            className="dock-link-btn"
            aria-expanded={showOutput}
            aria-controls="studio-output"
            onClick={() => onToggleOutput()}
          >
            {showOutput ? "收起回执" : "派发回执"}
          </button>
        )}
        {running && !preview && !isBuildingBroadcast && selectedRoom && (
          <button
            type="button"
            className="dock-stop-btn"
            onClick={() => onStopAgent(dockRuntime?.taskId)}
          >
            停止
          </button>
        )}
      </div>

      {!preview &&
        !isBuildingBroadcast &&
        !showOutput &&
        selectedRoom &&
        dockAgent &&
        availableQuickPrompts.length > 0 && (
          <div className="dock-quick-chips" aria-label="快捷指令模板">
            {availableQuickPrompts.slice(0, 5).map((qp) => (
              <button
                key={qp.id}
                type="button"
                className="quick-chip-btn"
                onClick={() => {
                  setDraftPrompt(qp.prompt);
                  composerRef.current?.focus();
                }}
                title={qp.prompt}
              >
                {qp.label}
              </button>
            ))}
            {trimmed.length >= 6 &&
              !availableQuickPrompts.some((q) => q.prompt === trimmed) && (
                <button
                  type="button"
                  className="quick-chip-btn is-save"
                  onClick={() => void onSaveQuickPrompt(trimmed)}
                  title="将当前输入框文字保存为此工作区的快捷按钮"
                >
                  + 存为快捷
                </button>
              )}
          </div>
        )}

      <div className="floating-dock">
        <form className="studio-composer" onSubmit={handleFormSubmit}>
          <textarea
            ref={composerRef}
            rows={1}
            placeholder={
              preview
                ? isBuildingBroadcast
                  ? `预览模式 · 向大楼全部 ${visibleRoomsCount} 位主管广播任务目标…`
                  : `预览模式 · 当前选中 ${dockAgent?.name ?? "主管"}（点击工位人物可切换）…`
                : isBuildingBroadcast
                  ? `向大楼全部 ${visibleRoomsCount} 位楼层主管同步发送任务目标（Enter 群发）…`
                  : isPassThrough
                    ? `向 ${dockAgent?.name}（${dockAgent?.title ?? "专员"}）直接发送指令（点击工位人物切换对象）…`
                    : `向 ${dockAgent?.name ?? "主管"}（主管）描述目标，自动拆解并协调团队执行（点击工位人物切换对象）…`
            }
            aria-label={
              isBuildingBroadcast
                ? "向全部楼层主管群发任务"
                : isPassThrough
                  ? `给 ${dockAgent?.name} 的指令`
                  : "给主管的任务"
            }
            value={prompt}
            onChange={(e) => setDraftPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (trimmed && !preview && hasTarget && !running) {
                  e.currentTarget.form?.requestSubmit();
                }
              }
            }}
            disabled={preview || !hasTarget}
          />
          <button
            type="submit"
            className="dock-send-btn"
            disabled={preview || !trimmed || running || !hasTarget}
          >
            <span>
              {isBuildingBroadcast
                ? "群发主管"
                : isPassThrough
                  ? "发送"
                  : "派发"}
            </span>
          </button>
        </form>
      </div>
    </section>
  );
}
