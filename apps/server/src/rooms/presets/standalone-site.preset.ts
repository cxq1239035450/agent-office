import type {
  AgentProfile,
  QuickPromptPreset,
  SkillAssignment,
} from '@agent-office/shared';
import { LEAD_REVIEW_PROTOCOL } from '../../common/orchestrator-tools';

/**
 * Built-in "Standalone Website Growth & Optimization Studio" preset: six specialised roles, quick
 * actions, and seeded shared memory for a Next.js + Payload CMS multilingual site. Kept as a TS module
 * (not JSON) so the desktop esbuild bundle includes it without copying extra assets.
 */
export const STANDALONE_SITE_ROOM_ID = 'room-standalone-growth';
export const STANDALONE_SITE_DEFAULT_NAME = '独立站增长与优化室';
export const STANDALONE_SITE_DEFAULT_PREVIEW_URL = 'http://127.0.0.1:3002/zh';
export const STANDALONE_SITE_DESCRIPTION =
  '专注 Next.js 16 + Payload CMS 多语言(/zh)独立站的 SEO/GEO 收录、B2B 询盘转化、LCP 性能与持续自进化优化';

/** Skill folders looked up in `<folder>/.agents/skills` and `<folder>/../.agents/skills`. */
export const STANDALONE_SITE_SKILL_IDS = [
  'google-search-ai-inclusion',
  'web-design-guidelines',
] as const;

export function buildStandaloneSiteQuickPrompts(
  previewUrl: string,
): QuickPromptPreset[] {
  return [
    {
      id: 'audit-all-zh',
      label: '🚀 /zh 全站体验与SEO体检',
      target: 'lead',
      prompt: `请针对当前独立站（预览地址 ${previewUrl}）组织一次并行联合诊断：安排 SEO 专员排查 /zh 多语言 hreflang、canonical、结构化数据与 AI 收录就绪度；视觉转化专员审查首屏价值主张与询盘漏斗；巡检专员核查核心页面可用性。汇总高优修复清单并将探明的关键路径写入公共记忆 shared.md。`,
    },
    {
      id: 'cro-inquiry-funnel',
      label: '📋 询盘转化漏斗优化',
      target: 'lead',
      prompt: `请拆解审查 ${previewUrl} 从首屏 Hero、产品目录/详情页到询盘表单提交的完整 B2B 转化链路，定位信任感不足或交互繁琐的环节，并安排对应专员输出可落地的改进方案。`,
    },
    {
      id: 'seo-geo-check',
      label: '🔍 审计 Hreflang 与 AI 收录',
      target: 'seo-geo',
      prompt: `请遵循 google-search-ai-inclusion 规范，全面检查本项目的 /zh 与多语种 metadata、canonical、hreflang、sitemap、robots.txt、llms.txt 与 Product/FAQ JSON-LD 结构化数据，输出精确到文件的优化报告并沉淀基线到你的长期记忆。`,
    },
    {
      id: 'ui-cro-review',
      label: '🎨 首屏视觉与响应式走查',
      target: 'cro-ui',
      prompt: `请依据 web-design-guidelines 走查 ${previewUrl} 首屏视觉层级、B2B 参数表格可读性、悬浮联系窗与移动端断点表现，列出具体样式与组件改进点。`,
    },
    {
      id: 'perf-lcp-check',
      label: '⚡ Next.js 首屏 LCP 性能优化',
      target: 'perf-eng',
      prompt: `请排查本项目 Next.js 首屏 Server/Client 组件边界、大图 WebP/尺寸加载策略与潜在 CLS 抖动源，给出最小化高性能改造补丁并通过类型检查验证。`,
    },
    {
      id: 'distill-memory',
      label: '🧠 复盘并进化团队记忆',
      target: 'lead',
      prompt: `请回顾近期团队任务成果与踩坑记录，将最新确认的路由/集合架构整理进 shared.md，并补充一条能提升后续团队协作效率的规则到你的 playbook.md。`,
    },
  ];
}

/** Agent roster; each worker only receives the discovered skills relevant to its role. */
export function buildStandaloneSiteAgents(
  previewUrl: string,
  discoveredSkills: SkillAssignment[],
): AgentProfile[] {
  return [
    {
      id: 'lead',
      name: '林主管',
      title: '独立站增长统筹主管',
      roleType: 'lead',
      provider: 'codex',
      model: 'gpt-6.2-astra',
      instructions:
        `你是独立站增长与优化室的常驻轻量主管（Thin Router），管理本地工程与在线预览 ${previewUrl}。` +
        '先结合公共记忆 shared.md 拆解任务，为 SEO、视觉转化、全栈性能、多语文案或线上巡检专员明确 mandate。' +
        LEAD_REVIEW_PROTOCOL +
        '翻译任务需核查语义、术语、链接和占位符。验收后通过 record_memory / evolve_playbook 将结论存入长期记忆。',
      skills: discoveredSkills.map((s) => s.id),
      mcpServers: [],
      avatar: { sprite: 'lead', deskIndex: 0, accentColor: '#4644ce' },
    },
    {
      id: 'seo-geo',
      name: '沈专员',
      title: 'SEO 与 AI 收录专员',
      roleType: 'worker',
      provider: 'antigravity',
      instructions:
        '专注 Google Search 收录、多语言(/zh, /en) hreflang 与 canonical 互指、sitemap.xml、robots.txt、llms.txt、Schema.org JSON-LD（Organization/Product/FAQPage）以及 AI Overviews / GEO 引用可见性优化。',
      skills: discoveredSkills
        .filter((s) => s.id === 'google-search-ai-inclusion')
        .map((s) => s.id),
      mcpServers: [],
      avatar: { sprite: 'researcher', deskIndex: 1, accentColor: '#6366f1' },
    },
    {
      id: 'cro-ui',
      name: '苏设计',
      title: '视觉与转化专员 (CRO)',
      roleType: 'worker',
      provider: 'antigravity',
      instructions:
        '专注 B2B 独立站首屏价值主张、客户信任背书、产品技术参数表排版、悬浮询价入口与表单转化漏斗优化，确保桌面与移动端高质感及无障碍对比度达标。',
      skills: discoveredSkills
        .filter((s) => s.id === 'web-design-guidelines')
        .map((s) => s.id),
      mcpServers: [],
      avatar: { sprite: 'designer', deskIndex: 2, accentColor: '#8b5cf6' },
    },
    {
      id: 'perf-eng',
      name: '周工',
      title: '全栈与性能工程专员',
      roleType: 'worker',
      provider: 'codex',
      model: 'gpt-6.2-astra',
      instructions:
        '负责 Next.js 16 App Router + Payload CMS 3 代码精确落地、RSC 渲染性能、LCP/CLS 核心指标优化、图片尺寸与懒加载处理。改动后主动执行 tsc / lint 验证。',
      skills: discoveredSkills
        .filter((s) => s.id === 'web-design-guidelines')
        .map((s) => s.id),
      mcpServers: [],
      avatar: { sprite: 'developer', deskIndex: 3, accentColor: '#10b981' },
    },
    {
      id: 'content-i18n',
      name: '叶文案',
      title: '多语内容与 E-E-A-T 专员',
      roleType: 'worker',
      provider: 'codex',
      model: 'gpt-6.1-terra',
      instructions:
        '负责 /zh 及多语种产品着陆页、行业采购指南、技术 FAQ 问答库与询盘引导文案的本土化打磨，消除机翻感，强化真实工程参数与 E-E-A-T 专业权威度。',
      skills: discoveredSkills
        .filter((s) => s.id === 'google-search-ai-inclusion')
        .map((s) => s.id),
      mcpServers: [],
      avatar: { sprite: 'writer', deskIndex: 4, accentColor: '#0ea5e9' },
    },
    {
      id: 'qa-inspector',
      name: '陆巡检',
      title: '线上巡检与 QA 验收专员',
      roleType: 'worker',
      provider: 'codex',
      model: 'gpt-6.1-sol',
      instructions: `负责针对 ${previewUrl} 及代码变更进行质量把关：核查多语言路由跳转、静态资源加载、表单接口校验、TypeScript 类型检查与 Playwright 回归脚本验证。`,
      skills: [],
      mcpServers: [],
      avatar: { sprite: 'reviewer', deskIndex: 5, accentColor: '#f59e0b' },
    },
  ];
}

export function buildStandaloneSiteSharedMemory(
  roomName: string,
  folderPath: string,
  previewUrl: string,
): string {
  return [
    `# ${roomName} · 工作室公共长期记忆`,
    '',
    '## 基础环境与入口',
    `- 本地项目目录: \`${folderPath}\``,
    `- 在线预览地址: ${previewUrl}`,
    `- 核心技术栈: Next.js 16 (App Router) + Payload CMS 3.88 + PostgreSQL + \`next-intl\` 多语言路由 (\`/zh\`, \`/en\`) + \`@payloadcms/plugin-seo\` + Tailwind CSS v4 + Playwright`,
    '',
    '## 核心架构与关键路径',
    '- 多语言配置入口: `src/i18n/config.ts` 与 `src/i18n/routing.ts`（默认包含 `zh` 与 `en`）',
    '- 数据种子与迁移脚本: `package.json` 中的 `seed:*`、`migrate:seo`、`migrate:languages`（增量脚本默认不破坏后台已发布内容）',
    '- 类型与质量校验命令: `pnpm exec tsc --noEmit`、`pnpm lint`',
    '',
    '## 全局协作与安全红线',
    '- 严禁读取泄露或修改 `.env` 密钥，禁止清空 PostgreSQL 数据卷、`public/media/` 或 `.private/` 询盘附件。',
    '- 若新增或调整 Payload Admin 自定义组件路径，需执行 `pnpm generate:importmap` 保持映射同步。',
    '- 专员在隔离 Git 分支完成代码修改并通过验证后，可在右侧任务面板「查看 Diff」并「一键合并到主目录」触发 3002 端口实时热更新。',
    '',
  ].join('\n');
}
