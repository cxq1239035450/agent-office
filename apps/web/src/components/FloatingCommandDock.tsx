import {
  useEffect,
  useMemo,
  useRef,
  type FormEvent,
  type RefObject,
} from "react";
import {
  ArrowUp,
  ChevronDown,
  Ellipsis,
  ListPlus,
  Loader2,
  Square,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import {
  collaborationWorkers,
  type AgentProfile,
  type ApprovalPolicy,
  type EngineStates,
  type QuickPromptPreset,
  type RoomConfig,
  type TaskRecord,
} from "@agent-office/shared";
import type { HealthResponse } from "../api/client";
import { ENGINE_LABELS } from "../engines";
import { resolveSpriteKey } from "../game/pixelSprites";
import {
  appendDraftPrompt,
  setDraftPrompt,
  useDraftStore,
} from "../store/draftStore";
import { useAgentRuntime } from "../store/officeStore";
import { ApprovalPolicyMenu } from "./ApprovalPolicyMenu";
import { Character } from "./Character";
import { CollaborationMenu } from "./CollaborationMenu";
import {
  CollaborationHint,
  useCollaborationPreview,
} from "./CollaborationMode";
import { useCollaborationOptions } from "../store/uiPrefs";
import { MODE_LABELS } from "@agent-office/shared";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { promptHistory, recallCursor } from "./memberWorkbenchModel";
import { taskGoal } from "./taskPresentation";
import { RecipientMenu } from "./RecipientMenu";
import { parseMention } from "./recipients";
import { EVERYONE, everyoneOptions } from "../hooks/useDispatchRuns";
import { liveStep, TASK_LABELS } from "./roleOverview";
import "../styles/composer.css";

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

function QuickPromptMenu({
  prompts,
  inputRef,
  onSave,
}: {
  prompts: QuickPromptPreset[];
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onSave?: () => void;
}) {
  const insertedPrompt = useRef(false);
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="快捷指令"
          title="快捷指令"
        >
          <Icon name="bolt" size={15} />
          <span>快捷指令</span>
          <ChevronDown
            size={12}
            className="dock-policy-caret"
            aria-hidden="true"
          />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="dock-quick-list"
          aria-label="快捷指令模板"
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={10}
          loop
          onCloseAutoFocus={(event) => {
            if (!insertedPrompt.current) return;
            insertedPrompt.current = false;
            event.preventDefault();
            const input = inputRef.current;
            if (!input) return;
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
          }}
        >
          {prompts.map((qp) => (
            <DropdownMenu.Item
              key={qp.id}
              onSelect={() => {
                insertedPrompt.current = true;
                appendDraftPrompt(qp.prompt);
              }}
              title={qp.prompt}
            >
              {qp.label}
            </DropdownMenu.Item>
          ))}
          {onSave && (
            <DropdownMenu.Item className="dock-quick-save" onSelect={onSave}>
              <Icon name="plus" size={14} />
              存为快捷指令
            </DropdownMenu.Item>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

interface FloatingCommandDockProps {
  preview: boolean;
  isBuildingBroadcast: boolean;
  visibleRoomsCount: number;
  selectedRoom: RoomConfig | null;
  dockAgent: AgentProfile | undefined;
  isPassThrough: boolean;
  /** Selected message recipient: a member id or `all`; defaults to the open thread. */
  recipient?: string;
  goalId?: string | null;
  engines?: EngineStates;
  onRecipientChange?: (to: string) => void;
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
  onSubmitPrompt: (
    text: string,
    to?: string,
    draft?: string,
  ) => Promise<void> | void;
  onSaveQuickPrompt: (text: string) => Promise<void> | void;
  onResetDockSession: () => void;
  onOpenAgentConfig: (agentId: string) => void;
  onOpenTaskDetail: (taskId: string) => void;
  onOpenFeedback: () => void;
  onOpenWorkflows: () => void;
  onStopAgent: (taskId: string | undefined) => void;
  onReturnToLead?: () => void;
  approvalPolicy?: ApprovalPolicy;
  savingApprovalPolicy?: boolean;
  onChangeApprovalPolicy?: (next: ApprovalPolicy) => void;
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
  recipient,
  goalId,
  engines,
  onRecipientChange,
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
  onReturnToLead,
  approvalPolicy,
  savingApprovalPolicy,
  onChangeApprovalPolicy,
}: FloatingCommandDockProps) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const prompt = useDraftStore((state) => state.prompt);
  const roomId = selectedRoom?.id;
  const dockAgentId = dockAgent?.id;
  const history = useMemo(
    () =>
      preview ||
      isBuildingBroadcast ||
      goalId === null ||
      !roomId ||
      !dockAgentId
        ? []
        : promptHistory(tasks, roomId, goalId ? { goalId } : dockAgentId),
    [preview, isBuildingBroadcast, roomId, dockAgentId, goalId, tasks],
  );
  /** Position in `history` while recalling with the arrow keys; -1 is the user's own draft. */
  const recall = useRef(-1);
  useEffect(() => {
    recall.current = -1;
  }, [roomId, dockAgentId, isBuildingBroadcast, goalId]);
  const everyone = recipient === EVERYONE;
  const recipientAgent = everyone
    ? selectedRoom?.agents.find((a) => a.id === selectedRoom.leadAgentId)
    : recipient === undefined
      ? dockAgent
      : selectedRoom?.agents.find((a) => a.id === recipient);
  const dockRuntime = useAgentRuntime(
    preview || isBuildingBroadcast ? undefined : selectedRoom?.id,
    recipientAgent?.id,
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
  const showMode =
    !isBuildingBroadcast &&
    !!recipientAgent &&
    recipientAgent.id === selectedRoom?.leadAgentId;
  const collaboration = useCollaborationOptions(selectedRoom);
  const directRecipient = Boolean(
    !isBuildingBroadcast &&
    recipientAgent &&
    recipientAgent.id !== selectedRoom?.leadAgentId,
  );
  const previewOptions =
    everyone && selectedRoom ? everyoneOptions(selectedRoom) : collaboration;
  const hint = useCollaborationPreview(
    showMode && !preview ? selectedRoom : null,
    prompt,
    previewOptions,
    tasks,
    engines,
  );
  const stopId =
    !dispatching &&
    running &&
    dockRuntime?.taskId &&
    tasks.some(
      (t) =>
        t.id === dockRuntime.taskId &&
        t.agentId === recipientAgent?.id &&
        t.roomId === roomId &&
        (t.status === "running" || t.status === "waiting_approval"),
    )
      ? dockRuntime.taskId
      : undefined;
  const trimmed = prompt.trim();
  const canSave =
    trimmed.length >= 6 &&
    !availableQuickPrompts.some((q) => q.prompt === trimmed);
  // A running member owns a FIFO slot. Only the POST itself blocks another submission.
  const enqueue = running && !dispatching && !isBuildingBroadcast;
  const disabled =
    preview || !trimmed || dispatching || !hasTarget || !!hint?.error;
  const target = isBuildingBroadcast
    ? `全部主管（${visibleRoomsCount}）`
    : everyone
      ? `全员（${selectedRoom ? collaborationWorkers(selectedRoom).length : 0}）`
      : (recipientAgent?.name ?? "未选择成员");
  const action = enqueue
    ? "加入队列"
    : isBuildingBroadcast
      ? "群发主管"
      : directRecipient
        ? "发送"
        : "派发";
  const engineWarning =
    !preview &&
    !isBuildingBroadcast &&
    recipientAgent &&
    (healthFailed ||
      (health && !health.providers[recipientAgent.provider]?.available))
      ? `${ENGINE_LABELS[recipientAgent.provider]} ${healthFailed ? "离线" : "未就绪"}`
      : null;

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    if (disabled) return;
    recall.current = -1;
    composerRef.current?.focus();
    const mention = selectedRoom
      ? parseMention(selectedRoom, trimmed)
      : undefined;
    void onSubmitPrompt(mention?.text ?? trimmed, mention?.to, trimmed);
  }

  function dismissOutput() {
    onToggleOutput(false);
    composerRef.current?.focus();
  }

  return (
    <section
      className="floating-dock-wrap"
      aria-label="指令对话栏"
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          showOutput &&
          !e.defaultPrevented &&
          !e.nativeEvent.isComposing &&
          e.currentTarget.contains(e.target as Node)
        ) {
          e.stopPropagation();
          dismissOutput();
        }
      }}
    >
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
              onClick={dismissOutput}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
          <pre tabIndex={0} aria-label="回执内容">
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

      {!preview && (connection !== "实时连接" || engineWarning) && (
        <div className="dock-notice" role="status">
          {connection !== "实时连接" && <span>{connection}</span>}
          {engineWarning && <span>{engineWarning}</span>}
        </div>
      )}

      <form
        className={`studio-composer${directRecipient ? " is-pass-through" : ""}`}
        aria-busy={dispatching}
        onSubmit={handleFormSubmit}
      >
        {isPassThrough && dockAgent && selectedRoom && (
          <div className="composer-passthrough-bar">
            <span className="composer-passthrough-who">
              <Character
                id={resolveSpriteKey(
                  dockAgent.avatar?.sprite,
                  dockAgent.roleType,
                  dockAgent.provider,
                )}
                size={20}
              />
              <span>直发给</span>
              <strong>{dockAgent.name}</strong>
            </span>
            <span className="composer-passthrough-hint">
              {dockAgent.model || ENGINE_LABELS[dockAgent.provider]} ·
              复用独立会话
            </span>
            {onReturnToLead && (
              <button
                type="button"
                className="composer-passthrough-back"
                onClick={onReturnToLead}
                title="返回与主管对话"
              >
                返回主管
              </button>
            )}
          </div>
        )}
        <CollaborationHint value={hint} />
        <textarea
          id="office-instruction"
          ref={composerRef}
          rows={2}
          placeholder={
            preview
              ? "只读预览，退出预览后可发送指令"
              : isBuildingBroadcast
                ? `向全部 ${visibleRoomsCount} 位楼层主管发送任务…`
                : enqueue
                  ? `给 ${target} 的下一条指令，按 Enter 加入队列…`
                  : goalId === null
                    ? `描述新目标，发给${target}…`
                    : goalId
                      ? `继续这个目标，发给${target}…`
                      : (directRecipient
                          ? `给 ${target} 发送指令…`
                          : collaboration.mode === "auto"
                            ? "描述任务目标，自动选择成员和协作方式…"
                            : `描述任务目标，使用${MODE_LABELS[collaboration.mode]}…`) +
                        (history.length ? "（按 ↑ 调出历史指令）" : "")
          }
          aria-label={
            isBuildingBroadcast
              ? "向全部楼层主管群发任务"
              : directRecipient
                ? `给 ${target} 的指令`
                : "给主管的任务"
          }
          value={prompt}
          onChange={(e) => {
            recall.current = -1;
            setDraftPrompt(e.target.value);
          }}
          onKeyDown={(e) => {
            if (
              (e.key === "ArrowUp" || e.key === "ArrowDown") &&
              !e.shiftKey &&
              !e.altKey &&
              !e.ctrlKey &&
              !e.metaKey &&
              !e.nativeEvent.isComposing
            ) {
              const next = recallCursor(
                history,
                recall.current,
                prompt,
                e.key === "ArrowUp" ? "older" : "newer",
              );
              if (next !== null) {
                e.preventDefault();
                recall.current = next;
                setDraftPrompt(next === -1 ? "" : history[next]);
              }
              return;
            }
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              // Holding Enter on a menu item must not dispatch the inserted template.
              if (!disabled && !e.repeat) e.currentTarget.form?.requestSubmit();
            }
          }}
          disabled={preview || !hasTarget}
        />
        <div className="dock-tools">
          {isBuildingBroadcast ? (
            <span className="dock-target">
              <Icon name="building" size={15} />
              {target}
            </span>
          ) : dockAgent && selectedRoom ? (
            <>
              <RecipientMenu
                room={selectedRoom}
                value={recipient ?? dockAgent.id}
                engines={engines}
                preview={preview}
                onChange={onRecipientChange}
                onConfigure={onOpenAgentConfig}
              />
              {showMode && (
                <>
                  <span className="dock-divider" aria-hidden="true" />
                  <CollaborationMenu
                    key={selectedRoom.id}
                    room={selectedRoom}
                    preview={preview}
                  />
                </>
              )}
              {!preview && (
                <>
                  <span className="dock-divider" aria-hidden="true" />
                  {onChangeApprovalPolicy && (
                    <ApprovalPolicyMenu
                      value={approvalPolicy ?? selectedRoom.approvalPolicy}
                      disabled={preview}
                      saving={savingApprovalPolicy}
                      onChange={onChangeApprovalPolicy}
                    />
                  )}
                  {(availableQuickPrompts.length > 0 || canSave) && (
                    <QuickPromptMenu
                      key={`${selectedRoom.id}:${dockAgent.id}`}
                      prompts={availableQuickPrompts}
                      inputRef={composerRef}
                      onSave={
                        canSave
                          ? () => void onSaveQuickPrompt(trimmed)
                          : undefined
                      }
                    />
                  )}
                  <DropdownMenu.Root modal={false}>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        aria-label="更多对话操作"
                        title="更多对话操作"
                      >
                        <Ellipsis size={17} aria-hidden="true" />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        className="dock-quick-list"
                        aria-label="更多对话操作"
                        side="top"
                        sideOffset={8}
                        collisionPadding={10}
                        loop
                      >
                        {showMode && (
                          <DropdownMenu.Item onSelect={onOpenWorkflows}>
                            <Icon name="branch" size={15} />
                            工作流
                          </DropdownMenu.Item>
                        )}
                        <DropdownMenu.Item onSelect={onOpenFeedback}>
                          <Icon name="clock" size={15} />
                          查看反馈
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          onSelect={onResetDockSession}
                          disabled={running}
                          title="清空短期 CLI 会话，保留长期记忆"
                        >
                          <Icon name="refresh" size={15} />
                          轻装新会话
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </>
              )}
            </>
          ) : null}

          <div className="dock-actions">
            {(output || running) && (
              <button
                type="button"
                aria-label={showOutput ? "收起回执" : "派发回执"}
                title={showOutput ? "收起回执" : "派发回执"}
                aria-expanded={showOutput}
                aria-controls="studio-output"
                onClick={() => onToggleOutput()}
              >
                <Icon name="terminal" size={15} />
                <span>回执</span>
              </button>
            )}
            {stopId && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="dock-stop-btn"
                aria-label="停止"
                title="停止"
                onClick={() => onStopAgent(stopId)}
              >
                <Square
                  className="size-3"
                  fill="currentColor"
                  aria-hidden="true"
                />
                <span>停止</span>
              </Button>
            )}
            {(!stopId || trimmed) && (
              <Button
                type="submit"
                size="icon"
                className={enqueue ? "dock-send-btn is-queue" : "dock-send-btn"}
                disabled={disabled}
                aria-label={dispatching ? "正在提交" : action}
                aria-keyshortcuts="Enter"
                title={`${action} (Enter) · 换行 (Shift+Enter)`}
              >
                {dispatching ? (
                  <Loader2
                    className="dtree-spin"
                    size={18}
                    aria-hidden="true"
                  />
                ) : enqueue ? (
                  <>
                    <ListPlus aria-hidden="true" />
                    <span>加入队列</span>
                  </>
                ) : (
                  <ArrowUp
                    className="size-4.5"
                    strokeWidth={2.25}
                    aria-hidden="true"
                  />
                )}
              </Button>
            )}
          </div>
        </div>
      </form>
    </section>
  );
}
