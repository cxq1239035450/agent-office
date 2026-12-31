import { useMemo } from "react";
import {
  MODE_LABELS,
  engineName,
  planCollaboration,
  type CollaborationMode,
  type CollaborationOptions,
  type EngineStates,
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

/** "Codex CLI 2 位、Claude Code 1 位" for the members a plan would use. */
function engineUse(room: RoomConfig, memberIds: readonly string[]) {
  const counts = new Map<string, number>();
  for (const id of memberIds) {
    const agent = room.agents.find((a) => a.id === id);
    if (!agent || agent.id === room.leadAgentId) continue;
    const name = engineName(agent.provider);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => `${name} ${count} 位`).join("、");
}

export function useCollaborationPreview(
  room: RoomConfig | null,
  prompt: string,
  options: CollaborationOptions,
  tasks: TaskRecord[],
  engines?: EngineStates,
) {
  return useMemo(() => {
    if (!room || !prompt.trim()) return null;
    try {
      const plan = planCollaboration(
        room,
        prompt.trim(),
        options,
        tasks,
        engines,
      );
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
        engines: engineUse(room, plan.memberIds),
        skipped: plan.skipped?.map((entry) => entry.reason).join("、"),
      };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "请检查协作设置。" };
    }
  }, [room, prompt, options, tasks, engines]);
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
  const { plan, members, extra, engines, skipped } = value;
  return (
    <div className="collab-hint" title={plan.reason + " · " + members + extra}>
      <ModeIcon mode={plan.mode} size={15} />
      <strong>
        {plan.requestedMode === "auto" ? "预计 · " : ""}
        {MODE_LABELS[plan.mode]}
      </strong>
      <span>{members}</span>
      {extra && <small>{extra}</small>}
      {engines && <small className="collab-hint-engines">{engines}</small>}
      {skipped && (
        <span className="collab-hint-skipped" role="status">
          已跳过 {skipped}
        </span>
      )}
    </div>
  );
}
