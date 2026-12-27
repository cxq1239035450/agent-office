import { useMemo } from "react";
import {
  MODE_LABELS,
  planCollaboration,
  type CollaborationMode,
  type CollaborationOptions,
  type RoomConfig,
  type TaskRecord,
} from "@agent-office/shared";
import {
  Boxes,
  ListOrdered,
  MessagesSquare,
  Network,
  Sparkles,
  Trophy,
  UserRound,
  Workflow,
} from "lucide-react";
import "../styles/collaboration.css";

const icons = {
  auto: Sparkles,
  solo: UserRound,
  supervisor: Network,
  hive: Boxes,
  pipeline: ListOrdered,
  roundtable: MessagesSquare,
  arena: Trophy,
  swarm: Workflow,
};

export function ModeIcon({
  mode,
  size = 18,
}: {
  mode: CollaborationMode;
  size?: number;
}) {
  const Icon = icons[mode];
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" />;
}

export function useCollaborationPreview(
  room: RoomConfig | null,
  prompt: string,
  options: CollaborationOptions,
  tasks: TaskRecord[],
) {
  return useMemo(() => {
    if (!room || !prompt.trim()) return null;
    try {
      const plan = planCollaboration(room, prompt.trim(), options, tasks);
      const names = plan.memberIds.map(
        (id) => room.agents.find((agent) => agent.id === id)?.name ?? id,
      );
      const extra =
        plan.mode === "roundtable"
          ? ` · ${plan.rounds ?? 2} 轮`
          : plan.mode === "arena"
            ? options.arenaOutput === "implementation"
              ? " · 隔离实现"
              : " · 只读提案"
            : plan.readOnly
              ? " · 只读"
              : "";
      return {
        plan,
        members: names.join(plan.mode === "pipeline" ? " → " : "、"),
        extra,
      };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "请检查协作设置。" };
    }
  }, [room, prompt, options, tasks]);
}

export function CollaborationHint({
  value,
}: {
  value: ReturnType<typeof useCollaborationPreview>;
}) {
  if (!value) return null;
  if (!value.plan)
    return (
      <div className="collab-hint is-error" role="alert">
        {value.error}
      </div>
    );
  const { plan, members, extra } = value;
  return (
    <div className="collab-hint" title={plan.reason + " · " + members + extra}>
      <ModeIcon mode={plan.mode} size={15} />
      <strong>
        {plan.requestedMode === "auto" ? "预计 · " : ""}
        {MODE_LABELS[plan.mode]}
      </strong>
      <span>{members}</span>
      {extra && <small>{extra}</small>}
    </div>
  );
}
