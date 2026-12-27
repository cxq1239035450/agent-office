import { useState } from "react";
import type { CliProvider, ProviderModelOption } from "@agent-office/shared";
import { useOfficeStore } from "../store/officeStore";
import { engineTargetLabel } from "../engines";

const BUILTIN_MODEL_PRESETS: Record<CliProvider, ProviderModelOption[]> = {
  factory: [],
  claude: [
    { id: "sonnet", label: "Claude Sonnet" },
    { id: "opus", label: "Claude Opus" },
    { id: "haiku", label: "Claude Haiku" },
  ],
  codex: [
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
    { id: "gpt-6.1", label: "GPT-6.1" },
    { id: "gpt-6-astra", label: "GPT-6 Astra" },
    { id: "gpt-6-sol", label: "GPT-6 Sol" },
    { id: "gpt-6", label: "GPT-6" },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
  ],
  antigravity: [
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
    { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  ],
};

const CUSTOM_SENTINEL = "__custom__";

interface ModelSelectorProps {
  provider: CliProvider;
  value: string;
  onChange: (nextModel: string) => void;
  /** When true, typing a custom model only calls onChange on blur / Enter / Apply button (ideal for immediate API save) */
  commitCustomOnBlur?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}

export function ModelSelector({
  provider,
  value,
  onChange,
  commitCustomOnBlur = false,
  disabled = false,
  ariaLabel,
}: ModelSelectorProps) {
  const catalog = useOfficeStore((s) => s.providerCatalog[provider]);
  const options =
    catalog?.models && catalog.models.length > 0
      ? catalog.models
      : BUILTIN_MODEL_PRESETS[provider];
  const defaultModel = catalog?.defaultModel;
  const label = engineTargetLabel(provider);

  const trimmed = value.trim();
  const isKnownPreset =
    trimmed === "" || options.some((opt) => opt.id === trimmed);

  const [customMode, setCustomMode] = useState(!isKnownPreset);
  const [customDraft, setCustomDraft] = useState(trimmed);

  // Sync the draft during render when the value, options, provider or mode change.
  const [synced, setSynced] = useState({
    trimmed,
    options,
    provider,
    customMode,
  });
  if (
    synced.trimmed !== trimmed ||
    synced.options !== options ||
    synced.provider !== provider ||
    synced.customMode !== customMode
  ) {
    setSynced({ trimmed, options, provider, customMode });
    const valueOrProviderChanged =
      synced.trimmed !== trimmed || synced.provider !== provider;
    if (trimmed === "" && valueOrProviderChanged) {
      // A value cleared back to the CLI default leaves custom mode.
      setCustomMode(false);
      setCustomDraft("");
    } else if (!isKnownPreset) {
      setCustomMode(true);
      setCustomDraft(trimmed);
    } else if (!customMode) {
      setCustomDraft(trimmed);
    }
  }

  const selectValue = customMode ? CUSTOM_SENTINEL : trimmed;

  const commitCustom = (raw: string) => {
    const cleaned = raw.trim();
    onChange(cleaned);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <select
        className="field-input"
        aria-label={ariaLabel ?? label}
        disabled={disabled}
        value={selectValue}
        onChange={(e) => {
          const next = e.target.value;
          if (next === CUSTOM_SENTINEL) {
            setCustomMode(true);
            setCustomDraft(trimmed);
          } else {
            setCustomMode(false);
            setCustomDraft(next);
            onChange(next);
          }
        }}
      >
        <option value="">
          跟随 CLI 默认
          {defaultModel ? `（${defaultModel}）` : ""}
        </option>
        {options.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {opt.label === opt.id ? opt.id : `${opt.label} (${opt.id})`}
          </option>
        ))}
        <option value={CUSTOM_SENTINEL}>输入模型 ID…</option>
      </select>
      {(provider === "factory" || provider === "claude") && catalog?.reason && (
        <small className="muted">{catalog.reason}</small>
      )}

      {customMode && (
        <div style={{ display: "flex", gap: 6 }}>
          <input
            className="field-input"
            placeholder={
              provider === "factory"
                ? "输入 Factory 模型 ID，可使用已配置的 custom: 模型"
                : provider === "claude"
                  ? "输入 Claude 模型 ID 或别名，如 sonnet"
                  : provider === "codex"
                    ? "输入模型 ID，如 gpt-6.1 / gpt-6"
                    : "输入模型 ID，如 gemini-4-carbon-high"
            }
            aria-label="自定义模型 ID"
            disabled={disabled}
            value={customDraft}
            onChange={(e) => {
              setCustomDraft(e.target.value);
              if (!commitCustomOnBlur) {
                onChange(e.target.value.trim());
              }
            }}
            onBlur={() => {
              if (commitCustomOnBlur && customDraft.trim() !== trimmed) {
                commitCustom(customDraft);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && commitCustomOnBlur) {
                e.preventDefault();
                commitCustom(customDraft);
              }
            }}
          />
          {commitCustomOnBlur && customDraft.trim() !== trimmed && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={disabled}
              onClick={() => commitCustom(customDraft)}
            >
              应用
            </button>
          )}
        </div>
      )}
    </div>
  );
}
