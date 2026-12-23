import {
  CHARACTER_PRESETS,
  type RoomConfig,
  type TaskRecord,
} from '@agent-office/shared';

const PREVIEW_LEAD_NAMES = ['陈主管', '苏主管', '周主管', '林主管'];
export const PREVIEW_ROOMS: RoomConfig[] = [
  { name: '主控大厅', roles: ['lead', 'pm'] },
  { name: '调研资料室', roles: ['lead', 'researcher', 'analyst', 'docs'] },
  { name: '研发工作室', roles: ['lead', 'developer', 'reviewer', 'writer'] },
  {
    name: '内容工作室',
    roles: ['lead', 'writer', 'designer', 'editor', 'ops'],
  },
].map(({ name, roles }, i) => ({
  id: `preview-${i}`,
  name,
  folderPath: `示例工作空间 / ${name}`,
  theme: 'modern',
  description: '设计预览 · 不会执行任务或修改本地文件',
  leadAgentId: roles[0],
  createdAt: `2026-01-0${i + 1}T00:00:00.000Z`,
  updatedAt: `2026-01-0${i + 1}T00:00:00.000Z`,
  skills: [],
  mcpServers: [],
  agents: roles.map((id, index) => {
    const p = CHARACTER_PRESETS.find((p) => p.id === id)!;
    return {
      id,
      name: index === 0 ? (PREVIEW_LEAD_NAMES[i] ?? '林主管') : p.label,
      title: p.defaultTitle,
      provider: 'codex',
      roleType: index === 0 ? 'lead' : 'worker',
      instructions: `负责${p.label}相关工作，与团队共同完成交付。`,
      skills: [],
      mcpServers: [],
      avatar: { sprite: id, deskIndex: index, accentColor: p.badgeColor },
    };
  }),
}));

export type TaskRow = TaskRecord & { artifactHint?: string };

export function sampleTasks(room: RoomConfig): TaskRow[] {
  const workers = room.agents.filter((agent) => agent.id !== room.leadAgentId);
  const presets = [
    {
      prompt: '生成首屏 3D 交互布局结构',
      artifactHint: 'index-layout.tsx',
      summary: '首屏布局已完成，交互区域与内容区已分离。',
      status: 'completed' as const,
    },
    {
      prompt: '精修全局响应式样式与主题变量',
      artifactHint: 'theme-tokens.css',
      summary: '已统一主题颜色与间距，并调整了窄屏下的侧栏布局。',
      status: 'completed' as const,
    },
    {
      prompt: '校验接口契约与构建资源同步',
      artifactHint: 'build-manifest.json',
      status: 'running' as const,
    },
  ];
  return presets.map((item, index) => {
    const owner =
      workers[index % Math.max(workers.length, 1)] ?? room.agents[0];
    return {
      id: `preview-task-${index}`,
      roomId: room.id,
      agentId: owner?.id ?? 'lead',
      agentName: owner?.name ?? '专员',
      provider: owner?.provider ?? 'codex',
      routeMode: 'delegated',
      createdAt: room.createdAt,
      heartbeatAt: room.createdAt,
      prompt: item.prompt,
      summary: item.summary,
      artifactHint: item.artifactHint,
      status: item.status,
    };
  });
}
