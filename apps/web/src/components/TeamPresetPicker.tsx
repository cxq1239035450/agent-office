import { useState } from "react";
import type { RoomConfig } from "@agent-office/shared";
import { Sparkles, UserPlus, Users } from "lucide-react";
import { api, type HealthResponse } from "../api/client";
import { ENGINE_LABELS } from "../engines";
import { useOfficeStore } from "../store/officeStore";
import { Character } from "./Character";
import {
  applyTeamPreset,
  planTeamPreset,
  TEAM_PRESETS,
  type TeamPresetTemplate,
} from "./teamPresets";

interface Props {
  room: RoomConfig;
  health?: HealthResponse | null;
  compact?: boolean;
  onRefreshRoom: () => Promise<void>;
  onCustomAdd?: () => void;
  onCompleted?: (presetName: string, addedCount: number) => void;
}

/**
 * 1-click multi-agent team setup cards using existing `api.addAgent`.
 * Auto-assigns distinct worker vs reviewer models from the live CLI health catalog
 * so cross-model independent review works out of the box.
 */
export function TeamPresetPicker({
  room,
  health,
  compact = false,
  onRefreshRoom,
  onCustomAdd,
  onCompleted,
}: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const storeCatalog = useOfficeStore((s) => s.providerCatalog);
  const catalog =
    health ?? (Object.keys(storeCatalog).length > 0 ? storeCatalog : null);

  const plans = TEAM_PRESETS.map((preset) => ({
    preset,
    plan: planTeamPreset(room, preset, catalog),
  }));
  const anyCrossModel = plans.some(({ plan }) => plan.crossModelReady);
  const sharedHint = plans.find(({ plan }) => plan.modelHint)?.plan.modelHint;

  async function handleApply(preset: TeamPresetTemplate) {
    if (busyId) return;
    setBusyId(preset.id);
    setError("");
    setProgress("");
    try {
      const { created, failed } = await applyTeamPreset(
        room,
        preset,
        (roomId, body) => api.addAgent(roomId, body),
        (idx, total, memberName) =>
          setProgress(`正在入座 ${memberName} (${idx}/${total})…`),
        catalog,
      );
      if (created.length > 0) {
        await onRefreshRoom();
      }
      if (failed) {
        setError(
          created.length > 0
            ? `已成功入座 ${created.length} 位成员；${failed}`
            : failed,
        );
      } else if (created.length > 0) {
        onCompleted?.(preset.name, created.length);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
      setProgress("");
    }
  }

  return (
    <section
      className={`team-presets-section${compact ? " is-compact" : ""}`}
      aria-label="快速组建团队"
    >
      <div className="team-presets-head">
        <span className="inline-flex flex-wrap items-center gap-1.5 font-medium text-foreground">
          <Users size={14} aria-hidden="true" />
          快速组建团队
          {anyCrossModel && (
            <span className="team-preset-badge">已自动分配异构复查模型</span>
          )}
        </span>
        {onCustomAdd && (
          <button
            type="button"
            className="dtree-chip-btn"
            disabled={Boolean(busyId)}
            onClick={onCustomAdd}
          >
            <UserPlus size={12} aria-hidden="true" />
            自定义添加专员
          </button>
        )}
      </div>

      {sharedHint && (
        <p className="team-preset-desc" role="note">
          {sharedHint}
        </p>
      )}

      {error && (
        <div className="team-presets-error" role="alert">
          {error}
        </div>
      )}

      <div className="team-presets-grid">
        {plans.map(({ preset, plan }) => {
          const isRunning = busyId === preset.id;
          const disabled = Boolean(busyId) || plan.toAdd.length === 0;
          const ctaLabel = isRunning
            ? progress || "组建中…"
            : plan.toAdd.length === 0
              ? plan.remainingSeats === 0
                ? "工位已满"
                : "已配备齐全"
              : `一键组建 (+${plan.toAdd.length}人)`;

          return (
            <article key={preset.id} className="team-preset-card">
              <div className="team-preset-title">
                <strong>{preset.name}</strong>
                <span className="team-preset-badge">{preset.badge}</span>
              </div>
              <p className="team-preset-desc">{preset.description}</p>
              <div className="team-preset-members" aria-label="包含角色">
                {plan.assignments.map((member) => {
                  const modelTag = member.model
                    ? member.provider !== plan.provider
                      ? `${ENGINE_LABELS[member.provider].replace(/ CLI$/i, "")} · ${member.model}`
                      : member.model
                    : undefined;
                  return (
                    <span
                      key={member.name}
                      className="team-preset-member"
                      title={
                        modelTag
                          ? `${member.name}（${member.title}）· ${modelTag}`
                          : `${member.name}（${member.title}）`
                      }
                    >
                      <Character id={member.sprite} size={20} />
                      <span>{member.title}</span>
                      {modelTag && (
                        <code className="font-mono text-[10.5px] text-muted-foreground">
                          {modelTag}
                        </code>
                      )}
                    </span>
                  );
                })}
              </div>
              <div className="team-preset-foot">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={disabled}
                  onClick={() => void handleApply(preset)}
                >
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{ctaLabel}</span>
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
