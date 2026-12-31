import {
  COLLABORATION_MODES,
  COLLABORATION_LIMIT,
  COLLABORATION_TIMEOUTS,
  MODE_LABELS,
  collaborationWorkers,
  isTeamMode,
  modeUnavailable,
  planCollaboration,
  type CollaborationOptions,
  type CollaborationMode,
  type PipelineStage,
  type RoomConfig,
} from "@agent-office/shared";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  GripVertical,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { resolveSpriteKey } from "../game/pixelSprites";
import { useCollaborationOptions, useUiPrefs } from "../store/uiPrefs";
import { Character } from "./Character";
import { ModeIcon } from "./CollaborationMode";
import { ClosingSummaryToggle } from "./TaskFlow";

function Setting({
  label,
  value,
  change,
  icon,
  children,
}: {
  label: string;
  value: string | number;
  change: (value: string) => void;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="collab-setting">
      {label}
      <span className="collab-select">
        {icon}
        <select
          value={value}
          onChange={(e) => change(e.target.value)}
          aria-label={label}
        >
          {children}
        </select>
        <ChevronDown size={16} aria-hidden="true" />
      </span>
    </label>
  );
}

function initialize(
  room: RoomConfig,
  saved: CollaborationOptions,
): CollaborationOptions {
  const { mode } = saved;
  const roster = mode === "solo" ? room.agents : collaborationWorkers(room);
  const memberIds = saved.memberIds?.filter((id) =>
    roster.some((agent) => agent.id === id),
  );
  if (mode === "solo")
    return {
      mode,
      memberIds: memberIds?.length ? memberIds : [room.leadAgentId],
    };
  if (!isTeamMode(mode)) return { ...saved };
  return {
    ...saved,
    memberIds:
      memberIds ?? roster.slice(0, COLLABORATION_LIMIT).map((a) => a.id),
    stages: saved.stages?.filter((step) => memberIds?.includes(step.agentId)),
  };
}

export function CollaborationSettings({
  room,
  onDismiss,
}: {
  room: RoomConfig;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const dragMember = useRef<string | null>(null);
  const stored = useCollaborationOptions(room);
  const saved = useUiPrefs((s) => s.collaboration[room.id]?.settings);
  const save = useUiPrefs((s) => s.setCollaboration);
  const [draft, setDraft] = useState(() => initialize(room, stored));
  const [advanced, setAdvanced] = useState(false);
  const { mode } = draft;
  const team = isTeamMode(mode);
  const pipeline = mode === "pipeline";
  const workers = collaborationWorkers(room);
  const roster = mode === "solo" ? room.agents : workers;
  const ids = draft.memberIds ?? [];
  const ordered = pipeline
    ? [
        ...ids
          .map((id) => workers.find((a) => a.id === id))
          .filter((a) => a !== undefined),
        ...workers.filter((a) => !ids.includes(a.id)),
      ]
    : roster;
  let error: string | undefined = modeUnavailable(mode, workers.length);
  if (team && ids.length < 2) error = "请至少选择两位专员。";
  if (!error) {
    try {
      planCollaboration(room, "", draft);
    } catch (e) {
      error = e instanceof Error ? e.message : "请检查协作设置。";
    }
  }
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  function edit(fields: Partial<CollaborationOptions>) {
    setDraft((prev) => ({ ...prev, ...fields }));
  }
  function choose(value: CollaborationMode, reset = false) {
    setDraft(initialize(room, (!reset && saved?.[value]) || { mode: value }));
    setAdvanced(false);
  }
  function toggle(id: string) {
    if (mode === "solo") return edit({ memberIds: [id] });
    if (ids.includes(id))
      edit({
        memberIds: ids.filter((v) => v !== id),
        stages: draft.stages?.filter((row) => row.agentId !== id),
      });
    else if (ids.length < COLLABORATION_LIMIT)
      edit({ memberIds: [...ids, id] });
  }
  function move(from: number, to: number) {
    if (from < 0 || to < 0 || to >= ids.length || from === to) return;
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    edit({ memberIds: next });
  }
  function stage(agentId: string, change: Partial<PipelineStage>) {
    const stages = draft.stages ?? [];
    const row = stages.find((item) => item.agentId === agentId);
    edit({
      stages: [
        ...stages.filter((item) => item.agentId !== agentId),
        { agentId, ...row, ...change },
      ],
    });
  }
  const confirm = (label: string) => (
    <label className="collab-checkbox">
      <input
        type="checkbox"
        checked={!!draft.checkpoint}
        onChange={(e) => edit({ checkpoint: e.target.checked })}
      />
      {label}
    </label>
  );
  return createPortal(
    <dialog
      ref={dialog}
      className="collab-dialog"
      aria-labelledby="collab-heading"
      onCancel={(e) => {
        e.preventDefault();
        onDismiss();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!error) {
            save(room.id, draft);
            onDismiss();
          }
        }}
      >
        <header>
          <h2 id="collab-heading">
            <SlidersHorizontal size={23} aria-hidden="true" />
            协作设置
          </h2>
          <button
            type="button"
            className="collab-dismiss"
            onClick={onDismiss}
            aria-label="关闭协作设置"
          >
            <X size={20} />
          </button>
        </header>
        <div className="collab-body">
          <Setting
            label="协作模式"
            value={mode}
            change={(value) => choose(value as CollaborationMode)}
            icon={<ModeIcon mode={mode} />}
          >
            {COLLABORATION_MODES.map((m) => (
              <option
                key={m}
                value={m}
                disabled={!!modeUnavailable(m, workers.length)}
              >
                {MODE_LABELS[m]}
              </option>
            ))}
          </Setting>
          <ClosingSummaryToggle room={room} />
          {mode === "auto" && (
            <section>
              <p>
                根据目标、成员职责、当前负载和近期交付选择执行方式。发送前可在输入框上方查看预计分工。
              </p>
              <Setting
                label="参与人数上限"
                value={draft.singleOnly ? 1 : (draft.maxMembers ?? 4)}
                change={(value) =>
                  edit({
                    singleOnly: value === "1",
                    maxMembers: value === "1" ? undefined : Number(value),
                  })
                }
              >
                <option value="1">仅限一人，自动选人</option>
                {Array.from({ length: COLLABORATION_LIMIT - 1 }, (_, i) => (
                  <option key={i} value={i + 2}>
                    {i + 2} 位专员
                  </option>
                ))}
              </Setting>
            </section>
          )}
          {mode === "supervisor" && (
            <section>
              <p>
                主管会根据目标自行决定是否派发任务、邀请哪些成员以及如何汇总。成员继续遵循工作区的权限与审批设置。
              </p>
            </section>
          )}
          {(team || mode === "solo") && (
            <section>
              <div className="collab-section-head">
                <h3>
                  {pipeline
                    ? "执行顺序"
                    : mode === "solo"
                      ? "执行成员"
                      : "参与成员"}
                </h3>
                {pipeline && (
                  <button
                    type="button"
                    aria-expanded={advanced}
                    onClick={() => setAdvanced(!advanced)}
                  >
                    {advanced
                      ? "收起步骤设置"
                      : draft.checkpoint ||
                          draft.stages?.some(
                            (s) => s.when === "changes" || s.instruction,
                          )
                        ? "步骤设置 · 已配置"
                        : "步骤设置"}
                  </button>
                )}
                <button type="button" onClick={() => choose(mode, true)}>
                  恢复默认
                </button>
              </div>
              <p>
                {pipeline
                  ? "至少选择两位成员，拖动调整交接顺序。"
                  : mode === "solo"
                    ? "选择一位成员独立完成，不再派单。"
                    : `选择 2 至 ${COLLABORATION_LIMIT} 位专员。主管负责汇总。`}
              </p>
              <div className="collab-roster">
                {ordered.map((agent) => {
                  const { id, name, title } = agent;
                  const index = ids.indexOf(id);
                  const selected = index !== -1;
                  const item = draft.stages?.find((s) => s.agentId === id);
                  return (
                    <div
                      key={id}
                      className="collab-person"
                      data-selected={selected}
                    >
                      <div
                        className="collab-member-line"
                        draggable={pipeline && selected}
                        onDragStart={(event) => {
                          dragMember.current = id;
                          event.dataTransfer.setData("text/plain", id);
                          event.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={() => {
                          dragMember.current = null;
                        }}
                        onDragOver={(event) => {
                          if (selected && dragMember.current)
                            event.preventDefault();
                        }}
                        onDrop={(event) => {
                          if (!dragMember.current || !selected) return;
                          event.preventDefault();
                          move(ids.indexOf(dragMember.current), index);
                          dragMember.current = null;
                        }}
                      >
                        {pipeline && (
                          <GripVertical
                            className="collab-grip"
                            size={18}
                            aria-hidden="true"
                          />
                        )}
                        <label>
                          <input
                            name={mode === "solo" ? "member" : undefined}
                            type={mode === "solo" ? "radio" : "checkbox"}
                            checked={selected}
                            disabled={
                              team &&
                              !selected &&
                              ids.length >= COLLABORATION_LIMIT
                            }
                            onChange={() => toggle(id)}
                            aria-label={name}
                          />
                          <Character
                            id={resolveSpriteKey(
                              agent.avatar?.sprite,
                              agent.roleType,
                              agent.provider,
                            )}
                            size={42}
                          />
                          <span>
                            <strong>{name}</strong>
                            {title && title !== name && <small>{title}</small>}
                          </span>
                        </label>
                        {pipeline && selected && (
                          <>
                            <button
                              type="button"
                              onClick={() => move(index, index - 1)}
                              aria-label={`上移${name}`}
                              disabled={index === 0}
                            >
                              <ArrowUp size={16} />
                            </button>
                            <button
                              type="button"
                              onClick={() => move(index, index + 1)}
                              aria-label={`下移${name}`}
                              disabled={index === ids.length - 1}
                            >
                              <ArrowDown size={16} />
                            </button>
                          </>
                        )}
                      </div>
                      {pipeline && selected && advanced && (
                        <div className="collab-instruction">
                          <textarea
                            maxLength={500}
                            rows={2}
                            placeholder="填写这一步的任务，留空则按职责执行"
                            aria-label={name + "的步骤要求"}
                            value={item?.instruction ?? ""}
                            onChange={(e) =>
                              stage(id, { instruction: e.target.value })
                            }
                          />
                          {index > 0 && (
                            <label className="collab-checkbox">
                              <input
                                type="checkbox"
                                checked={item?.when === "changes"}
                                onChange={(e) =>
                                  stage(id, {
                                    when: e.target.checked
                                      ? "changes"
                                      : "always",
                                  })
                                }
                              />
                              仅在上一步有文件变更时执行
                            </label>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {pipeline && advanced && confirm("每次交接前由我确认")}
            </section>
          )}
          {team && (
            <section>
              {pipeline && (
                <Setting
                  label="遇到失败"
                  value={draft.onFailure ?? "stop"}
                  change={(value) =>
                    edit({ onFailure: value === "retry" ? "retry" : "stop" })
                  }
                >
                  <option value="stop">停止并报告</option>
                  <option value="retry">无改动时重试一次</option>
                </Setting>
              )}
              {mode === "roundtable" && (
                <>
                  <p>成员只读讨论，主管汇总共识、分歧和待确认的问题。</p>
                  <Setting
                    label="讨论轮数"
                    value={draft.rounds ?? 2}
                    change={(v) => edit({ rounds: Number(v) })}
                  >
                    {[1, 2, 3].map((n) => (
                      <option key={n} value={n}>
                        {n} 轮
                      </option>
                    ))}
                  </Setting>
                  {draft.rounds !== 1 && confirm("每轮结束后由我确认是否继续")}
                </>
              )}
              {mode === "arena" && (
                <>
                  <Setting
                    label="候选内容"
                    value={draft.arenaOutput ?? "proposal"}
                    change={(v) =>
                      edit({
                        arenaOutput:
                          v === "implementation"
                            ? "implementation"
                            : "proposal",
                      })
                    }
                  >
                    <option value="proposal">只读提案</option>
                    <option value="implementation">独立实现（Git）</option>
                  </Setting>
                  <p>
                    {draft.arenaOutput === "implementation"
                      ? "每个候选使用独立 Git 工作树。"
                      : ""}
                    主管评审后给出推荐，不会自动合并。
                  </p>
                  {confirm("评审后由我选择获选方案")}
                </>
              )}
              {mode === "swarm" && (
                <p>成员从任务看板认领分工，可向同伴请求一轮只读协助。</p>
              )}
              <Setting
                label="时间上限"
                value={draft.timeoutMinutes ?? 30}
                change={(value) => edit({ timeoutMinutes: Number(value) })}
              >
                {COLLABORATION_TIMEOUTS.map((n) => (
                  <option key={n} value={n}>
                    {n} 分钟
                  </option>
                ))}
              </Setting>
            </section>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
        <footer>
          <button type="button" onClick={onDismiss}>
            取消
          </button>
          <button type="submit" disabled={!!error}>
            保存设置
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
