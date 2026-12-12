import type { FormEvent } from "react";
import type { AgentMemorySnapshot } from "@agent-office/shared";
import { Icon } from "../Icon";
import { MemoryQuickForm } from "./MemoryQuickForm";

export type MemoryScope = "self" | "shared";

interface Props {
  scope: MemoryScope;
  onScopeChange: (scope: MemoryScope) => void;
  snapshot: AgentMemorySnapshot | null;
  loading: boolean;
  agentName: string | undefined;
  saving: boolean;
  quickInput: string;
  onQuickInputChange: (value: string) => void;
  onQuickSubmit: (e: FormEvent) => void;
  memoryDraft: string;
  sharedDraft: string;
  onMemoryDraftChange: (value: string) => void;
  onSharedDraftChange: (value: string) => void;
}

export function MemoryTab({
  scope,
  onScopeChange,
  snapshot,
  loading,
  agentName,
  saving,
  quickInput,
  onQuickInputChange,
  onQuickSubmit,
  memoryDraft,
  sharedDraft,
  onMemoryDraftChange,
  onSharedDraftChange,
}: Props) {
  return (
    <div className="memory-modal-body">
      <div className="workbench-inline-bar">
        <div className="workbench-seg" role="group" aria-label="记忆范围">
          <button
            type="button"
            className={scope === "self" ? "is-active" : ""}
            onClick={() => onScopeChange("self")}
          >
            个人记忆 (memory.md)
          </button>
          <button
            type="button"
            className={scope === "shared" ? "is-active" : ""}
            onClick={() => onScopeChange("shared")}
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

      {loading && !snapshot ? (
        <div className="memory-empty">正在读取本地记忆文件…</div>
      ) : (
        <>
          <MemoryQuickForm
            placeholder={
              scope === "shared"
                ? "向全团队公共记忆补充项目架构事实或红线约定…"
                : `向 ${agentName} 补充个人避坑要点或工作偏好…`
            }
            submitLabel="追加写入"
            value={quickInput}
            saving={saving}
            onChange={onQuickInputChange}
            onSubmit={onQuickSubmit}
          />

          <textarea
            className="memory-editor"
            spellCheck={false}
            value={scope === "self" ? memoryDraft : sharedDraft}
            onChange={(e) => {
              if (scope === "self") onMemoryDraftChange(e.target.value);
              else onSharedDraftChange(e.target.value);
            }}
          />
        </>
      )}
    </div>
  );
}
