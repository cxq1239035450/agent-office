import {
  CHARACTER_PRESETS,
  type AgentProfile,
  type CliProvider,
  type ReasoningEffort,
} from "@agent-office/shared";
import { resolveSpriteKey } from "../../game/pixelSprites";

/** 成员工作台「基础与模型」与「Skills & MCP」两个页签共用的一份未保存草稿。 */
export interface ProfileDraft {
  name: string;
  title: string;
  provider: CliProvider;
  model: string;
  reasoningEffort: ReasoningEffort | "";
  sprite: string;
  instructions: string;
  skills: string[];
  mcpServers: string[];
}

/** 新专员入座表单草稿；姓名与头衔为空时提交会回退到所选角色预设。 */
export interface SpecialistDraft {
  sprite: string;
  name: string;
  title: string;
  provider: CliProvider;
  model: string;
  reasoningEffort: ReasoningEffort | "";
  instructions: string;
}

export function profileDraftFromAgent(agent?: AgentProfile): ProfileDraft {
  return {
    name: agent?.name ?? "",
    title: agent?.title ?? "",
    provider: agent?.provider ?? "codex",
    model: agent?.model ?? "",
    reasoningEffort: agent?.reasoningEffort ?? "",
    sprite: resolveSpriteKey(
      agent?.avatar?.sprite,
      agent?.roleType ?? "worker",
      agent?.provider ?? "codex",
    ),
    instructions: agent?.instructions ?? "",
    skills: agent?.skills ?? [],
    mcpServers: agent?.mcpServers ?? [],
  };
}

/** Skills / MCP 按数组顺序比较：勾选顺序会写入配置，顺序变化也视为需要保存。 */
export function isProfileDraftDirty(
  draft: ProfileDraft,
  agent: AgentProfile,
): boolean {
  return (
    draft.name !== agent.name ||
    draft.title !== agent.title ||
    draft.provider !== agent.provider ||
    draft.model !== (agent.model ?? "") ||
    draft.reasoningEffort !== (agent.reasoningEffort ?? "") ||
    draft.sprite !==
      resolveSpriteKey(agent.avatar?.sprite, agent.roleType, agent.provider) ||
    draft.instructions !== agent.instructions ||
    JSON.stringify(draft.skills) !== JSON.stringify(agent.skills ?? []) ||
    JSON.stringify(draft.mcpServers) !== JSON.stringify(agent.mcpServers ?? [])
  );
}

export function initialSpecialistDraft(): SpecialistDraft {
  const preset = CHARACTER_PRESETS[1] ?? CHARACTER_PRESETS[0];
  return {
    sprite: preset?.id ?? "developer",
    name: preset?.label ?? "新专员",
    title: preset?.defaultTitle ?? "专业专员",
    provider: "codex",
    model: "",
    reasoningEffort: "",
    instructions: "",
  };
}

export function toggleListItem(list: string[], item: string): string[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}
