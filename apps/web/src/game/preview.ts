import {
  CHARACTER_PRESETS,
  type AgentRuntimeState,
  type DeliverySummary,
  type AgentWorkStatus,
  type RoomConfig,
  type TaskRecord,
} from '@agent-office/shared';

const PREVIEW_LEAD_NAMES = ['陈主管', '苏主管', '周主管', '林主管'];
export const DEFAULT_PREVIEW_ROOM = 'preview-3';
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
  createdAt: new Date(2026, 0, i + 1, 10, 24).toISOString(),
  updatedAt: new Date(2026, 0, i + 1, 10, 24).toISOString(),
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

export type TaskRow = TaskRecord & {
  artifactHint?: string;
  reportedVerification?: string;
};

type SampleAssignment = Pick<
  TaskRow,
  | 'prompt'
  | 'status'
  | 'summary'
  | 'report'
  | 'error'
  | 'changedFiles'
  | 'handoff'
  | 'worktreeBranch'
  | 'artifactHint'
  | 'reportedVerification'
  | 'dependsOn'
>;

const scenarios: Record<
  string,
  { goal: string; summary: string; work: SampleAssignment[] }
> = {
  'preview-0': {
    goal: '安排本周发布计划，列出先后顺序',
    summary: '本周先完成开发和复查，再准备发布说明。周五预留回归时间。',
    work: [
      {
        prompt: '整理发布顺序与风险清单',
        status: 'completed',
        summary: '已整理开发、复查和回归节点。',
      },
    ],
  },
  'preview-1': {
    goal: '分析试用反馈，找出最影响首次使用的问题',
    summary: '已整理访谈和使用数据，引用原话前还需要确认授权。',
    work: [
      {
        prompt: '整理试用访谈，按主题归类',
        status: 'completed',
        summary: '反馈集中在首次配置和任务查找。',
      },
      {
        prompt: '统计首次配置的流失环节',
        status: 'completed',
        summary: '多数中断发生在选择执行引擎时。',
      },
      {
        prompt: '确认能否在报告中引用匿名访谈原话',
        status: 'waiting_approval',
        dependsOn: ['preview-1-task-0'],
      },
    ],
  },
  'preview-2': {
    goal: '修复登录跳转，并补齐回归测试和变更说明',
    summary: '跳转逻辑与说明已更新，移动端回归遇到阻塞，待补齐测试环境。',
    work: [
      {
        prompt: '恢复登录后的来源页跳转',
        status: 'completed',
        summary: '已保留站内来源路径并校验目标。',
      },
      {
        prompt: '执行桌面和移动端登录回归',
        status: 'failed',
        error: '移动端测试环境未就绪，无法验证返回键行为。',
        dependsOn: ['preview-2-task-0'],
      },
      {
        prompt: '更新登录流程变更说明',
        status: 'completed',
        summary: '说明已包含来源页和回退规则。',
      },
    ],
  },
};

export function sampleTasks(room: RoomConfig): TaskRow[] {
  const lead =
    room.agents.find((agent) => agent.id === room.leadAgentId) ??
    room.agents[0];
  const workers = room.agents.filter((agent) => agent.id !== room.leadAgentId);
  const parentId = `${room.id}-lead-0`;
  const timestamp = Date.parse(room.createdAt);
  const start = Number.isFinite(timestamp)
    ? timestamp
    : new Date(2026, 0, 1, 10, 24).getTime();
  const scenario = scenarios[room.id];
  const presets: SampleAssignment[] = scenario?.work ?? [
    {
      prompt: '生成首屏 3D 交互布局结构',
      artifactHint: 'index-layout.tsx',
      worktreeBranch: 'feat/layout-grid',
      summary: '已分离交互区域与内容区。',
      reportedVerification: '已校验两种视口无横向溢出。',
      report:
        '已完成首屏布局重构：\n- 将主舞台与侧边面板解耦为独立响应式区域\n- 校验 `1440×900` 与 `960×800` 视口无横向溢出',
      changedFiles: [
        { status: 'M', path: 'apps/web/src/components/index-layout.tsx' },
        { status: 'M', path: 'apps/web/src/styles/studioHome.css' },
      ],
      handoff: {
        verifyCommand: 'pnpm --filter @agent-office/web typecheck',
      },
      status: 'completed' as const,
    },
    {
      prompt: '精修全局响应式样式与主题变量',
      artifactHint: 'theme-tokens.css',
      worktreeBranch: 'feat/theme-tokens',
      summary: '已统一主题颜色与间距。',
      report:
        '已统一浅色与深色语义变量：\n- 清理残留硬编码色值\n- 补齐弹窗与标签页对比度',
      changedFiles: [
        { status: 'M', path: 'apps/web/src/styles/theme-tokens.css' },
      ],
      status: 'completed' as const,
    },
    {
      prompt: '校验接口契约与构建资源同步',
      summary: '正在核对构建清单与接口字段。',
      artifactHint: 'build-manifest.json',
      worktreeBranch: 'feat/build-manifest',
      dependsOn: [`${room.id}-task-0`],
      handoff: {
        expectedFiles: ['build-manifest.json'],
        verifyCommand: 'pnpm -r build',
      },
      status: 'running' as const,
    },
  ];
  const ends = new Map<string, number>();
  const childTasks: TaskRow[] = presets
    .slice(0, Math.max(workers.length, 1))
    .map((item, index) => {
      const owner =
        workers[index % Math.max(workers.length, 1)] ?? room.agents[0];
      const id = `${room.id}-task-${index}`;
      const created = Math.max(
        start + (index + 1) * 60_000,
        ...(item.dependsOn ?? []).map(
          (dep) => (ends.get(dep) ?? start) + 60_000,
        ),
      );
      const finished = item.status === 'completed' || item.status === 'failed';
      const end = created + 3 * 60_000;
      if (finished) ends.set(id, end);
      return {
        id,
        roomId: room.id,
        agentId: owner?.id ?? 'lead',
        agentName: owner?.name ?? '专员',
        provider: owner?.provider ?? 'codex',
        routeMode: 'delegated',
        parentTaskId: workers.length > 0 ? parentId : undefined,
        dependsOn: item.dependsOn,
        createdAt: new Date(created).toISOString(),
        completedAt: finished ? new Date(end).toISOString() : undefined,
        heartbeatAt: new Date(finished ? end : created).toISOString(),
        prompt: item.prompt,
        summary: item.summary,
        error: item.error,
        report: item.report,
        changedFiles: item.changedFiles,
        handoff: item.handoff,
        artifactHint: item.artifactHint,
        reportedVerification: item.reportedVerification,
        worktreeBranch: item.worktreeBranch,
        status: item.status,
      };
    });
  if (!lead || workers.length === 0) return childTasks;
  // A progress update summarising the results comes after those reports.
  const replyAt = scenario
    ? Math.max(
        ...childTasks.map((task) =>
          Date.parse(task.completedAt ?? task.createdAt),
        ),
      ) + 60_000
    : start;
  const leadTask: TaskRow = {
    id: parentId,
    roomId: room.id,
    agentId: lead.id,
    agentName: lead.name,
    provider: lead.provider,
    routeMode: 'router',
    createdAt: new Date(start - 60_000).toISOString(),
    completedAt: new Date(replyAt).toISOString(),
    heartbeatAt: new Date(replyAt).toISOString(),
    prompt:
      scenario?.goal ?? '优化首页工作台布局与响应式主题，并校验构建资源契约',
    mandate: workers.length >= 2 ? '[蜂巢模式]' : undefined,
    summary:
      scenario?.summary ??
      (childTasks.length === 3
        ? '已拆分为 3 项任务，正在等待构建校验结果。'
        : `已收齐 ${childTasks.length} 项任务的回执。`),
    status: 'completed',
  };
  return [leadTask, ...childTasks];
}

/** Local-only delivery fixtures use the same assignments as the conversation. */
export function previewDelivery(
  root: TaskRecord,
  byId: ReadonlyMap<string, TaskRow>,
): DeliverySummary {
  const children = [...byId.values()].filter(
    (t) =>
      t.roomId === root.roomId &&
      t.parentTaskId === root.id &&
      t.routeMode === 'delegated',
  );
  const rows: TaskRow[] = children.length
    ? children
    : [byId.get(root.id) ?? root];
  const assignments = rows.map((task) => ({
    id: task.id,
    effectiveTaskId: task.id,
    agentName: task.agentName,
    goal: task.prompt,
    status: task.status,
    settled: ['completed', 'failed', 'stalled', 'cancelled'].includes(
      task.status,
    ),
    dependencies: (task.dependsOn ?? []).map(
      (id) => byId.get(id)?.agentName ?? '未知成员',
    ),
    files: task.changedFiles ?? [],
    fileCount: task.changedFiles?.length ?? 0,
    error: task.error,
    reported: {
      conclusion: task.summary,
      verification: task.reportedVerification,
    },
    checks: [],
  }));
  return {
    roomId: root.roomId,
    taskId: root.id,
    agentName: root.agentName,
    goal: root.prompt,
    routeMode: root.routeMode,
    status: root.status,
    summary: children.length ? root.summary : undefined,
    delegated: children.length > 0,
    hive: root.mandate?.includes('[蜂巢模式]') ?? false,
    total: assignments.length,
    settled: assignments.filter((task) => task.settled).length,
    assignments,
  };
}

/** Keep animated seats, palette results and progress rows tied to the same assignment. */
export function previewAgentStates(tick: number): AgentRuntimeState[] {
  const lastUpdated = new Date().toISOString();
  const cycle: AgentWorkStatus[] = ['reading', 'running_cmd', 'thinking'];
  return PREVIEW_ROOMS.flatMap((room) => {
    const tasks = sampleTasks(room);
    const pending = tasks.some(
      (t) => t.status === 'running' || t.status === 'waiting_approval',
    );
    return tasks.flatMap((task): AgentRuntimeState[] => {
      const lead = task.agentId === room.leadAgentId;
      const status =
        lead && pending
          ? 'delegating'
          : task.status === 'waiting_approval'
            ? 'waiting_approval'
            : task.status === 'failed'
              ? 'error'
              : task.status === 'running'
                ? cycle[tick % cycle.length]
                : undefined;
      if (!status) return [];
      return [
        {
          roomId: room.id,
          agentId: task.agentId,
          status,
          taskId: task.id,
          bubbleText: lead
            ? '等待团队回执'
            : (task.error ?? task.summary ?? task.prompt),
          lastUpdated,
        },
      ];
    });
  });
}

/**
 * Keep demo results near the unread baseline without inverting the order
 * of assignments, dependencies or completions in the sidebar.
 */
export function previewSidebarTasks(now = Date.now()): TaskRecord[] {
  return PREVIEW_ROOMS.flatMap((room, index) => {
    const tasks = sampleTasks(room);
    const last = Math.max(
      ...tasks.map((task) => Date.parse(task.completedAt ?? task.createdAt)),
    );
    // Compress each demo minute to a second while preserving relative times.
    const shift = (time: string) =>
      new Date(
        now -
          (PREVIEW_ROOMS.length - 1 - index) * 10_000 -
          (last - Date.parse(time)) / 60,
      ).toISOString();
    return tasks.map((task) => {
      return {
        ...task,
        createdAt: shift(task.createdAt),
        heartbeatAt: shift(task.heartbeatAt ?? task.createdAt),
        completedAt: task.completedAt ? shift(task.completedAt) : undefined,
      };
    });
  });
}
