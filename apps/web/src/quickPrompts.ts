import type {
  AgentProfile,
  QuickPromptPreset,
  RoomConfig,
} from '@agent-office/shared';

const LEAD_DEFAULT_PROMPTS: QuickPromptPreset[] = [
  {
    id: 'def-audit',
    label: '🚀 拆解需求并行派单',
    target: 'lead',
    prompt:
      '请先结合项目现状拆解可并行的子任务，通过 delegate_task 分配给对应专员执行，并在完成后汇总验收结论与关键架构认知。',
  },
  {
    id: 'def-distill',
    label: '🧠 沉淀团队长期记忆',
    target: 'lead',
    prompt:
      '请梳理当前工作区的核心目录架构、关键脚本命令与注意事项，通过 record_memory 更新到 shared.md 公共记忆，并优化一条你的 playbook.md 派单准则。',
  },
];

const WORKER_DEFAULT_PROMPTS: QuickPromptPreset[] = [
  {
    id: 'def-worker-audit',
    label: '🔍 模块现状审查与建议',
    target: 'worker',
    prompt:
      '请结合你挂载的 Skills 与长期记忆，检查本项目中与你职责相关的核心实现，列出优先级改进建议。',
  },
  {
    id: 'def-worker-mem',
    label: '🧠 总结经验写入个人记忆',
    target: 'worker',
    prompt:
      '请将你在本项目中探明的关键路径、验证步骤与避坑要点通过 record_memory / evolve_playbook 写入你的专属长期记忆文件夹。',
  },
];

/**
 * 计算指令栏可见的快捷指令。
 * 工作区一旦保存过自定义快捷指令就完全替换内置默认项；随后按 target（成员 id、角色类型或 all）过滤。
 */
export function resolveQuickPrompts(
  room: RoomConfig | null,
  dockAgent: AgentProfile | undefined,
): QuickPromptPreset[] {
  const defaults =
    dockAgent?.roleType === 'lead'
      ? LEAD_DEFAULT_PROMPTS
      : WORKER_DEFAULT_PROMPTS;
  const source = room?.quickPrompts?.length ? room.quickPrompts : defaults;
  return source.filter(
    (item) =>
      !item.target ||
      item.target === 'all' ||
      item.target === dockAgent?.id ||
      item.target === dockAgent?.roleType,
  );
}
