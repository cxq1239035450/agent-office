import type { FormEvent } from "react";
import type { CliProvider } from "@agent-office/shared";
import { ModelSelector } from "../ModelSelector";
import { ReasoningSelector } from "../ReasoningSelector";
import { ENGINE_IDS, ENGINE_LABELS, engineTargetLabel } from "../../engines";
import type { ProfileDraft } from "./profileDraft";
import { SpritePicker } from "./SpritePicker";

interface Props {
  /** 用于在切换成员时重建 ModelSelector，避免沿用上一位成员的模型候选列表。 */
  agentId: string | undefined;
  draft: ProfileDraft;
  onChange: (patch: Partial<ProfileDraft>) => void;
  onSubmit: (e: FormEvent) => void;
}

export function ProfileTab({ agentId, draft, onChange, onSubmit }: Props) {
  return (
    <form className="memory-modal-body task-detail-scroll" onSubmit={onSubmit}>
      <div className="agent-cfg-grid">
        <div className="form-columns">
          <label className="field-label">
            成员姓名
            <input
              className="field-input"
              required
              value={draft.name}
              onChange={(e) => onChange({ name: e.target.value })}
            />
          </label>
          <label className="field-label">
            职位头衔
            <input
              className="field-input"
              required
              value={draft.title}
              onChange={(e) => onChange({ title: e.target.value })}
            />
          </label>
        </div>

        <div className="form-columns">
          <label className="field-label">
            执行引擎
            <select
              className="field-input"
              value={draft.provider}
              onChange={(e) =>
                onChange({
                  provider: e.target.value as CliProvider,
                  model: "",
                  reasoningEffort: "",
                })
              }
            >
              {ENGINE_IDS.map((id) => (
                <option value={id} key={id}>
                  {ENGINE_LABELS[id]}
                </option>
              ))}
            </select>
          </label>
          <label className="field-label">
            {engineTargetLabel(draft.provider)}
            <ModelSelector
              key={`${agentId}:${draft.provider}`}
              provider={draft.provider}
              value={draft.model}
              onChange={(model) => onChange({ model, reasoningEffort: "" })}
              ariaLabel={`成员${engineTargetLabel(draft.provider)}`}
            />
          </label>
        </div>
        <ReasoningSelector
          provider={draft.provider}
          model={draft.model}
          value={draft.reasoningEffort}
          onChange={onChange}
        />

        <div className="field-label">
          <span>角色形象</span>
          <SpritePicker
            value={draft.sprite}
            size={36}
            onSelect={(sprite) => onChange({ sprite })}
          />
        </div>

        <label className="field-label">
          岗位职责与系统指令 (System Instructions)
          <textarea
            className="memory-editor"
            style={{ minHeight: 120 }}
            required
            value={draft.instructions}
            onChange={(e) => onChange({ instructions: e.target.value })}
          />
        </label>
      </div>
    </form>
  );
}
