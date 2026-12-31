import {
  collaborationWorkers,
  engineBlock,
  engineName,
  teamEngineAdvice,
  type AgentProfile,
  type EngineStates,
  type RoomConfig,
} from "@agent-office/shared";
import { Check, ChevronDown, Settings2, UsersRound } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { resolveSpriteKey } from "../game/pixelSprites";
import { EVERYONE } from "../hooks/useDispatchRuns";
import { Character } from "./Character";

const sprite = (agent: AgentProfile) =>
  resolveSpriteKey(agent.avatar?.sprite, agent.roleType, agent.provider);

/**
 * Chooses who the next message goes to without leaving the open thread: the lead, who splits
 * and assigns the work, one specialist directly, or every specialist at once.
 */
export function RecipientMenu({
  room,
  value,
  engines,
  preview,
  onChange,
  onConfigure,
}: {
  room: RoomConfig;
  /** A member id, or `all`. */
  value: string;
  engines?: EngineStates;
  preview: boolean;
  onChange?: (to: string) => void;
  onConfigure: (agentId: string) => void;
}) {
  const lead = room.agents.find((a) => a.id === room.leadAgentId);
  const workers = collaborationWorkers(room);
  const everyone = value === EVERYONE;
  const current = everyone ? lead : room.agents.find((a) => a.id === value);
  const label = everyone
    ? `全员（${workers.length}）`
    : (current?.name ?? "未选择成员");
  const advice = teamEngineAdvice(workers);
  if (!onChange) {
    return (
      <span className="dock-target" title={label}>
        {current && <Character id={sprite(current)} size={24} />}
        <strong>{label}</strong>
      </span>
    );
  }
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          className="dock-target"
          type="button"
          aria-label={`发给：${label}`}
          title="选择这条消息发给谁"
        >
          {everyone ? (
            <UsersRound size={18} aria-hidden="true" />
          ) : (
            current && <Character id={sprite(current)} size={24} />
          )}
          <strong>{label}</strong>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="collab-menu recipient-menu"
          aria-label="发给"
          side="top"
          align="start"
          sideOffset={9}
          collisionPadding={10}
          loop
        >
          <DropdownMenu.Label className="collab-menu-heading">
            发给{preview && " · 只读预览"}
          </DropdownMenu.Label>
          {lead && (
            <DropdownMenu.Item
              className="collab-option"
              aria-current={value === lead.id || undefined}
              disabled={preview}
              onSelect={() => onChange(lead.id)}
            >
              <Character id={sprite(lead)} size={28} />
              <span>
                <strong>{lead.name} · 主管</strong>
                <small>由主管拆分任务、派给专员并汇总结果</small>
              </span>
              {value === lead.id && (
                <Check size={19} strokeWidth={2.25} aria-hidden="true" />
              )}
            </DropdownMenu.Item>
          )}
          {workers.map((agent) => {
            const blocked = engineBlock(engines?.[agent.provider]);
            return (
              <DropdownMenu.Item
                key={agent.id}
                className="collab-option"
                aria-current={value === agent.id || undefined}
                disabled={preview}
                onSelect={() => onChange(agent.id)}
              >
                <Character id={sprite(agent)} size={28} />
                <span>
                  <strong>{agent.name}</strong>
                  <small>
                    {[
                      agent.title,
                      engineName(agent.provider),
                      blocked ?? "直接发给这位专员",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                </span>
                {value === agent.id && (
                  <Check size={19} strokeWidth={2.25} aria-hidden="true" />
                )}
              </DropdownMenu.Item>
            );
          })}
          <DropdownMenu.Item
            className="collab-option"
            aria-current={everyone || undefined}
            disabled={preview || workers.length < 2}
            onSelect={() => onChange(EVERYONE)}
          >
            <UsersRound size={21} strokeWidth={1.75} aria-hidden="true" />
            <span>
              <strong>全员</strong>
              <small>
                {workers.length < 2
                  ? "需要至少两位专员"
                  : `${workers.length} 位专员并行分工，主管汇总结果`}
              </small>
            </span>
            {everyone && (
              <Check size={19} strokeWidth={2.25} aria-hidden="true" />
            )}
          </DropdownMenu.Item>
          {advice && (
            <p className={`recipient-advice is-${advice.level}`} role="note">
              {advice.message}
            </p>
          )}
          {!preview && current && (
            <>
              <DropdownMenu.Separator className="collab-rule" />
              <DropdownMenu.Item
                className="collab-preferences"
                onSelect={() => onConfigure(current.id)}
              >
                <Settings2 size={19} aria-hidden="true" />
                {current.name} 的配置与记忆
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
