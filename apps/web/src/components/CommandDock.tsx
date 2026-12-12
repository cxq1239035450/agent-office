import { useRef, type Dispatch, type FormEvent, type SetStateAction } from "react";
import type {
  AgentProfile,
  QuickPromptPreset,
  RoomConfig,
  TaskRecord,
} from "@agent-office/shared";
import type { HealthResponse } from "../api/client";
import { useDraftStore } from "../store/draftStore";
import { useAgentRuntime } from "../store/officeStore";
import { Icon } from "./Icon";

const LEAD_DEFAULT_PROMPTS: QuickPromptPreset[] = [
  {
    id: "def-audit",
    label: "🚀 拆解需求并行派单",
    target: "lead",
    prompt:
      "请先结合项目现状拆解可并行的子任务，通过 delegate_task 分配给对应专员执行，并在完成后汇总验收结论与关键架构认知。",
  },
  {
    id: "def-distill",
    label: "🧠 沉淀团队长期记忆",
    target: "lead",
    prompt:
      "请梳理当前工作区的核心目录架构、关键脚本命令与注意事项，通过 record_memory 更新到 shared.md 公共记忆，并优化一条你的 playbook.md 派单准则。",
  },
];

const WORKER_DEFAULT_PROMPTS: QuickPromptPreset[] = [
  {
    id: "def-worker-audit",
    label: "🔍 模块现状审查与建议",
    target: "worker",
    prompt:
      "请结合你挂载的 Skills 与长期记忆，检查本项目中与你职责相关的核心实现，列出优先级改进建议。",
  },
  {
    id: "def-worker-mem",
    label: "🧠 总结经验写入个人记忆",
    target: "worker",
    prompt:
      "请将你在本项目中探明的关键路径、验证步骤与避坑要点通过 record_memory / evolve_playbook 写入你的专属长期记忆文件夹。",
  },
];

/** Quick prompt chips offered to the current dock target. */
function quickPromptsFor(
  room: RoomConfig | null,
  dockAgent: AgentProfile | undefined,
): QuickPromptPreset[] {
  const source = room?.quickPrompts?.length
    ? room.quickPrompts
    : dockAgent?.roleType === "lead"
      ? LEAD_DEFAULT_PROMPTS
      : WORKER_DEFAULT_PROMPTS;
  return source.filter(
    (item) =>
      !item.target ||
      item.target === "all" ||
      item.target === dockAgent?.id ||
      item.target === dockAgent?.roleType,
  );
}

function ActiveWorkerPill({
  roomId,
  task,
  onOpenTaskDetail,
}: {
  roomId: string | undefined;
  task: TaskRecord;
  onOpenTaskDetail: (taskId: string) => void;
}) {
  const rt = useAgentRuntime(roomId, task.agentId);
  const stepHint =
    rt && rt.status !== "idle" && rt.bubbleText
      ? rt.bubbleText
      : task.status === "queued"
        ? "排队中…"
        : "执行中…";
  return (
    <button
      type="button"
      className="dock-worker-live-pill"
      onClick={() => onOpenTaskDetail(task.id)}
      title={`点击查看 ${task.agentName} 的实时任务详情与日志\n指令：${task.prompt}`}
    >
      <i className="dock-worker-live-dot" aria-hidden="true" />
      <span>
        {task.agentName} · {stepHint.slice(0, 18)}
      </span>
    </button>
  );
}

interface Props {
  preview: boolean;
  isBuildingBroadcast: boolean;
  roomCount: number;
  room: RoomConfig | null;
  dockAgent: AgentProfile | undefined;
  isPassThrough: boolean;
  /** A dispatch request for the current target is in flight. */
  dispatching: boolean;
  output: string | undefined;
  showOutput: boolean;
  setShowOutput: Dispatch<SetStateAction<boolean>>;
  connection: string;
  health: HealthResponse | null;
  healthFailed: boolean;
  activeWorkerTasks: TaskRecord[];
  onOpenTaskDetail: (taskId: string) => void;
  onOpenWorkbench: (agentId: string) => void;
  onResetSession: () => void;
  onSaveQuickPrompt: () => void;
  onStop: (taskId: string | undefined) => void;
  onSubmit: (e: FormEvent) => void;
}

/** Floating composer, dispatch receipt and live worker strip at the bottom of the stage. */
export function CommandDock({
  preview,
  isBuildingBroadcast,
  roomCount,
  room,
  dockAgent,
  isPassThrough,
  dispatching,
  output,
  showOutput,
  setShowOutput,
  connection,
  health,
  healthFailed,
  activeWorkerTasks,
  onOpenTaskDetail,
  onOpenWorkbench,
  onResetSession,
  onSaveQuickPrompt,
  onStop,
  onSubmit,
}: Props) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const prompt = useDraftStore((state) => state.prompt);
  const onPromptChange = useDraftStore((state) => state.setPrompt);
  const dockRuntime = useAgentRuntime(
    isBuildingBroadcast ? undefined : room?.id,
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
  const availableQuickPrompts = quickPromptsFor(room, dockAgent);
  const hasTarget = isBuildingBroadcast ? roomCount > 0 : Boolean(dockAgent);

  return (
    <section className="floating-dock-wrap" aria-label="指令对话栏">
      {showOutput && (output || running) && (
        <div id="studio-output" className="floating-output-drawer" role="status">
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
              onClick={() => setShowOutput(false)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
          <pre>
            {[
              output,
              dockRuntime?.bubbleText,
              activeWorkerTasks.length > 0
                ? `⚡ 后台并行执行中 (${activeWorkerTasks.length} 位专员)：${activeWorkerTasks.map((t) => t.agentName).join("、")}（点击下方绿色胶囊可查看实时日志）`
                : "",
            ]
              .filter(Boolean)
              .join("\n\n") || "正在思考并执行任务…"}
          </pre>
        </div>
      )}

      {!preview && !isBuildingBroadcast && activeWorkerTasks.length > 0 && (
        <div className="dock-active-workers" role="status" aria-live="polite">
          {activeWorkerTasks.map((wt) => (
            <ActiveWorkerPill
              key={wt.id}
              roomId={room?.id}
              task={wt}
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
              {dockAgent.provider === "antigravity" ? "Antigravity" : "Codex"}{" "}
              {healthFailed ? "离线" : "未就绪"}
            </span>
          )}
        {!preview && !isBuildingBroadcast && room && dockAgent && (
          <>
            <button
              type="button"
              className="dock-subtle-btn"
              onClick={() => onOpenWorkbench(dockAgent.id)}
              title={`打开 ${dockAgent.name} 的配置、Skills 与长期记忆（双击画布人物同样可打开）`}
            >
              {dockAgent.name} · 配置与记忆
            </button>
            <button
              type="button"
              className="dock-subtle-btn"
              onClick={onResetSession}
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
            onClick={() => setShowOutput((value) => !value)}
          >
            {showOutput ? "收起回执" : "派发回执"}
          </button>
        )}
        {running && !preview && !isBuildingBroadcast && room && (
          <button
            type="button"
            className="dock-stop-btn"
            onClick={() => onStop(dockRuntime?.taskId)}
          >
            停止
          </button>
        )}
      </div>

      {!preview &&
        !isBuildingBroadcast &&
        !showOutput &&
        room &&
        dockAgent &&
        availableQuickPrompts.length > 0 && (
          <div className="dock-quick-chips" aria-label="快捷指令模板">
            {availableQuickPrompts.slice(0, 5).map((qp) => (
              <button
                key={qp.id}
                type="button"
                className="quick-chip-btn"
                onClick={() => {
                  onPromptChange(qp.prompt);
                  composerRef.current?.focus();
                }}
                title={qp.prompt}
              >
                {qp.label}
              </button>
            ))}
            {prompt.trim().length >= 6 &&
              !availableQuickPrompts.some((q) => q.prompt === prompt.trim()) && (
                <button
                  type="button"
                  className="quick-chip-btn is-save"
                  onClick={onSaveQuickPrompt}
                  title="将当前输入框文字保存为此工作区的快捷按钮"
                >
                  + 存为快捷
                </button>
              )}
          </div>
        )}

      <div className="floating-dock">
        <form className="studio-composer" onSubmit={onSubmit}>
          <textarea
            ref={composerRef}
            rows={1}
            placeholder={
              preview
                ? isBuildingBroadcast
                  ? `预览模式 · 向大楼全部 ${roomCount} 位主管广播任务目标…`
                  : `预览模式 · 当前选中 ${dockAgent?.name ?? "主管"}（点击工位人物可切换）…`
                : isBuildingBroadcast
                  ? `向大楼全部 ${roomCount} 位楼层主管同步发送任务目标（Enter 群发）…`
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
            onChange={(e) => onPromptChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (prompt.trim() && !preview && hasTarget && !running) {
                  e.currentTarget.form?.requestSubmit();
                }
              }
            }}
            disabled={preview || !hasTarget}
          />
          <button
            type="submit"
            className="dock-send-btn"
            disabled={preview || !prompt.trim() || running || !hasTarget}
          >
            <span>
              {isBuildingBroadcast ? "群发主管" : isPassThrough ? "发送" : "派发"}
            </span>
          </button>
        </form>
      </div>
    </section>
  );
}
