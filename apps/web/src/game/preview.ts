import {
  CHARACTER_PRESETS,
  type AgentRuntimeState,
  type AgentWorkStatus,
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

const DEMO_SEATS: {
  roomId: string;
  agentId: string;
  cycle: AgentWorkStatus[];
  bubble: string;
}[] = [
  {
    roomId: 'preview-3',
    agentId: 'writer',
    cycle: ['writing', 'writing', 'reading'],
    bubble: '正在撰写发布文案',
  },
  {
    roomId: 'preview-3',
    agentId: 'editor',
    cycle: ['waiting_approval'],
    bubble: '等待确认是否发布到官网',
  },
  {
    roomId: 'preview-3',
    agentId: 'designer',
    cycle: ['thinking', 'calling_mcp', 'writing'],
    bubble: '整理配图方案',
  },
  {
    roomId: 'preview-2',
    agentId: 'developer',
    cycle: ['running_cmd', 'reading', 'writing'],
    bubble: '运行构建并修复类型错误',
  },
  {
    roomId: 'preview-2',
    agentId: 'reviewer',
    cycle: ['reading'],
    bubble: '审阅接口契约改动',
  },
  {
    roomId: 'preview-1',
    agentId: 'researcher',
    cycle: ['calling_mcp', 'thinking'],
    bubble: '检索竞品资料',
  },
  {
    roomId: 'preview-1',
    agentId: 'analyst',
    cycle: ['error'],
    bubble: '数据源连接超时',
  },
];

/** Client-only live states that make the read-only preview look like a working office. */
export function previewAgentStates(tick: number): AgentRuntimeState[] {
  const lastUpdated = new Date().toISOString();
  return DEMO_SEATS.map(({ roomId, agentId, cycle, bubble }, index) => ({
    roomId,
    agentId,
    status: cycle[(tick + index) % cycle.length],
    taskId: `preview-task-${index % 3}`,
    approvalId:
      cycle[0] === 'waiting_approval' ? 'preview-approval' : undefined,
    bubbleText: bubble,
    lastUpdated,
  }));
}

/**
 * Sample tasks for every preview room. Results finish "now" so they land after the unread
 * baseline (first launch) and the demo shows unread dots until a member is opened.
 */
export function previewSidebarTasks(now = Date.now()): TaskRecord[] {
  return PREVIEW_ROOMS.flatMap((room) =>
    sampleTasks(room).map((task, index) => {
      const created = new Date(now - (index + 1) * 11 * 60_000).toISOString();
      return {
        ...task,
        createdAt: created,
        heartbeatAt: created,
        completedAt:
          task.status === 'completed'
            ? new Date(now - index * 1_000).toISOString()
            : undefined,
      };
    }),
  );
}
