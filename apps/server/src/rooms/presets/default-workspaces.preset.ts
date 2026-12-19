import type { CliProvider, RoomConfig } from '@agent-office/shared';
import { LEAD_REVIEW_PROTOCOL } from '../../common/orchestrator-tools';

/** Starter workspace definition seeded under `<dataDir>/workspaces/<slug>` on first launch or reset. */
export interface WorkspaceBlueprint {
  slug: string;
  name: string;
  description: string;
  theme: RoomConfig['theme'];
  leadName: string;
  leadTitle: string;
  leadProvider: CliProvider;
  /** Fixed ISO timestamp so reseeding keeps a stable building order. */
  createdAt: string;
  workers: Array<{
    id: string;
    name: string;
    title: string;
    provider: CliProvider;
    sprite: string;
    instructions: string;
  }>;
}

export const DEFAULT_WORKSPACE_LEAD_INSTRUCTIONS =
  '你是当前工作区的常驻轻量主管（Thin Router）。负责理解用户目标、拆解并行子任务并汇总交付结果。' +
  LEAD_REVIEW_PROTOCOL;

export const DEFAULT_WORKSPACE_BLUEPRINTS: readonly WorkspaceBlueprint[] = [
  {
    slug: 'core-hub',
    name: '核心中枢',
    description: '跨项目架构规划、工程规范沉淀与技术文档协同中心',
    theme: 'modern',
    leadName: '陈主管',
    leadTitle: '架构主管',
    leadProvider: 'codex',
    createdAt: '2026-11-26T08:00:00.000Z',
    workers: [
      {
        id: 'pm-1',
        name: '产品统筹',
        title: '项目经理',
        provider: 'codex',
        sprite: 'pm',
        instructions: '负责需求梳理、里程碑拆解与跨团队交付节奏跟进。',
      },
      {
        id: 'docs-1',
        name: '文档专员',
        title: '技术文档',
        provider: 'antigravity',
        sprite: 'docs',
        instructions: '负责编写与维护架构说明、接口文档及变更日志。',
      },
    ],
  },
  {
    slug: 'content-research',
    name: '调研与创意室',
    description: '竞品调研、数据分析、视觉设计与产品文案策划工作区',
    theme: 'studio',
    leadName: '苏主管',
    leadTitle: '内容主管',
    leadProvider: 'antigravity',
    createdAt: '2026-11-26T08:01:00.000Z',
    workers: [
      {
        id: 'res-1',
        name: '研究员',
        title: '行业调研',
        provider: 'antigravity',
        sprite: 'researcher',
        instructions: '负责技术趋势检索、竞品对比分析与资料汇总。',
      },
      {
        id: 'ana-1',
        name: '数据分析师',
        title: '数据洞察',
        provider: 'codex',
        sprite: 'analyst',
        instructions: '负责指标拆解、样本统计与结构化分析报告输出。',
      },
      {
        id: 'des-1',
        name: '视觉设计师',
        title: '体验设计',
        provider: 'antigravity',
        sprite: 'designer',
        instructions: '负责界面视觉规范、交互走查与演示素材设计。',
      },
      {
        id: 'wri-1',
        name: '文案策划',
        title: '内容主笔',
        provider: 'antigravity',
        sprite: 'writer',
        instructions: '负责产品发布文案、演示脚本与用户指南撰写。',
      },
    ],
  },
  {
    slug: 'fullstack-platform',
    name: '全栈研发部',
    description: '核心前后端研发、自动化测试与构建发布主力工程区',
    theme: 'modern',
    leadName: '周主管',
    leadTitle: '研发主管',
    leadProvider: 'codex',
    createdAt: '2026-11-26T08:02:00.000Z',
    workers: [
      {
        id: 'dev-fe',
        name: '前端工程师',
        title: '前端开发',
        provider: 'antigravity',
        sprite: 'developer',
        instructions: '负责前端组件实现、交互状态管理与样式还原。',
      },
      {
        id: 'dev-be',
        name: '后端工程师',
        title: '服务端研发',
        provider: 'codex',
        sprite: 'ops',
        instructions: '负责服务端接口设计、数据库存储与性能优化。',
      },
      {
        id: 'qa-rev',
        name: '测试审查员',
        title: '质量保障',
        provider: 'codex',
        sprite: 'reviewer',
        instructions: '负责代码审查、单测编写与构建回归验证。',
      },
    ],
  },
];

/** Materialises a blueprint into a room config rooted at `folderPath`. */
export function buildBlueprintRoom(
  bp: WorkspaceBlueprint,
  folderPath: string,
): RoomConfig {
  return {
    id: `room-${bp.slug}`,
    name: bp.name,
    folderPath,
    description: bp.description,
    theme: bp.theme,
    leadAgentId: 'lead',
    agents: [
      {
        id: 'lead',
        name: bp.leadName,
        title: bp.leadTitle,
        roleType: 'lead',
        provider: bp.leadProvider,
        instructions: DEFAULT_WORKSPACE_LEAD_INSTRUCTIONS,
        skills: [],
        mcpServers: [],
        avatar: { sprite: 'lead', deskIndex: 0, accentColor: '#4644ce' },
      },
      ...bp.workers.map((w, idx) => ({
        id: w.id,
        name: w.name,
        title: w.title,
        roleType: 'worker' as const,
        provider: w.provider,
        instructions: w.instructions,
        skills: [],
        mcpServers: [],
        avatar: {
          sprite: w.sprite,
          deskIndex: idx + 1,
          accentColor: w.provider === 'codex' ? '#10b981' : '#6366f1',
        },
      })),
    ],
    mcpServers: [],
    skills: [],
    createdAt: bp.createdAt,
    updatedAt: bp.createdAt,
  };
}
