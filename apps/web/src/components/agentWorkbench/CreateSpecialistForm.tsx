import type { FormEvent, ReactNode } from "react";
import { CHARACTER_PRESETS, type CliProvider } from "@agent-office/shared";
import { ModelSelector } from "../ModelSelector";
import { ReasoningSelector } from "../ReasoningSelector";
import { ENGINE_IDS, ENGINE_LABELS, engineTargetLabel } from "../../engines";
import type { SpecialistDraft } from "./profileDraft";
import { SpritePicker } from "./SpritePicker";

/** 底部「确认入座」按钮位于表单外，通过 form 属性关联此 id 提交。 */
export const CREATE_SPECIALIST_FORM_ID = "create-specialist-form";

interface Props {
  draft: SpecialistDraft;
  header?: ReactNode;
  onChange: (patch: Partial<SpecialistDraft>) => void;
  onSubmit: (e: FormEvent) => void;
}

export function CreateSpecialistForm({
  draft,
  header,
  onChange,
  onSubmit,
}: Props) {
  /** 姓名 / 头衔仍是上一个预设的默认值（或为空）时跟随新预设，用户手动改过则保留。 */
  const pickSprite = (presetId: string) => {
    const prevPreset = CHARACTER_PRESETS.find((x) => x.id === draft.sprite);
    const nextPreset = CHARACTER_PRESETS.find((x) => x.id === presetId);
    const patch: Partial<SpecialistDraft> = { sprite: presetId };
    if (
      nextPreset &&
      (!draft.name.trim() || draft.name === prevPreset?.label)
    ) {
      patch.name = nextPreset.label;
    }
    if (
      nextPreset &&
      (!draft.title.trim() || draft.title === prevPreset?.defaultTitle)
    ) {
      patch.title = nextPreset.defaultTitle;
    }
    onChange(patch);
  };

  return (
    <form
      id={CREATE_SPECIALIST_FORM_ID}
      className="memory-modal-body task-detail-scroll"
      onSubmit={onSubmit}
    >
      {header}
      <div className="agent-cfg-grid">
        <div className="field-label">
          <span>选择角色形象</span>
          <SpritePicker value={draft.sprite} size={38} onSelect={pickSprite} />
        </div>

        <div className="form-columns">
          <label className="field-label">
            专员姓名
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
              key={`new:${draft.provider}`}
              provider={draft.provider}
              value={draft.model}
              onChange={(model) => onChange({ model, reasoningEffort: "" })}
              ariaLabel={`新专员${engineTargetLabel(draft.provider)}`}
            />
          </label>
        </div>
        <ReasoningSelector
          provider={draft.provider}
          model={draft.model}
          value={draft.reasoningEffort}
          onChange={onChange}
        />

        <label className="field-label">
          岗位职责说明（可选，留空自动生成）
          <textarea
            className="memory-editor"
            style={{ minHeight: 100 }}
            placeholder="描述该专员负责的模块、专业要求或工作边界…"
            value={draft.instructions}
            onChange={(e) => onChange({ instructions: e.target.value })}
          />
        </label>
      </div>
    </form>
  );
}
