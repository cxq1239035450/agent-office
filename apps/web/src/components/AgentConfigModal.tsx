import { useEffect, useRef, useState, type FormEvent } from "react";
import { CHARACTER_PRESETS, type RoomConfig } from "@agent-office/shared";
import { api, type HealthResponse } from "../api/client";
import { Icon } from "./Icon";
import { AbilitiesTab } from "./agentWorkbench/AbilitiesTab";
import {
  CREATE_SPECIALIST_FORM_ID,
  CreateSpecialistForm,
} from "./agentWorkbench/CreateSpecialistForm";
import { MemberStrip } from "./agentWorkbench/MemberStrip";
import { MemoryTab, type MemoryScope } from "./agentWorkbench/MemoryTab";
import { PlaybookTab, type PlaybookView } from "./agentWorkbench/PlaybookTab";
import { ProfileTab } from "./agentWorkbench/ProfileTab";
import {
  initialSpecialistDraft,
  isProfileDraftDirty,
  profileDraftFromAgent,
  toggleListItem,
  type ProfileDraft,
  type SpecialistDraft,
} from "./agentWorkbench/profileDraft";
import { useAgentMemory } from "./agentWorkbench/useAgentMemory";
import { WorkbenchHeader } from "./agentWorkbench/WorkbenchHeader";
import { WorkbenchTabs, type AgentWorkbenchTab } from "./agentWorkbench/WorkbenchTabs";
import { TeamPresetPicker } from "./TeamPresetPicker";
import { MAX_ROOM_AGENTS } from "./teamPresets";
import "../styles/memoryModal.css";

export type { AgentWorkbenchTab } from "./agentWorkbench/WorkbenchTabs";

interface Props {
  room: RoomConfig;
  health?: HealthResponse | null;
  /** Pass null to open directly in "create new specialist" mode (e.g. clicking an empty desk) */
  initialAgentId: string | null;
  initialSeatNumber?: number;
  initialTab?: AgentWorkbenchTab;
  onClose: () => void;
  onRefreshRoom: () => Promise<void>;
  onSelectCreatedAgent?: (agentId: string) => void;
  onOpenGlobalLibrary?: (page: "skills" | "mcp", returnAgentId: string) => void;
}

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : String(err);
const sameDraft = (a: ProfileDraft, b: ProfileDraft) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * 成员工作台弹窗：编辑资料与能力、长期记忆、进化 SOP，或在空工位入座新专员。
 * 切换成员 / 页签 / 关闭前统一经过 confirmDiscardIfDirty，防止未保存的草稿被静默丢弃。
 */
export function AgentConfigModal({
  room,
  health,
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
  const [memoryScope, setMemoryScope] = useState<MemoryScope>("self");
  const [playbookView, setPlaybookView] = useState<PlaybookView>("playbook");

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const agent = room.agents.find((a) => a.id === agentId) ?? room.agents[0];

  const [profile, setProfile] = useState<ProfileDraft>(() =>
    profileDraftFromAgent(agent),
  );
  const patchProfile = (patch: Partial<ProfileDraft>) =>
    setProfile((prev) => ({ ...prev, ...patch }));

  const memory = useAgentMemory(room.id, setError);
  const [quickInput, setQuickInput] = useState("");

  const [specialist, setSpecialist] = useState<SpecialistDraft>(
    initialSpecialistDraft,
  );
  const patchSpecialist = (patch: Partial<SpecialistDraft>) =>
    setSpecialist((prev) => ({ ...prev, ...patch }));

  useEffect(() => {
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }, []);

  /** Server values the form was last synced to; edits are measured against this, not the live agent. */
  const profileBaseline = useRef<{
    agentId: string;
    draft: ProfileDraft;
  } | null>(null);

  // Switching agent always resets the draft; a background room update must not wipe unsaved edits.
  useEffect(() => {
    if (!agent) return;
    const next = profileDraftFromAgent(agent);
    const baseline = profileBaseline.current;
    const editedSinceSync =
      baseline?.agentId === agent.id && !sameDraft(profile, baseline.draft);
    if (editedSinceSync && !sameDraft(profile, next)) return;
    profileBaseline.current = { agentId: agent.id, draft: next };
    setProfile(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on agent identity and room revision; `profile` is read only to protect unsaved edits
  }, [agent?.id, room.updatedAt]);
  useEffect(() => {
    if (isCreateMode || !agent) return;
    if (
      (tab === "memory" || tab === "playbook") &&
      memory.memoryLoadedFor !== agent.id
    ) {
      void memory.loadMemory(agent.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadMemory is recreated every render; depending on it would restart the request on each render
  }, [isCreateMode, agent?.id, tab, memory.memoryLoadedFor]);

  const isProfileDirty =
    !isCreateMode && Boolean(agent) && isProfileDraftDirty(profile, agent);

  const isMemoryDirty =
    !isCreateMode &&
    Boolean(memory.snapshot) &&
    memory.memoryLoadedFor === agent?.id &&
    (memory.memoryDraft !== memory.snapshot!.memory ||
      memory.playbookDraft !== memory.snapshot!.playbook ||
      memory.sharedDraft !== memory.snapshot!.sharedMemory);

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

  const switchTab = (next: AgentWorkbenchTab) => {
    setError("");
    setNotice("");
    setTab(next);
  };

  const toggleSkill = (id: string) => {
    setNotice("");
    setProfile((prev) => ({
      ...prev,
      skills: toggleListItem(prev.skills, id),
    }));
  };

  const toggleMcp = (serverName: string) => {
    setNotice("");
    setProfile((prev) => ({
      ...prev,
      mcpServers: toggleListItem(prev.mcpServers, serverName),
    }));
  };

  const handleSaveProfile = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!agent) return;
    if (
      !profile.name.trim() ||
      !profile.title.trim() ||
      !profile.instructions.trim()
    ) {
      setError("请完整填写成员姓名、职位与职责说明。");
      setTab("profile");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    const saved: ProfileDraft = {
      name: profile.name.trim(),
      title: profile.title.trim(),
      provider: profile.provider,
      model: profile.model.trim(),
      reasoningEffort: profile.reasoningEffort,
      sprite: profile.sprite,
      instructions: profile.instructions.trim(),
      skills: profile.skills,
      mcpServers: profile.mcpServers,
    };
    try {
      await api.updateAgent(room.id, agent.id, saved);
      profileBaseline.current = { agentId: agent.id, draft: saved };
      setProfile(saved);
      await onRefreshRoom();
      setNotice(
        "成员配置已保存。已运行的终端会保留原配置，关闭并重开后应用新配置。",
      );
    } catch (err) {
      setError(errorText(err));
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
        memory: memory.memoryDraft,
        playbook: memory.playbookDraft,
        sharedMemory: memory.sharedDraft,
      });
      memory.applySnapshot(updated);
      setNotice("长期记忆与 SOP 文件已保存至本地目录");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  /** SOP 页追加执行准则；记忆页按当前范围追加到个人或团队公共记忆。 */
  const handleQuickAddMemory = async (e: FormEvent) => {
    e.preventDefault();
    const text = quickInput.trim();
    if (!text || !agent) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (tab === "playbook") {
        await api.evolveAgentPlaybook(room.id, agent.id, { rule: text });
      } else if (memoryScope === "shared") {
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
      await memory.loadMemory(agent.id);
      setNotice("已追加写入本地记忆文件");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleResetSession = async () => {
    if (!agent) return;
    setError("");
    try {
      await api.resetAgentSession(room.id, agent.id);
      if (memory.memoryLoadedFor === agent.id) {
        await memory.loadMemory(agent.id);
      }
      setNotice("短期会话已轻装重置，文件夹长期记忆完整保留");
    } catch (err) {
      setError(errorText(err));
    }
  };

  const handleDelete = async () => {
    if (!agent || agent.roleType === "lead") return;
    if (!window.confirm(`移除「${agent.name}」将同时关闭其常驻终端，继续吗？`))
      return;
    setSaving(true);
    try {
      await api.removeAgent(room.id, agent.id);
      await onRefreshRoom();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  };

  const handleCreateSpecialist = async (e: FormEvent) => {
    e.preventDefault();
    const preset = CHARACTER_PRESETS.find((p) => p.id === specialist.sprite);
    const finalName = specialist.name.trim() || preset?.label || "新专员";
    const finalTitle =
      specialist.title.trim() || preset?.defaultTitle || "专业专员";
    setSaving(true);
    setError("");
    try {
      const created = await api.addAgent(room.id, {
        name: finalName,
        title: finalTitle,
        provider: specialist.provider,
        model: specialist.model.trim() || undefined,
        reasoningEffort: specialist.reasoningEffort || undefined,
        sprite: specialist.sprite,
        instructions:
          specialist.instructions.trim() ||
          `你是${finalName}（${finalTitle}），负责协助主管高质量推进当前工作区内的专业任务。`,
      });
      await onRefreshRoom();
      if (created?.id) {
        onSelectCreatedAgent?.(created.id);
      }
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const canAddMore = room.agents.length < MAX_ROOM_AGENTS;
  const seatBadge = initialSeatNumber ?? room.agents.length + 1;
  const lessonCount = memory.snapshot?.recentLessons.length;

  const tabLabels: Record<AgentWorkbenchTab, string> = {
    profile: `基础与模型${isProfileDirty ? " •" : ""}`,
    abilities: `Skills (${profile.skills.length}) & MCP (${profile.mcpServers.length})`,
    memory: `长期记忆${isMemoryDirty ? " •" : ""}`,
    playbook: `进化 SOP 与复盘${lessonCount ? ` (${lessonCount})` : ""}`,
  };

  const renderBody = () => {
    if (isCreateMode) {
      return (
        <CreateSpecialistForm
          draft={specialist}
          header={
            canAddMore ? (
              <TeamPresetPicker
                compact
                room={room}
                health={health}
                onRefreshRoom={onRefreshRoom}
                onCompleted={(presetName, addedCount) => {
                  setNotice(
                    `已一键组建「${presetName}」，新增 ${addedCount} 位专员入座`,
                  );
                  setIsCreateMode(false);
                }}
              />
            ) : undefined
          }
          onChange={patchSpecialist}
          onSubmit={handleCreateSpecialist}
        />
      );
    }
    switch (tab) {
      case "profile":
        return (
          <ProfileTab
            agentId={agent?.id}
            draft={profile}
            onChange={patchProfile}
            onSubmit={handleSaveProfile}
          />
        );
      case "abilities":
        return (
          <AbilitiesTab
            room={room}
            skills={profile.skills}
            mcpServers={profile.mcpServers}
            onToggleSkill={toggleSkill}
            onToggleMcp={toggleMcp}
            onOpenLibrary={
              onOpenGlobalLibrary && agent
                ? (page) => {
                    if (!confirmDiscardIfDirty()) return;
                    onOpenGlobalLibrary(page, agent.id);
                  }
                : undefined
            }
          />
        );
      case "memory":
        return (
          <MemoryTab
            scope={memoryScope}
            onScopeChange={setMemoryScope}
            snapshot={memory.snapshot}
            loading={memory.memoryLoading}
            agentName={agent?.name}
            saving={saving}
            quickInput={quickInput}
            onQuickInputChange={setQuickInput}
            onQuickSubmit={handleQuickAddMemory}
            memoryDraft={memory.memoryDraft}
            sharedDraft={memory.sharedDraft}
            onMemoryDraftChange={memory.setMemoryDraft}
            onSharedDraftChange={memory.setSharedDraft}
          />
        );
      case "playbook":
        return (
          <PlaybookTab
            view={playbookView}
            onViewChange={setPlaybookView}
            snapshot={memory.snapshot}
            loading={memory.memoryLoading}
            agentName={agent?.name}
            saving={saving}
            quickInput={quickInput}
            onQuickInputChange={setQuickInput}
            onQuickSubmit={handleQuickAddMemory}
            playbookDraft={memory.playbookDraft}
            onPlaybookDraftChange={memory.setPlaybookDraft}
          />
        );
    }
  };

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
        <WorkbenchHeader
          roomName={room.name}
          isCreateMode={isCreateMode}
          seatBadge={seatBadge}
          agent={agent}
          sprite={isCreateMode ? specialist.sprite : profile.sprite}
          name={isCreateMode ? specialist.name : profile.name}
          provider={profile.provider}
          model={profile.model}
          saving={saving}
          onResetSession={() => void handleResetSession()}
          onDelete={() => void handleDelete()}
          onClose={handleClose}
        />

        <MemberStrip
          agents={room.agents}
          activeAgentId={isCreateMode ? undefined : agent?.id}
          isCreateMode={isCreateMode}
          canAddMore={canAddMore}
          onSelect={switchToAgent}
          onCreate={switchToCreate}
        />

        {!isCreateMode && (
          <WorkbenchTabs tab={tab} labels={tabLabels} onSelect={switchTab} />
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

        {renderBody()}

        <footer className="memory-modal-footer">
          <span className="muted">
            {isCreateMode
              ? "入座后单击铭牌切换对话，右键点击人物可打开「配置与记忆」"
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
                form={CREATE_SPECIALIST_FORM_ID}
                className="btn btn-primary"
                disabled={
                  saving || !specialist.name.trim() || !specialist.title.trim()
                }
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
            ) : !(tab === "playbook" && playbookView === "lessons") ? (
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
