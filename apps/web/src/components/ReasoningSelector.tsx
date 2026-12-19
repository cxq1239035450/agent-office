import {
  CLI_EFFORTS,
  type CliProvider,
  type ReasoningEffort,
} from "@agent-office/shared";
import { useOfficeStore } from "../store/officeStore";

const LABELS: Record<ReasoningEffort, string> = {
  off: "关闭",
  none: "无",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
  ultra: "超高",
  persistent: "持续推理",
};

interface Props {
  provider: CliProvider;
  model: string;
  value: ReasoningEffort | "";
  onChange: (patch: {
    model: string;
    reasoningEffort: ReasoningEffort | "";
  }) => void;
  label?: string;
}

export function ReasoningSelector({
  provider,
  model,
  value,
  onChange,
  label = "思考程度",
}: Props) {
  const catalog = useOfficeStore((s) => s.providerCatalog[provider]);
  const selected = catalog?.models?.find(
    (item) => item.id === (model.trim() || catalog.defaultModel),
  );
  const levels: readonly ReasoningEffort[] =
    selected?.reasoningEfforts ?? CLI_EFFORTS[provider];
  const unavailable = !!value && !levels.includes(value);
  const variant =
    provider === "antigravity" &&
    selected?.reasoningEfforts &&
    model.match(/-(none|low|medium|high|xhigh|max)$/);
  const hint = unavailable
    ? "当前模型不支持已保存的档位，请重新选择。"
    : !levels.length
      ? "当前模型不支持单独调整思考程度。"
      : !selected?.reasoningEfforts
        ? "未检测到该模型的可用档位，实际支持情况由 CLI 决定。"
        : variant
          ? "调整档位会同步切换到对应的模型 ID。"
          : "";
  return (
    <label className="field-label">
      {label}
      <select
        className="field-input"
        aria-label={label}
        disabled={!levels.length && !value}
        value={value}
        onChange={(event) => {
          const reasoningEffort = event.target.value as ReasoningEffort | "";
          const next =
            variant && reasoningEffort
              ? model.slice(0, -variant[0].length) + "-" + reasoningEffort
              : model;
          onChange({ model: next, reasoningEffort });
        }}
      >
        <option value="">
          {variant ? `沿用模型档位（${variant[1]}）` : "跟随 CLI 默认"}
        </option>
        {unavailable && (
          <option value={value} disabled>
            {value}（不可用）
          </option>
        )}
        {levels.map((level) => (
          <option key={level} value={level}>
            {LABELS[level]}（{level}）
          </option>
        ))}
      </select>
      {hint && (
        <small className={unavailable ? "form-error" : "muted"}>{hint}</small>
      )}
    </label>
  );
}
