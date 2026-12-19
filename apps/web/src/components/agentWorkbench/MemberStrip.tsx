import type { AgentProfile } from "@agent-office/shared";
import { Character } from "../Character";
import { Icon } from "../Icon";
import { resolveSpriteKey } from "../../game/pixelSprites";

interface Props {
  agents: AgentProfile[];
  /** 新专员模式下为 undefined，此时没有成员处于选中态。 */
  activeAgentId: string | undefined;
  isCreateMode: boolean;
  /** 工作区最多 9 个工位，坐满后隐藏「新增专员」。 */
  canAddMore: boolean;
  onSelect: (agentId: string) => void;
  onCreate: () => void;
}

export function MemberStrip({
  agents,
  activeAgentId,
  isCreateMode,
  canAddMore,
  onSelect,
  onCreate,
}: Props) {
  return (
    <div
      className="memory-agent-strip"
      role="tablist"
      aria-label="切换工作区成员"
    >
      {agents.map((ag) => {
        const active = ag.id === activeAgentId;
        const agSprite = resolveSpriteKey(
          ag.avatar?.sprite,
          ag.roleType,
          ag.provider,
        );
        return (
          <button
            key={ag.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={`memory-agent-pill ${active ? "is-active" : ""}`}
            onClick={() => onSelect(ag.id)}
          >
            <Character id={agSprite} label={ag.name} size={24} />
            <span>{ag.name}</span>
            {ag.roleType === "lead" && <em>主管</em>}
          </button>
        );
      })}
      {canAddMore && (
        <button
          type="button"
          role="tab"
          aria-selected={isCreateMode}
          className={`memory-agent-pill is-add-pill ${isCreateMode ? "is-active" : ""}`}
          onClick={onCreate}
        >
          <Icon name="plus" size={13} />
          <span>新增专员</span>
        </button>
      )}
    </div>
  );
}
