import { useEffect, useRef, useState } from "react";
import type {
  AgentMemorySnapshot,
  LessonEntry,
  RoomConfig,
} from "@agent-office/shared";
import { api } from "../api/client";
import { Character } from "./Character";
import { Icon } from "./Icon";
import { resolveSpriteKey } from "../game/pixelSprites";
import "../styles/memoryModal.css";

interface Props {
  room: RoomConfig;
  initialAgentId: string;
  onClose: () => void;
}

type MemoryTab = "memory" | "playbook" | "shared" | "lessons";

const KIND_LABELS: Record<LessonEntry["kind"], string> = {
  insight: "项目认知",
  playbook: "SOP进化",
  pitfall: "避坑记录",
  feedback: "人工反馈",
};

export function MemoryModal({ room, initialAgentId, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [agentId, setAgentId] = useState(initialAgentId);
  const [activeTab, setActiveTab] = useState<MemoryTab>("memory");
  const [snapshot, setSnapshot] = useState<AgentMemorySnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [memoryDraft, setMemoryDraft] = useState("");
  const [playbookDraft, setPlaybookDraft] = useState("");
  const [sharedDraft, setSharedDraft] = useState("");
  const [quickInput, setQuickInput] = useState("");

  useEffect(() => {
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }, []);

  const loadMemory = async (targetAgentId: string) => {
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const data = await api.getAgentMemory(room.id, targetAgentId);
      setSnapshot(data);
      setMemoryDraft(data.memory);
      setPlaybookDraft(data.playbook);
      setSharedDraft(data.sharedMemory);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMemory(agentId);
  }, [room.id, agentId]);

  const currentAgent =
    room.agents.find((a) => a.id === agentId) ?? room.agents[0];

  const isDirty =
    Boolean(snapshot) &&
    (memoryDraft !== snapshot!.memory ||
      playbookDraft !== snapshot!.playbook ||
      sharedDraft !== snapshot!.sharedMemory);

  const handleSave = async () => {
    if (!currentAgent) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const updated = await api.updateAgentMemory(room.id, currentAgent.id, {
        memory: memoryDraft,
        playbook: playbookDraft,
        sharedMemory: sharedDraft,
      });
      setSnapshot(updated);
      setMemoryDraft(updated.memory);
      setPlaybookDraft(updated.playbook);
      setSharedDraft(updated.sharedMemory);
      setNotice("已保存至员工本地记忆文件夹");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = quickInput.trim();
    if (!text || !currentAgent) return;
    setSaving(true);
    setError("");
    try {
      if (activeTab === "playbook") {
        await api.evolveAgentPlaybook(room.id, currentAgent.id, { rule: text });
      } else if (activeTab === "shared") {
        await api.recordAgentMemory(room.id, currentAgent.id, {
          scope: "shared",
          content: text,
        });
      } else {
        await api.recordAgentMemory(room.id, currentAgent.id, {
          scope: "self",
          content: text,
          kind: "feedback",
        });
      }
      setQuickInput("");
      await loadMemory(currentAgent.id);
      setNotice("已追加并归档至文件夹");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleResetSession = async () => {
    if (!currentAgent) return;
    try {
      await api.resetAgentSession(room.id, currentAgent.id);
      await loadMemory(currentAgent.id);
      setNotice("短期会话已轻装重置，文件夹长期记忆完整保留");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="memory-modal"
      aria-labelledby="memory-modal-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="memory-modal-shell">
        <header className="memory-modal-header">
          <div className="memory-modal-title-wrap">
            <h2 id="memory-modal-title">
              文件夹长期记忆与自我优化 SOP · {room.name}
            </h2>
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
                      打开文件夹
                    </button>
                  )}
              </div>
            )}
          </div>
          <div className="memory-modal-head-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleResetSession}
              title="清空 CLI 短期会话 ID 加速响应，同时保留文件夹内的长期记忆与 SOP"
            >
              <Icon name="refresh" size={13} />
              {snapshot?.hasActiveSession
                ? "重置短期会话 (已激活)"
                : "轻装重置会话"}
            </button>
            <button
              type="button"
              className="btn-icon"
              aria-label="关闭长期记忆窗口"
              onClick={onClose}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        <div className="memory-agent-strip" role="tablist" aria-label="选择成员">
          {room.agents.map((ag) => {
            const active = ag.id === currentAgent?.id;
            const sprite = resolveSpriteKey(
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
                onClick={() => setAgentId(ag.id)}
              >
                <Character id={sprite} label={ag.name} size={26} />
                <span>{ag.name}</span>
                {ag.roleType === "lead" && <em>主管</em>}
              </button>
            );
          })}
        </div>

        <div className="memory-subtabs" role="tablist" aria-label="记忆文件视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "memory"}
            onClick={() => setActiveTab("memory")}
          >
            个人长期记忆 (memory.md)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "playbook"}
            onClick={() => setActiveTab("playbook")}
          >
            自我进化 SOP (playbook.md)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "shared"}
            onClick={() => setActiveTab("shared")}
          >
            工作室公共记忆 (shared.md)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "lessons"}
            onClick={() => setActiveTab("lessons")}
          >
            自动沉淀记录 ({snapshot?.recentLessons.length ?? 0})
          </button>
        </div>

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

        <div className="memory-modal-body">
          {loading && !snapshot ? (
            <div className="memory-empty">正在读取磁盘记忆文件…</div>
          ) : activeTab === "lessons" ? (
            <div className="lessons-feed">
              {!snapshot?.recentLessons.length ? (
                <p className="memory-empty">
                  暂无自动复盘条目。员工在执行流程中探明新架构、更新 SOP 或收到人工驳回时会自动归档于此。
                </p>
              ) : (
                snapshot.recentLessons.map((item, idx) => (
                  <div key={`${item.timestamp}-${idx}`} className="lesson-row">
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
              <form className="memory-quick-form" onSubmit={handleQuickAdd}>
                <input
                  className="field-input"
                  placeholder={
                    activeTab === "playbook"
                      ? `为 ${currentAgent?.name} 新增一条执行准则（例：修改路由后必须先运行 tsc --noEmit）…`
                      : activeTab === "shared"
                        ? "向全团队公共记忆补充架构事实或全局红线…"
                        : `向 ${currentAgent?.name} 补充避坑铁律或偏好要求…`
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
                  快速写入
                </button>
              </form>

              <textarea
                className="memory-editor"
                spellCheck={false}
                value={
                  activeTab === "memory"
                    ? memoryDraft
                    : activeTab === "playbook"
                      ? playbookDraft
                      : sharedDraft
                }
                onChange={(e) => {
                  if (activeTab === "memory") setMemoryDraft(e.target.value);
                  else if (activeTab === "playbook")
                    setPlaybookDraft(e.target.value);
                  else setSharedDraft(e.target.value);
                }}
              />
            </>
          )}
        </div>

        <footer className="memory-modal-footer">
          <span className="muted">
            每次派单前系统会自动按预算注入上述 Markdown 记忆与绑定的 SKILL.md
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
            {activeTab !== "lessons" && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || !isDirty}
                onClick={handleSave}
              >
                <Icon name="check" size={14} />
                {saving ? "保存中…" : "保存文件修改"}
              </button>
            )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
