import type { ApprovalPolicy, RoomConfig } from '@agent-office/shared';
import { APPROVAL_POLICY_OPTIONS } from './components/ApprovalPolicyMenu';
import type { PaletteCommand } from './components/CommandPalette';
import type { InspectorTab } from './components/InspectorDrawer';
import type { OfficeView } from './components/StudioHeader';
import { MAX_ROOM_AGENTS } from './components/teamPresets';
import type { ThemePreference } from './store/uiPrefs';

const INSPECTOR_COMMANDS: [
  InspectorTab,
  string,
  'clock' | 'message' | 'branch' | 'file',
][] = [
  ['overview', '任务动态', 'clock'],
  ['feedback', '员工反馈', 'message'],
  ['workflows', '工作流', 'branch'],
  ['files', '文件与日志', 'file'],
];

interface CommandContext {
  room: RoomConfig | null;
  preview: boolean;
  isLanClient: boolean;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  canOpenLibrary: boolean;
  savingApprovalPolicy: boolean;
  theme: ThemePreference;
  onCreate: () => void;
  onView: (view: OfficeView) => void;
  onInspect: (tab: InspectorTab) => void;
  onAddSpecialist: () => void;
  onOpenLibrary: () => void;
  onOpenLan: () => void;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onTogglePreview: () => void;
  onApprovalPolicy: (policy: ApprovalPolicy) => void;
  onTheme: (theme: ThemePreference) => void;
}

/** Commands of the Ctrl+K palette. Reads the applied theme, so call it while rendering. */
export function buildPaletteCommands(ctx: CommandContext): PaletteCommand[] {
  const { room, preview } = ctx;
  const dark = document.documentElement.dataset.theme === 'dark';
  return [
    {
      id: 'create',
      label: '新建工作区',
      icon: 'plus',
      keywords: 'create new room folder',
      disabled: preview,
      run: ctx.onCreate,
    },
    {
      id: 'view-workbench',
      label: '切换到工作台',
      icon: 'message',
      keywords: 'workbench view',
      run: () => ctx.onView('workbench'),
    },
    {
      id: 'view-studio',
      label: '切换到 2D 办公室',
      icon: 'office',
      keywords: 'studio office view',
      run: () => ctx.onView('studio'),
    },
    {
      id: 'view-building',
      label: '切换到大楼总览',
      icon: 'building',
      keywords: 'building broadcast view',
      run: () => ctx.onView('building'),
    },
    ...INSPECTOR_COMMANDS.map(([target, label, icon]) => ({
      id: `inspector-${target}`,
      label: `打开${label}`,
      icon,
      disabled: !room || (preview && target !== 'overview'),
      run: () => ctx.onInspect(target),
    })),
    {
      id: 'add-specialist',
      label: '快速组建团队 / 新增专员',
      icon: 'team',
      keywords: 'team preset specialist add agent 团队 专员 组建',
      hint: room ? `${room.agents.length}/${MAX_ROOM_AGENTS} 工位` : undefined,
      disabled: !room || preview || room.agents.length >= MAX_ROOM_AGENTS,
      run: ctx.onAddSpecialist,
    },
    {
      id: 'library',
      label: '打开公共能力库',
      icon: 'layers',
      keywords: 'skill mcp library',
      disabled: !ctx.canOpenLibrary,
      run: ctx.onOpenLibrary,
    },
    ...(ctx.isLanClient
      ? []
      : [
          {
            id: 'lan',
            label: '手机局域网连接',
            icon: 'smartphone' as const,
            keywords: 'lan mobile qr',
            disabled: preview,
            run: ctx.onOpenLan,
          },
        ]),
    {
      id: 'toggle-left',
      label: ctx.leftCollapsed ? '展开侧边栏' : '收起侧边栏',
      icon: 'panel-left',
      keywords: 'sidebar',
      run: ctx.onToggleLeft,
    },
    {
      id: 'toggle-right',
      label: ctx.rightCollapsed ? '展开任务面板' : '收起任务面板',
      icon: 'panel-right',
      keywords: 'inspector panel',
      run: ctx.onToggleRight,
    },
    {
      id: 'preview',
      label: preview ? '退出只读预览' : '进入只读设计预览',
      icon: 'preview',
      keywords: 'preview demo',
      run: ctx.onTogglePreview,
    },
    ...APPROVAL_POLICY_OPTIONS.map((option) => ({
      id: `policy-${option.id}`,
      label: `操作权限：${option.label}`,
      icon: 'shield' as const,
      keywords: `approval permission policy 权限 批准 ${option.id} ${option.label}`,
      hint:
        (room?.approvalPolicy ?? 'auto') === option.id
          ? '当前已启用'
          : option.description,
      disabled: !room || preview || ctx.savingApprovalPolicy,
      run: () => ctx.onApprovalPolicy(option.id),
    })),
    {
      id: 'theme',
      label: dark ? '切换到浅色模式' : '切换到深色模式',
      icon: dark ? 'sun' : 'moon',
      keywords: 'theme dark light 主题 深色 浅色',
      hint:
        ctx.theme === 'system'
          ? '当前跟随系统'
          : dark
            ? '当前深色模式'
            : '当前浅色模式',
      run: () => ctx.onTheme(dark ? 'light' : 'dark'),
    },
  ];
}
