import type {
  AgentProfile,
  CharacterPresetId,
  CliProvider,
  ProviderAvailability,
  RoomConfig,
} from '@agent-office/shared';
import type { HealthResponse, ProviderHealth } from '../api/client';

export const MAX_ROOM_AGENTS = 9;

export interface TeamPresetMember {
  name: string;
  title: string;
  sprite: CharacterPresetId;
  instructions: string;
  /** Marks independent QA / review roles so preset auto-assignment gives them a distinct model. */
  reviewRole?: boolean;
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
        reviewRole: true,
        instructions:
          '负责自动化测试与独立质量复查：(1) 接到主管派发的测试开发任务时，可在工作区内编写并运行自动化测试（如 tests/**）并输出验证结果；(2) 执行独立复查任务（readOnlyReview）时，严格保持只读核查、不修改任何文件，基于真实命令输出与代码位置给出明确复查结论。',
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
        reviewRole: true,
        instructions:
          '负责独立审查代码质量、安全权限边界、回归风险与验证证据完整性，执行独立复查时严格只读并给出具体文件与行号建议。',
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

export type ProviderCatalogSource =
  | HealthResponse
  | Partial<Record<CliProvider, ProviderHealth | ProviderAvailability>>
  | null
  | undefined;

export interface PlannedTeamMember extends TeamPresetMember {
  provider: CliProvider;
  model?: string;
}

export interface PlannedTeamAddition {
  provider: CliProvider;
  toAdd: PlannedTeamMember[];
  /** Full model/provider plan for every member in the preset (used for UI preview). */
  assignments: PlannedTeamMember[];
  /** True when review/QA roles received a concrete model distinct from coding workers. */
  crossModelReady: boolean;
  /** True when a secondary available CLI provider was paired to guarantee distinct models. */
  crossProviderUsed: boolean;
  /** Gentle guidance when the active CLI only advertises 0–1 concrete models. */
  modelHint?: string;
  skippedExisting: number;
  skippedCapacity: number;
  remainingSeats: number;
}

const norm = (value: string) => value.trim().toLocaleLowerCase();
const STRONG_REVIEW_MODEL_RE =
  /(?:opus|pro|carbon|astra|max|o3|o1|reasoning)/i;
const FAST_CODING_MODEL_RE =
  /(?:sonnet|codex|sol|neon|flash|mini|terra|haiku)/i;
const PROVIDER_FALLBACK_ORDER: readonly CliProvider[] = [
  'codex',
  'factory',
  'antigravity',
];

/**
 * Mirrors server `quality-review.ts` model normalization so preset auto-assignment
 * guarantees two models are recognized as genuinely distinct by independent review.
 */
export function normalizeReviewModelKey(model?: string): string | undefined {
  const id = model
    ?.trim()
    .toLowerCase()
    .replace(/^(openai|anthropic|google)\//, '')
    .replace(/-(none|low|medium|high|xhigh|max)$/, '');
  if (!id || /^(custom:|auto$|default$)|(?:^|-)latest(?:-|$)/i.test(id)) {
    return undefined;
  }
  return id;
}

function extractProviders(
  source: ProviderCatalogSource,
): Partial<Record<CliProvider, ProviderHealth | ProviderAvailability>> | null {
  if (!source) return null;
  if ('providers' in source && source.providers) {
    return source.providers;
  }
  return source as Partial<
    Record<CliProvider, ProviderHealth | ProviderAvailability>
  >;
}

function concreteModelsFor(
  info: ProviderHealth | ProviderAvailability | undefined,
): Array<{ id: string; key: string }> {
  if (!info) return [];
  const rawIds = [
    ...(info.models ?? []).map((opt) => opt.id),
    ...(info.defaultModel ? [info.defaultModel] : []),
  ];
  const seen = new Set<string>();
  const out: Array<{ id: string; key: string }> = [];
  for (const raw of rawIds) {
    const id = raw?.trim();
    const key = normalizeReviewModelKey(id);
    if (!id || !key || seen.has(key)) continue;
    seen.add(key);
    out.push({ id, key });
  }
  return out;
}

interface RoleModelPlan {
  worker: { provider: CliProvider; model?: string };
  reviewer: { provider: CliProvider; model?: string };
  crossModelReady: boolean;
  crossProviderUsed: boolean;
  modelHint?: string;
}

function resolveRoleModels(
  leadProvider: CliProvider,
  leadModel: string | undefined,
  catalogSource: ProviderCatalogSource,
): RoleModelPlan {
  const providers = extractProviders(catalogSource);
  if (!providers) {
    return {
      worker: { provider: leadProvider },
      reviewer: { provider: leadProvider },
      crossModelReady: false,
      crossProviderUsed: false,
    };
  }

  const primaryInfo = providers[leadProvider];
  const primaryModels = concreteModelsFor(primaryInfo);
  const leadKey = normalizeReviewModelKey(leadModel);

  if (primaryModels.length >= 2) {
    const leadCandidate = leadKey
      ? primaryModels.find((m) => m.key === leadKey)
      : undefined;
    const strongCandidate = primaryModels.find((m) =>
      STRONG_REVIEW_MODEL_RE.test(m.id),
    );
    // Keep Lead/Reviewer on a strong reasoning model and assign workers a distinct coding model.
    const reviewerChoice =
      (leadCandidate && STRONG_REVIEW_MODEL_RE.test(leadCandidate.id)
        ? leadCandidate
        : undefined) ??
      strongCandidate ??
      leadCandidate ??
      primaryModels[0];

    const remaining = primaryModels.filter(
      (m) => m.key !== reviewerChoice.key,
    );
    const workerChoice =
      remaining.find((m) => FAST_CODING_MODEL_RE.test(m.id)) ?? remaining[0];

    return {
      worker: { provider: leadProvider, model: workerChoice.id },
      reviewer: { provider: leadProvider, model: reviewerChoice.id },
      crossModelReady: true,
      crossProviderUsed: false,
    };
  }

  // Primary CLI exposes <= 1 concrete model: check if another available CLI can provide a distinct reviewer model.
  const singlePrimary = primaryModels[0];
  const workerKey = singlePrimary?.key ?? leadKey;
  for (const altProvider of PROVIDER_FALLBACK_ORDER) {
    if (altProvider === leadProvider) continue;
    const altInfo = providers[altProvider];
    if (!altInfo?.available) continue;
    const altModels = concreteModelsFor(altInfo);
    const altCandidate =
      altModels.find(
        (m) => m.key !== workerKey && STRONG_REVIEW_MODEL_RE.test(m.id),
      ) ?? altModels.find((m) => m.key !== workerKey);
    if (altCandidate) {
      return {
        worker: { provider: leadProvider, model: singlePrimary?.id },
        reviewer: { provider: altProvider, model: altCandidate.id },
        crossModelReady: true,
        crossProviderUsed: true,
      };
    }
  }

  return {
    worker: { provider: leadProvider, model: singlePrimary?.id },
    reviewer: { provider: leadProvider, model: singlePrimary?.id },
    crossModelReady: false,
    crossProviderUsed: false,
    modelHint:
      primaryModels.length === 1
        ? `当前引擎仅检测到 1 个可用模型（${primaryModels[0].id}），组建后如需开启跨模型独立复查，请在成员设置中为复查员指定不同模型。`
        : '当前未检测到可用模型列表，将跟随 CLI 默认模型；如需开启跨模型独立复查，可在成员设置中为复查员指定不同模型。',
  };
}

/**
 * Computes which preset members can be added without exceeding MAX_ROOM_AGENTS
 * or duplicating an existing specialist's name or title, and auto-assigns
 * distinct worker vs reviewer models from the live CLI health catalog.
 */
export function planTeamPreset(
  room: Pick<RoomConfig, 'agents' | 'leadAgentId'>,
  preset: TeamPresetTemplate,
  catalogSource?: ProviderCatalogSource,
): PlannedTeamAddition {
  const lead =
    room.agents.find((a) => a.id === room.leadAgentId) ?? room.agents[0];
  const provider: CliProvider = lead?.provider ?? 'codex';
  const rolePlan = resolveRoleModels(provider, lead?.model, catalogSource);

  const hasExplicitReviewer = preset.members.some((m) => m.reviewRole);
  const assignments: PlannedTeamMember[] = preset.members.map(
    (member, index) => {
      const useReviewer = hasExplicitReviewer
        ? Boolean(member.reviewRole)
        : rolePlan.crossModelReady && index === preset.members.length - 1;
      const target = useReviewer ? rolePlan.reviewer : rolePlan.worker;
      return {
        ...member,
        provider: target.provider,
        model: target.model,
      };
    },
  );

  const existingNames = new Set(room.agents.map((a) => norm(a.name)));
  const existingTitles = new Set(room.agents.map((a) => norm(a.title)));
  const remainingSeats = Math.max(0, MAX_ROOM_AGENTS - room.agents.length);

  const uniqueCandidates: PlannedTeamMember[] = [];
  let skippedExisting = 0;
  for (const member of assignments) {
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
    assignments,
    crossModelReady: rolePlan.crossModelReady,
    crossProviderUsed: rolePlan.crossProviderUsed,
    modelHint: rolePlan.modelHint,
    skippedExisting,
    skippedCapacity,
    remainingSeats,
  };
}

export interface AddAgentInput {
  name: string;
  title: string;
  provider: CliProvider;
  model?: string;
  sprite: string;
  instructions: string;
}

export async function applyTeamPreset(
  room: Pick<RoomConfig, 'id' | 'agents' | 'leadAgentId'>,
  preset: TeamPresetTemplate,
  addAgent: (roomId: string, body: AddAgentInput) => Promise<AgentProfile>,
  onProgress?: (current: number, total: number, memberName: string) => void,
  catalogSource?: ProviderCatalogSource,
): Promise<{ created: AgentProfile[]; failed?: string }> {
  const plan = planTeamPreset(room, preset, catalogSource);
  const created: AgentProfile[] = [];
  for (let i = 0; i < plan.toAdd.length; i += 1) {
    const member = plan.toAdd[i];
    onProgress?.(i + 1, plan.toAdd.length, member.name);
    try {
      const profile = await addAgent(room.id, {
        name: member.name,
        title: member.title,
        provider: member.provider,
        model: member.model,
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
