import { useState } from "react";
import type { RoomConfig } from "@agent-office/shared";
import { Sparkles, UserPlus, Users } from "lucide-react";
import { api } from "../api/client";
import { Character } from "./Character";
import {
  applyTeamPreset,
  planTeamPreset,
  TEAM_PRESETS,
  type TeamPresetTemplate,
} from "./teamPresets";

interface Props {
  room: RoomConfig;
  compact?: boolean;
  onRefreshRoom: () => Promise<void>;
  onCustomAdd?: () => void;
  onCompleted?: (presetName: string, addedCount: number) => void;
}

/**
 * 1-click multi-agent team setup cards using existing `api.addAgent`.
 * Rendered in the Lead empty-state and inside AgentConfigModal's Create Mode.
 */
export function TeamPresetPicker({
  room,
  compact = false,
  onRefreshRoom,
  onCustomAdd,
  onCompleted,
}: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");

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
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Users size={14} aria-hidden="true" />
          快速组建团队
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

      {error && (
        <div className="team-presets-error" role="alert">
          {error}
        </div>
      )}

      <div className="team-presets-grid">
        {TEAM_PRESETS.map((preset) => {
          const plan = planTeamPreset(room, preset);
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
                {preset.members.map((member) => (
                  <span key={member.name} className="team-preset-member">
                    <Character id={member.sprite} size={20} />
                    <span>{member.title}</span>
                  </span>
                ))}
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
