import type {
  AgentProfile,
  CharacterPresetId,
  CliProvider,
  RoomConfig,
} from '@agent-office/shared';

export const MAX_ROOM_AGENTS = 9;

export interface TeamPresetMember {
  name: string;
  title: string;
  sprite: CharacterPresetId;
  instructions: string;
}

export interface TeamPresetTemplate {
  id: string;
  name: string;
  badge: string;
  description: string;
  members: readonly TeamPresetMember[];
}

export const TEAM_PRESETS: readonly TeamPresetTemplate[] = [
  {
    id: 'fullstack-squad',
    name: '全栈研发小队',
    badge: '前端 + 后端 + 测试',
    description: '适合功能开发、联调与回归验证，支持主管并行拆单与独立质量复查。',
    members: [
      {
        name: '林前端',
        title: '前端工程师',
        sprite: 'developer',
        instructions:
          '负责前端组件实现、交互状态管理、深浅主题样式适配与前端单元测试，交付前执行类型检查与前端测试。',
      },
      {
        name: '周后端',
        title: '后端工程师',
        sprite: 'researcher',
        instructions:
          '负责服务端接口、数据模型、并发调度与安全边界健壮性，保持接口契约清晰且向后兼容。',
      },
      {
        name: '陈质检',
        title: '测试与复查员',
        sprite: 'reviewer',
        instructions:
          '负责独立代码审查、回归测试、边界漏洞排查与交付证据核验，严格遵守只读核查规范并明确给出复现依据。',
      },
    ],
  },
  {
    id: 'arch-review-group',
    name: '代码审查与架构组',
    badge: '架构 + 审查 + 文档',
    description: '适合深度重构、方案评审、安全审计与技术文档沉淀。',
    members: [
      {
        name: '顾架构',
        title: '系统架构师',
        sprite: 'pm',
        instructions:
          '负责系统架构拆解、模块边界划分、接口契约审视与性能风险评估，给出清晰可落地的实施方案。',
      },
      {
        name: '苏审校',
        title: '安全与质量审查员',
        sprite: 'reviewer',
        instructions:
          '负责独立审查代码质量、安全权限边界、回归风险与验证证据完整性，发现问题时给出具体文件与行号建议。',
      },
      {
        name: '沈文档',
        title: '技术文档专员',
        sprite: 'docs',
        instructions:
          '负责编写与更新架构文档、变更说明、使用指南与团队知识库，保证说明准确并与代码实现同步。',
      },
    ],
  },
  {
    id: 'research-content-team',
    name: '调研与内容增长组',
    badge: '调研 + 分析 + 文案',
    description: '适合竞品调研、数据分析、产品方案与多渠道内容输出。',
    members: [
      {
        name: '许调研',
        title: '研究员',
        sprite: 'researcher',
        instructions:
          '负责资料检索、竞品对比、技术与行业调研，输出有明确来源与关键结论的结构化报告。',
      },
      {
        name: '叶分析',
        title: '数据分析师',
        sprite: 'analyst',
        instructions:
          '负责指标拆解、数据清洗核对与趋势总结，提炼可直接支撑决策的量化洞察与风险提示。',
      },
      {
        name: '唐文案',
        title: '内容与方案撰写',
        sprite: 'writer',
        instructions:
          '负责将调研与分析成果转化为清晰易读的产品方案、发布文案与结构化汇报材料。',
      },
    ],
  },
] as const;

export interface PlannedTeamAddition {
  provider: CliProvider;
  toAdd: TeamPresetMember[];
  skippedExisting: number;
  skippedCapacity: number;
  remainingSeats: number;
}

const norm = (value: string) => value.trim().toLocaleLowerCase();

/**
 * Computes which preset members can be added without exceeding MAX_ROOM_AGENTS
 * or duplicating an existing specialist's name or title.
 */
export function planTeamPreset(
  room: Pick<RoomConfig, 'agents' | 'leadAgentId'>,
  preset: TeamPresetTemplate,
): PlannedTeamAddition {
  const lead =
    room.agents.find((a) => a.id === room.leadAgentId) ?? room.agents[0];
  const provider: CliProvider = lead?.provider ?? 'codex';
  const existingNames = new Set(room.agents.map((a) => norm(a.name)));
  const existingTitles = new Set(room.agents.map((a) => norm(a.title)));
  const remainingSeats = Math.max(0, MAX_ROOM_AGENTS - room.agents.length);

  const uniqueCandidates: TeamPresetMember[] = [];
  let skippedExisting = 0;
  for (const member of preset.members) {
    if (
      existingNames.has(norm(member.name)) ||
      existingTitles.has(norm(member.title))
    ) {
      skippedExisting += 1;
      continue;
    }
    uniqueCandidates.push(member);
  }

  const toAdd = uniqueCandidates.slice(0, remainingSeats);
  const skippedCapacity = Math.max(0, uniqueCandidates.length - toAdd.length);
  return {
    provider,
    toAdd,
    skippedExisting,
    skippedCapacity,
    remainingSeats,
  };
}

export interface AddAgentInput {
  name: string;
  title: string;
  provider: CliProvider;
  sprite: string;
  instructions: string;
}

export async function applyTeamPreset(
  room: Pick<RoomConfig, 'id' | 'agents' | 'leadAgentId'>,
  preset: TeamPresetTemplate,
  addAgent: (roomId: string, body: AddAgentInput) => Promise<AgentProfile>,
  onProgress?: (current: number, total: number, memberName: string) => void,
): Promise<{ created: AgentProfile[]; failed?: string }> {
  const plan = planTeamPreset(room, preset);
  const created: AgentProfile[] = [];
  for (let i = 0; i < plan.toAdd.length; i += 1) {
    const member = plan.toAdd[i];
    onProgress?.(i + 1, plan.toAdd.length, member.name);
    try {
      const profile = await addAgent(room.id, {
        name: member.name,
        title: member.title,
        provider: plan.provider,
        sprite: member.sprite,
        instructions: member.instructions,
      });
      created.push(profile);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        created,
        failed: `添加「${member.name}」失败：${msg}`,
      };
    }
  }
  return { created };
}
