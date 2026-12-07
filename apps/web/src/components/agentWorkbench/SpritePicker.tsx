import { CHARACTER_PRESETS } from "@agent-office/shared";
import { Character } from "../Character";

interface Props {
  value: string;
  size: number;
  onSelect: (presetId: string) => void;
}

/** 角色形象选择网格，新专员表单与成员资料页共用。 */
export function SpritePicker({ value, size, onSelect }: Props) {
  return (
    <div className="agent-cfg-sprites">
      {CHARACTER_PRESETS.map((preset) => {
        const active = value === preset.id;
        return (
          <button
            key={preset.id}
            type="button"
            className={`agent-sprite-option ${active ? "is-active" : ""}`}
            aria-pressed={active}
            onClick={() => onSelect(preset.id)}
          >
            <Character id={preset.id} label={preset.label} size={size} />
            <span>{preset.label}</span>
          </button>
        );
      })}
    </div>
  );
}
