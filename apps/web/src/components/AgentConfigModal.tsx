import { useEffect, useRef, useState } from "react";
import {
  CHARACTER_PRESETS,
  type AgentMemorySnapshot,
  type AgentProfile,
  type CliProvider,
  type LessonEntry,
  type RoomConfig,
} from "@agent-office/shared";
import { api, isAbortError } from "../api/client";
import { Character } from "./Character";
import { Icon } from "./Icon";
import { ModelSelector } from "./ModelSelector";
import { resolveSpriteKey } from "../game/pixelSprites";
import "../styles/memoryModal.css";

export type AgentWorkbenchTab =
  | "profile"
  | "abilities"
  | "memory"
  | "playbook";

interface Props {
  room: RoomConfig;
  /** Pass null to open directly in "create new specialist" mode (e.g. clicking an empty desk) */
  initialAgentId: string | null;
  initialSeatNumber?: number;
  initialTab?: AgentWorkbenchTab;
  onClose: () => void;
  onRefreshRoom: () => Promise<void>;
  onSelectCreatedAgent?: (agentId: string) => void;
  onOpenGlobalLibrary?: (
    page: "skills" | "mcp",
    returnAgentId: string,
  ) => void;
}

interface ProfileFields {
  name: string;
  title: string;
  provider: CliProvider;
  model: string;
  sprite: string;
  instructions: string;
  skills: string[];
  mcpServers: string[];
}

function profileOf(agent: AgentProfile): ProfileFields {
  return {
    name: agent.name,
    title: agent.title,
    provider: agent.provider,
    model: agent.model ?? "",
    sprite: resolveSpriteKey(agent.avatar?.sprite, agent.roleType, agent.provider),
    instructions: agent.instructions,
    skills: agent.skills ?? [],
    mcpServers: agent.mcpServers ?? [],
  };
}

function sameProfile(a: ProfileFields, b: ProfileFields): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const KIND_LABELS: Record<LessonEntry["kind"], string> = {
  insight: "项目认知",
  playbook: "SOP进化",
  pitfall: "避坑记录",
  feedback: "人工反馈",
};

export function AgentConfigModal({
  room,
  initialAgentId,
  initialSeatNumber,
  initialTab = "profile",
  onClose,
  onRefreshRoom,
  onSelectCreatedAgent,
  onOpenGlobalLibrary,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  const [isCreateMode, setIsCreateMode] = useState(initialAgentId === null);
  const [agentId, setAgentId] = useState<string>(
    initialAgentId ?? room.leadAgentId,
  );
  const [tab, setTab] = useState<AgentWorkbenchTab>(initialTab);
  const [memorySubView, setMemorySubView] = useState<"self" | "shared">("self");
  const [sopSubView, setSopSubView] = useState<"playbook" | "lessons">(
    "playbook",
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // -------- Edit Member Profile & Abilities State --------
  const agent =
    room.agents.find((a) => a.id === agentId) ?? room.agents[0];

  const [name, setName] = useState(agent?.name ?? "");
  const [title, setTitle] = useState(agent?.title ?? "");
  const [provider, setProvider] = useState<CliProvider>(
    agent?.provider ?? "codex",
  );
  const [model, setModel] = useState(agent?.model ?? "");
  const [sprite, setSprite] = useState(
    resolveSpriteKey(
      agent?.avatar?.sprite,
      agent?.roleType ?? "worker",
      agent?.provider ?? "codex",
    ),
  );
  const [instructions, setInstructions] = useState(agent?.instructions ?? "");
  const [skills, setSkills] = useState<string[]>(agent?.skills ?? []);
  const [mcpServers, setMcpServers] = useState<string[]>(
    agent?.mcpServers ?? [],
  );

  // -------- Edit Member Memory & Playbook State --------
  const [snapshot, setSnapshot] = useState<AgentMemorySnapshot | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryLoadedFor, setMemoryLoadedFor] = useState<string | null>(null);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [playbookDraft, setPlaybookDraft] = useState("");
  const [sharedDraft, setSharedDraft] = useState("");
  const [quickInput, setQuickInput] = useState("");

  // -------- New Specialist ("+ 入座") State --------
  const defaultPreset = CHARACTER_PRESETS[1] ?? CHARACTER_PRESETS[0];
  const [newSprite, setNewSprite] = useState<string>(
    defaultPreset?.id ?? "developer",
  );
  const [newName, setNewName] = useState<string>(
    defaultPreset?.label ?? "新专员",
  );
  const [newTitle, setNewTitle] = useState<string>(
    defaultPreset?.defaultTitle ?? "专业专员",
  );
  const [newProvider, setNewProvider] = useState<CliProvider>("codex");
  const [newModel, setNewModel] = useState<string>("");
  const [newInstructions, setNewInstructions] = useState<string>("");

  useEffect(() => {
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }, []);

  const applyProfile = (fields: ProfileFields) => {
    setName(fields.name);
    setTitle(fields.title);
    setProvider(fields.provider);
    setModel(fields.model);
    setSprite(fields.sprite);
    setInstructions(fields.instructions);
    setSkills(fields.skills);
    setMcpServers(fields.mcpServers);
  };

  /** Server values the form was last synced to; edits are measured against this, not the live agent. */
  const profileBaseline = useRef<{ agentId: string; fields: ProfileFields } | null>(
    null,
  );

  // Switching agent always resets the form; a background room update must not wipe unsaved edits.
  useEffect(() => {
    if (!agent) return;
    const next = profileOf(agent);
    const baseline = profileBaseline.current;
    const current: ProfileFields = {
      name,
      title,
      provider,
      model,
      sprite,
      instructions,
      skills,
      mcpServers,
    };
    const editedSinceSync =
      baseline?.agentId === agent.id && !sameProfile(current, baseline.fields);
    if (editedSinceSync && !sameProfile(current, next)) return;
    profileBaseline.current = { agentId: agent.id, fields: next };
    applyProfile(next);
  }, [agent?.id, room.updatedAt]);

  const memoryRequest = useRef<AbortController | null>(null);

  useEffect(() => () => memoryRequest.current?.abort(), [agent?.id]);

  const loadMemory = async (targetAgentId: string) => {
    memoryRequest.current?.abort();
    const controller = new AbortController();
    memoryRequest.current = controller;
    setMemoryLoading(true);
    try {
      const data = await api.getAgentMemory(
        room.id,
        targetAgentId,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setSnapshot(data);
      setMemoryDraft(data.memory);
      setPlaybookDraft(data.playbook);
      setSharedDraft(data.sharedMemory);
      setMemoryLoadedFor(targetAgentId);
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (memoryRequest.current === controller) {
        memoryRequest.current = null;
        setMemoryLoading(false);
      }
    }
  };

  // Lazy-load memory files whenever viewing memory/playbook tabs or switching agent
  useEffect(() => {
    if (isCreateMode || !agent) return;
    if (
      (tab === "memory" || tab === "playbook") &&
      memoryLoadedFor !== agent.id
    ) {
      void loadMemory(agent.id);
    }
  }, [isCreateMode, agent?.id, tab, memoryLoadedFor]);

  const isProfileDirty =
    !isCreateMode &&
    Boolean(agent) &&
    (name !== agent.name ||
      title !== agent.title ||
      provider !== agent.provider ||
      model !== (agent.model ?? "") ||
      sprite !==
        resolveSpriteKey(agent.avatar?.sprite, agent.roleType, agent.provider) ||
      instructions !== agent.instructions ||
      JSON.stringify(skills) !== JSON.stringify(agent.skills ?? []) ||
      JSON.stringify(mcpServers) !== JSON.stringify(agent.mcpServers ?? []));

  const isMemoryDirty =
    !isCreateMode &&
    Boolean(snapshot) &&
    memoryLoadedFor === agent?.id &&
    (memoryDraft !== snapshot!.memory ||
      playbookDraft !== snapshot!.playbook ||
      sharedDraft !== snapshot!.sharedMemory);

  const hasAnyDirty = isProfileDirty || isMemoryDirty;

  const confirmDiscardIfDirty = () => {
    if (!hasAnyDirty) return true;
    return window.confirm("当前有未保存的修改，确定放弃并切换吗？");
  };

  const handleClose = () => {
    if (saving) return;
    if (!confirmDiscardIfDirty()) return;
    onClose();
  };

  const switchToAgent = (nextId: string) => {
    if (!isCreateMode && nextId === agent?.id) return;
    if (!confirmDiscardIfDirty()) return;
    setError("");
    setNotice("");
    setIsCreateMode(false);
    setAgentId(nextId);
  };

  const switchToCreate = () => {
    if (isCreateMode) return;
    if (!confirmDiscardIfDirty()) return;
    setError("");
    setNotice("");
    setIsCreateMode(true);
  };

  const toggleSkill = (id: string) => {
    setNotice("");
    setSkills((prev) =>
      prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id],
    );
  };

  const toggleMcp = (serverName: string) => {
    setNotice("");
    setMcpServers((prev) =>
      prev.includes(serverName)
        ? prev.filter((m) => m !== serverName)
        : [...prev, serverName],
    );
  };

  const handleSaveProfile = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!agent) return;
    if (!name.trim() || !title.trim() || !instructions.trim()) {
      setError("请完整填写成员姓名、职位与职责说明。");
      setTab("profile");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    const saved: ProfileFields = {
      name: name.trim(),
      title: title.trim(),
      provider,
      model: model.trim(),
      sprite,
      instructions: instructions.trim(),
      skills,
      mcpServers,
    };
    try {
      await api.updateAgent(room.id, agent.id, saved);
      profileBaseline.current = { agentId: agent.id, fields: saved };
      applyProfile(saved);
      await onRefreshRoom();
      setNotice("成员配置已保存并生效");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveMemory = async () => {
    if (!agent) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const updated = await api.updateAgentMemory(room.id, agent.id, {
        memory: memoryDraft,
        playbook: playbookDraft,
        sharedMemory: sharedDraft,
      });
      setSnapshot(updated);
      setMemoryDraft(updated.memory);
      setPlaybookDraft(updated.playbook);
      setSharedDraft(updated.sharedMemory);
      setNotice("长期记忆与 SOP 文件已保存至本地目录");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleQuickAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = quickInput.trim();
    if (!text || !agent) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (tab === "playbook") {
        await api.evolveAgentPlaybook(room.id, agent.id, { rule: text });
      } else if (memorySubView === "shared") {
        await api.recordAgentMemory(room.id, agent.id, {
          scope: "shared",
          content: text,
        });
      } else {
        await api.recordAgentMemory(room.id, agent.id, {
          scope: "self",
          content: text,
          kind: "feedback",
        });
      }
      setQuickInput("");
      await loadMemory(agent.id);
      setNotice("已追加写入本地记忆文件");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleResetSession = async () => {
    if (!agent) return;
    setError("");
    try {
      await api.resetAgentSession(room.id, agent.id);
      if (memoryLoadedFor === agent.id) {
        await loadMemory(agent.id);
      }
      setNotice("短期会话已轻装重置，文件夹长期记忆完整保留");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async () => {
    if (!agent || agent.roleType === "lead") return;
    if (!window.confirm(`确定从当前工作区移除「${agent.name}」吗？`)) return;
    setSaving(true);
    try {
      await api.removeAgent(room.id, agent.id);
      await onRefreshRoom();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  const handleCreateSpecialist = async (e: React.FormEvent) => {
    e.preventDefault();
    const preset = CHARACTER_PRESETS.find((p) => p.id === newSprite);
    const finalName = newName.trim() || preset?.label || "新专员";
    const finalTitle = newTitle.trim() || preset?.defaultTitle || "专业专员";
    setSaving(true);
    setError("");
    try {
      const created = await api.addAgent(room.id, {
        name: finalName,
        title: finalTitle,
        provider: newProvider,
        model: newModel.trim() || undefined,
        sprite: newSprite,
        instructions:
          newInstructions.trim() ||
          `你是${finalName}（${finalTitle}），负责协助主管高质量推进当前工作区内的专业任务。`,
      });
      await onRefreshRoom();
      if (created?.id) {
        onSelectCreatedAgent?.(created.id);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const canAddMore = room.agents.length < 9;
  const seatBadge = initialSeatNumber ?? room.agents.length + 1;

  return (
    <dialog
      ref={dialogRef}
      className="memory-modal agent-config-modal"
      aria-labelledby="agent-config-title"
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="memory-modal-shell">
        <header className="memory-modal-header">
          {isCreateMode ? (
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <Character id={newSprite} label={newName || "新专员"} size={44} />
              <div className="memory-modal-title-wrap">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <h2 id="agent-config-title">
                    工位 #{seatBadge} · 入座新专员
                  </h2>
                  <span className="tl-meta-tag">{room.name}</span>
                </div>
                <div className="memory-folder-line">
                  <span className="muted">
                    选择角色形象、模型与岗位职责，确认后即刻入座办公区
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                minWidth: 0,
              }}
            >
              <Character id={sprite} label={name || agent?.name} size={44} />
              <div className="memory-modal-title-wrap">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <h2 id="agent-config-title">{agent?.name} · 成员工作台</h2>
                  <span className="tl-meta-tag">
                    {agent?.roleType === "lead" ? "工作室主管" : "专业专员"}
                  </span>
                </div>
                <div className="memory-folder-line">
                  <span className="muted">
                    {provider === "codex" ? "Codex CLI" : "Antigravity CLI"} ·{" "}
                    {model.trim() || "默认模型"}
                  </span>
                </div>
              </div>
            </div>
          )}

          <div className="memory-modal-head-actions">
            {!isCreateMode && agent && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() => void handleResetSession()}
                  title="清空短期 CLI 会话 ID 提速，同时完整保留文件夹长期记忆"
                >
                  <Icon name="refresh" size={13} />
                  轻装重置会话
                </button>
                {agent.roleType !== "lead" && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger-ghost"
                    disabled={saving}
                    onClick={() => void handleDelete()}
                  >
                    <Icon name="trash" size={13} />
                    移除
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              className="btn-icon"
              aria-label="关闭窗口"
              onClick={handleClose}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        {/* Studio Member Switcher Strip + "+ 入座新专员" */}
        <div className="memory-agent-strip" role="tablist" aria-label="切换工作区成员">
          {room.agents.map((ag) => {
            const active = !isCreateMode && ag.id === agent?.id;
            const agSprite = resolveSpriteKey(
              ag.avatar?.sprite,
              ag.roleType,
              ag.provider,
            );
            return (
              <button
                key={ag.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`memory-agent-pill ${active ? "is-active" : ""}`}
                onClick={() => switchToAgent(ag.id)}
              >
                <Character id={agSprite} label={ag.name} size={24} />
                <span>{ag.name}</span>
                {ag.roleType === "lead" && <em>主管</em>}
              </button>
            );
          })}
          {canAddMore && (
            <button
              type="button"
              role="tab"
              aria-selected={isCreateMode}
              className={`memory-agent-pill is-add-pill ${isCreateMode ? "is-active" : ""}`}
              onClick={switchToCreate}
            >
              <Icon name="plus" size={13} />
              <span>新增专员</span>
            </button>
          )}
        </div>

        {/* 4 Reversible Tabs when inspecting/configuring an existing member */}
        {!isCreateMode && (
          <div className="memory-subtabs" role="tablist" aria-label="成员工作台分组">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "profile"}
              onClick={() => {
                setError("");
                setNotice("");
                setTab("profile");
              }}
            >
              基础与模型{isProfileDirty ? " •" : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "abilities"}
              onClick={() => {
                setError("");
                setNotice("");
                setTab("abilities");
              }}
            >
              Skills ({skills.length}) & MCP ({mcpServers.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "memory"}
              onClick={() => {
                setError("");
                setNotice("");
                setTab("memory");
              }}
            >
              长期记忆{isMemoryDirty ? " •" : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "playbook"}
              onClick={() => {
                setError("");
                setNotice("");
                setTab("playbook");
              }}
            >
              进化 SOP 与复盘
              {snapshot?.recentLessons.length
                ? ` (${snapshot.recentLessons.length})`
                : ""}
            </button>
          </div>
        )}

        {error && (
          <div className="memory-banner is-error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="memory-banner is-ok" role="status">
            {notice}
          </div>
        )}

        {/* ==================== BODY ==================== */}
        {isCreateMode ? (
          <form
            id="create-specialist-form"
            className="memory-modal-body task-detail-scroll"
            onSubmit={handleCreateSpecialist}
          >
            <div className="agent-cfg-grid">
              <div className="field-label">
                <span>选择角色形象</span>
                <div className="agent-cfg-sprites">
                  {CHARACTER_PRESETS.map((preset) => {
                    const active = newSprite === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`agent-sprite-option ${active ? "is-active" : ""}`}
                        aria-pressed={active}
                        onClick={() => {
                          const prevPreset = CHARACTER_PRESETS.find(
                            (x) => x.id === newSprite,
                          );
                          setNewSprite(preset.id);
                          if (!newName.trim() || newName === prevPreset?.label) {
                            setNewName(preset.label);
                          }
                          if (
                            !newTitle.trim() ||
                            newTitle === prevPreset?.defaultTitle
                          ) {
                            setNewTitle(preset.defaultTitle);
                          }
                        }}
                      >
                        <Character
                          id={preset.id}
                          label={preset.label}
                          size={38}
                        />
                        <span>{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="form-columns">
                <label className="field-label">
                  专员姓名
                  <input
                    className="field-input"
                    required
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  职位头衔
                  <input
                    className="field-input"
                    required
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                  />
                </label>
              </div>

              <div className="form-columns">
                <label className="field-label">
                  CLI 执行引擎
                  <select
                    className="field-input"
                    value={newProvider}
                    onChange={(e) => {
                      setNewProvider(e.target.value as CliProvider);
                      setNewModel("");
                    }}
                  >
                    <option value="codex">Codex CLI</option>
                    <option value="antigravity">Antigravity CLI</option>
                  </select>
                </label>
                <label className="field-label">
                  使用模型
                  <ModelSelector
                    key={`new:${newProvider}`}
                    provider={newProvider}
                    value={newModel}
                    onChange={setNewModel}
                    ariaLabel="新专员使用模型"
                  />
                </label>
              </div>

              <label className="field-label">
                岗位职责说明（可选，留空自动生成）
                <textarea
                  className="memory-editor"
                  style={{ minHeight: 100 }}
                  placeholder="描述该专员负责的模块、专业要求或工作边界…"
                  value={newInstructions}
                  onChange={(e) => setNewInstructions(e.target.value)}
                />
              </label>
            </div>
          </form>
        ) : tab === "profile" ? (
          <form
            className="memory-modal-body task-detail-scroll"
            onSubmit={handleSaveProfile}
          >
            <div className="agent-cfg-grid">
              <div className="form-columns">
                <label className="field-label">
                  成员姓名
                  <input
                    className="field-input"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  职位头衔
                  <input
                    className="field-input"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
              </div>

              <div className="form-columns">
                <label className="field-label">
                  CLI 执行引擎
                  <select
                    className="field-input"
                    value={provider}
                    onChange={(e) => {
                      setProvider(e.target.value as CliProvider);
                      setModel("");
                    }}
                  >
                    <option value="codex">Codex CLI</option>
                    <option value="antigravity">Antigravity CLI</option>
                  </select>
                </label>
                <label className="field-label">
                  使用模型
                  <ModelSelector
                    key={`${agent?.id}:${provider}`}
                    provider={provider}
                    value={model}
                    onChange={setModel}
                    ariaLabel="成员使用模型"
                  />
                </label>
              </div>

              <div className="field-label">
                <span>角色形象</span>
                <div className="agent-cfg-sprites">
                  {CHARACTER_PRESETS.map((preset) => {
                    const active = sprite === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`agent-sprite-option ${active ? "is-active" : ""}`}
                        onClick={() => setSprite(preset.id)}
                        aria-pressed={active}
                      >
                        <Character
                          id={preset.id}
                          label={preset.label}
                          size={36}
                        />
                        <span>{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="field-label">
                岗位职责与系统指令 (System Instructions)
                <textarea
                  className="memory-editor"
                  style={{ minHeight: 120 }}
                  required
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                />
              </label>
            </div>
          </form>
        ) : tab === "abilities" ? (
          <div className="memory-modal-body task-detail-scroll">
            <div className="agent-cfg-grid">
              <section className="task-detail-box">
                <div className="workbench-sec-head">
                  <strong>分配专业 Skills</strong>
                  {onOpenGlobalLibrary && agent && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        if (!confirmDiscardIfDirty()) return;
                        onOpenGlobalLibrary("skills", agent.id);
                      }}
                    >
                      管理工作区公共 Skill 库 →
                    </button>
                  )}
                </div>
                {room.skills.length === 0 ? (
                  <p className="muted">
                    当前工作区尚未登记自定义 Skill，可点击右上角前往公共库添加。
                  </p>
                ) : (
                  <div className="ability-check-list">
                    {room.skills.map((sk) => {
                      const checked = skills.includes(sk.id);
                      return (
                        <label
                          key={sk.id}
                          className={`ability-check-card ${checked ? "is-checked" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSkill(sk.id)}
                          />
                          <div>
                            <strong>{sk.id}</strong>
                            <small>{sk.path}</small>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="task-detail-box">
                <div className="workbench-sec-head">
                  <strong>分配外部 MCP 服务</strong>
                  {onOpenGlobalLibrary && agent && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        if (!confirmDiscardIfDirty()) return;
                        onOpenGlobalLibrary("mcp", agent.id);
                      }}
                    >
                      管理工作区公共 MCP →
                    </button>
                  )}
                </div>
                <p className="muted" style={{ marginBottom: 8 }}>
                  内置团队协作与记忆服务 <code>agent-office-orchestrator</code>{" "}
                  已默认注入全部成员。
                </p>
                {room.mcpServers.length === 0 ? (
                  <p className="muted">当前工作区暂无额外外部 MCP 服务。</p>
                ) : (
                  <div className="ability-check-list">
                    {room.mcpServers.map((srv) => {
                      const checked = mcpServers.includes(srv.name);
                      return (
                        <label
                          key={srv.name}
                          className={`ability-check-card ${checked ? "is-checked" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleMcp(srv.name)}
                          />
                          <div>
                            <strong>{srv.name}</strong>
                            <small>{srv.transport}</small>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          </div>
        ) : tab === "memory" ? (
          <div className="memory-modal-body">
            <div className="workbench-inline-bar">
              <div className="workbench-seg" role="group" aria-label="记忆范围">
                <button
                  type="button"
                  className={memorySubView === "self" ? "is-active" : ""}
                  onClick={() => setMemorySubView("self")}
                >
                  个人记忆 (memory.md)
                </button>
                <button
                  type="button"
                  className={memorySubView === "shared" ? "is-active" : ""}
                  onClick={() => setMemorySubView("shared")}
                >
                  团队公共记忆 (shared.md)
                </button>
              </div>
              {snapshot && (
                <div className="memory-folder-line">
                  <code>{snapshot.agentFolder}</code>
                  {typeof window !== "undefined" &&
                    window.agentOfficeDesktop?.isDesktop && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          void window.agentOfficeDesktop?.openPath(
                            snapshot.agentFolder,
                          )
                        }
                      >
                        <Icon name="folder" size={13} />
                        打开目录
                      </button>
                    )}
                </div>
              )}
            </div>

            {memoryLoading && !snapshot ? (
              <div className="memory-empty">正在读取本地记忆文件…</div>
            ) : (
              <>
                <form
                  className="memory-quick-form"
                  onSubmit={handleQuickAddMemory}
                >
                  <input
                    className="field-input"
                    placeholder={
                      memorySubView === "shared"
                        ? "向全团队公共记忆补充项目架构事实或红线约定…"
                        : `向 ${agent?.name} 补充个人避坑要点或工作偏好…`
                    }
                    value={quickInput}
                    onChange={(e) => setQuickInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={saving || !quickInput.trim()}
                  >
                    <Icon name="plus" size={14} />
                    追加写入
                  </button>
                </form>

                <textarea
                  className="memory-editor"
                  spellCheck={false}
                  value={memorySubView === "self" ? memoryDraft : sharedDraft}
                  onChange={(e) => {
                    if (memorySubView === "self")
                      setMemoryDraft(e.target.value);
                    else setSharedDraft(e.target.value);
                  }}
                />
              </>
            )}
          </div>
        ) : (
          <div className="memory-modal-body">
            <div className="workbench-inline-bar">
              <div className="workbench-seg" role="group" aria-label="SOP 与复盘切换">
                <button
                  type="button"
                  className={sopSubView === "playbook" ? "is-active" : ""}
                  onClick={() => setSopSubView("playbook")}
                >
                  自我进化 SOP (playbook.md)
                </button>
                <button
                  type="button"
                  className={sopSubView === "lessons" ? "is-active" : ""}
                  onClick={() => setSopSubView("lessons")}
                >
                  复盘沉淀日志 ({snapshot?.recentLessons.length ?? 0})
                </button>
              </div>
            </div>

            {memoryLoading && !snapshot ? (
              <div className="memory-empty">正在读取本地 SOP 与复盘记录…</div>
            ) : sopSubView === "lessons" ? (
              <div className="lessons-feed">
                {!snapshot?.recentLessons.length ? (
                  <p className="memory-empty">
                    暂无自动复盘条目。成员在执行任务中沉淀项目认知、更新 SOP 或收到反馈后会自动归档于此。
                  </p>
                ) : (
                  snapshot.recentLessons.map((item, idx) => (
                    <div
                      key={`${item.timestamp}-${idx}`}
                      className="lesson-row"
                    >
                      <div className="lesson-meta">
                        <span className={`lesson-kind kind-${item.kind}`}>
                          {KIND_LABELS[item.kind] ?? item.kind}
                        </span>
                        <time>
                          {new Date(item.timestamp).toLocaleString("zh-CN")}
                        </time>
                      </div>
                      <p>{item.summary}</p>
                    </div>
                  ))
                )}
              </div>
            ) : (
              <>
                <form
                  className="memory-quick-form"
                  onSubmit={handleQuickAddMemory}
                >
                  <input
                    className="field-input"
                    placeholder={`为 ${agent?.name} 新增一条执行准则（例：修改路由后必须先运行 typecheck）…`}
                    value={quickInput}
                    onChange={(e) => setQuickInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={saving || !quickInput.trim()}
                  >
                    <Icon name="plus" size={14} />
                    新增准则
                  </button>
                </form>

                <textarea
                  className="memory-editor"
                  spellCheck={false}
                  value={playbookDraft}
                  onChange={(e) => setPlaybookDraft(e.target.value)}
                />
              </>
            )}
          </div>
        )}

        {/* ==================== FOOTER ==================== */}
        <footer className="memory-modal-footer">
          <span className="muted">
            {isCreateMode
              ? "入座后在画布单击可对话，双击可随时修改配置与记忆"
              : tab === "memory" || tab === "playbook"
                ? "派单时系统会自动按上下文预算注入上述 Markdown 记忆与 SOP"
                : "上方标签页可随时切换查看该成员的长期记忆与进化 SOP"}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn" onClick={handleClose}>
              关闭
            </button>
            {isCreateMode ? (
              <button
                type="submit"
                form="create-specialist-form"
                className="btn btn-primary"
                disabled={saving || !newName.trim() || !newTitle.trim()}
              >
                <Icon name="check" size={14} />
                {saving ? "创建中…" : "确认入座"}
              </button>
            ) : tab === "profile" || tab === "abilities" ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || !isProfileDirty}
                onClick={() => void handleSaveProfile()}
              >
                <Icon name="check" size={14} />
                {saving ? "保存中…" : "保存配置"}
              </button>
            ) : !(tab === "playbook" && sopSubView === "lessons") ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || !isMemoryDirty}
                onClick={() => void handleSaveMemory()}
              >
                <Icon name="check" size={14} />
                {saving ? "保存中…" : "保存记忆文件"}
              </button>
            ) : null}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
