import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from '../apps/web/node_modules/vite/dist/node/index.js';

const webRequire = createRequire(
  new URL('../apps/web/package.json', import.meta.url),
);
const { createElement } = webRequire('react');
const { renderToStaticMarkup } = webRequire('react-dom/server');
const vite = await createServer({
  root: fileURLToPath(new URL('../apps/web/', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  esbuild: { jsx: 'automatic' },
  logLevel: 'silent',
});
after(() => vite.close());
const {
  assignApprovals,
  filterTurns,
  formatElapsed,
  needsAttention,
  promptHistory,
  recallCursor,
  recentGoals,
  turnProgress,
  stepTrail,
  turnDuration,
  turnOrigin,
} = await vite.ssrLoadModule('/src/components/memberWorkbenchModel.ts');
const { MemberWorkbench } = await vite.ssrLoadModule(
  '/src/components/MemberWorkbench.tsx',
);
const { MobileController } = await vite.ssrLoadModule(
  '/src/components/MobileController.tsx',
);
const { DelegationTreeCard } = await vite.ssrLoadModule(
  '/src/components/DelegationTreeCard.tsx',
);
const { ApprovalPolicyMenu, APPROVAL_POLICY_OPTIONS } =
  await vite.ssrLoadModule('/src/components/ApprovalPolicyMenu.tsx');
const { FormattedMarkdown } = await vite.ssrLoadModule(
  '/src/components/FormattedMarkdown.tsx',
);
const { sanitizeSummary } = await vite.ssrLoadModule(
  '/src/components/roleOverview.ts',
);
const {
  buildTaskLineage,
  extractTaskHandoff,
  hasStructuredDeliveryReport,
  resolveUpstreamDeps,
} = await vite.ssrLoadModule('/src/components/taskLineageModel.ts');
const {
  TEAM_PRESETS,
  MAX_ROOM_AGENTS,
  normalizeReviewModelKey,
  planTeamPreset,
  applyTeamPreset,
} = await vite.ssrLoadModule('/src/components/teamPresets.ts');
const { AgentConfigModal } = await vite.ssrLoadModule(
  '/src/components/AgentConfigModal.tsx',
);
const { CommandPalette } = await vite.ssrLoadModule(
  '/src/components/CommandPalette.tsx',
);
const { FloatingCommandDock } = await vite.ssrLoadModule(
  '/src/components/FloatingCommandDock.tsx',
);
const { StudioHeader } = await vite.ssrLoadModule(
  '/src/components/StudioHeader.tsx',
);
const { CHARACTER_PRESETS } = await vite.ssrLoadModule('@agent-office/shared');
const drafts = await vite.ssrLoadModule('/src/store/draftStore.ts');
const { assignmentOutcome } = await vite.ssrLoadModule(
  '/src/components/taskPresentation.ts',
);
const { CollaborationMenu } = await vite.ssrLoadModule(
  '/src/components/CollaborationMenu.tsx',
);
const { useUiPrefs } = await vite.ssrLoadModule('/src/store/uiPrefs.ts');
const { DeliverySummaryContent } = await vite.ssrLoadModule(
  '/src/components/DeliverySummarySheet.tsx',
);
const { copyDeliveryText, deliveryState } = await vite.ssrLoadModule(
  '/src/components/deliveryModel.ts',
);
const {
  PREVIEW_ROOMS,
  sampleTasks,
  previewSidebarTasks,
  previewAgentStates,
  previewDelivery,
} = await vite.ssrLoadModule('/src/game/preview.ts');

const room = {
  id: 'r',
  name: '研发工作室',
  leadAgentId: 'lead',
  createdAt: '2026-01-01T00:00:00Z',
  agents: [
    { id: 'lead', name: '主管', roleType: 'lead' },
    { id: 'dev', name: '小陈', title: '前端开发' },
  ],
};
const at = (minute) => `2026-01-01T12:${String(minute).padStart(2, '0')}:00Z`;
const task = (id, changes = {}) => ({
  id,
  roomId: room.id,
  agentId: 'dev',
  agentName: '小陈',
  createdAt: at(0),
  status: 'completed',
  routeMode: 'pass_through',
  prompt: '修复登录跳转',
  ...changes,
});
const index = (tasks) => new Map(tasks.map((t) => [t.id, t]));
const review = (status, changes = {}) => ({
  status,
  round: 1,
  issues: [],
  evidence: [],
  checks: [],
  updatedAt: at(9),
  ...changes,
});

test('drafts are private to their target, and delayed responses only clear the submitted revision', () => {
  const {
    draftKey,
    selectDraft,
    getDraftPrompt,
    setDraftPrompt,
    clearDraftWhenAccepted,
  } = drafts;
  const agent = draftKey('a:b', 'c', false);
  const other = draftKey('a', 'b:c', false);
  const group = draftKey('a', 'c', true);
  assert.notEqual(agent, other);
  selectDraft(agent);
  setDraftPrompt('  local  ');
  const acceptOld = clearDraftWhenAccepted(agent, 'local');
  selectDraft(group);
  assert.equal(getDraftPrompt(), '');
  setDraftPrompt('all rooms');
  selectDraft(other);
  assert.equal(getDraftPrompt(), '');
  setDraftPrompt('other');
  selectDraft(agent);
  assert.equal(getDraftPrompt(), '  local  ');
  setDraftPrompt('new');
  setDraftPrompt('  local  ');
  acceptOld();
  assert.equal(
    getDraftPrompt(),
    '  local  ',
    'retyping the identical text starts a new draft',
  );
  const accept = clearDraftWhenAccepted(agent, 'local');
  selectDraft(group);
  accept();
  assert.equal(getDraftPrompt(), 'all rooms');
  selectDraft(agent);
  assert.equal(getDraftPrompt(), '');
  selectDraft(draftKey('a', 'b:c', false, true));
  setDraftPrompt('ignored');
  assert.equal(getDraftPrompt(), '');
  selectDraft(other);
  assert.equal(getDraftPrompt(), 'other');
  drafts.forgetRoomDrafts('a');
  selectDraft(group);
  setDraftPrompt('');
  selectDraft(other);
  assert.equal(getDraftPrompt(), '');
  selectDraft('');
});

test('all leads default to auto and keep independent choices and settings by room', () => {
  const team = {
    ...room,
    id: 'mode-test',
    agents: [
      room.agents[0],
      ...['a', 'b'].map((id) => ({ id, roleType: 'worker' })),
    ],
  };
  const render = (room) =>
    renderToStaticMarkup(createElement(CollaborationMenu, { room }));
  assert.match(render(room), /协作方式：自动模式/);
  assert.match(render(team), /协作方式：自动模式/);
  const pipeline = {
    mode: 'pipeline',
    memberIds: ['b', 'a'],
    checkpoint: true,
  };
  const save = (options) =>
    useUiPrefs.getState().setCollaboration(team.id, options);
  save(pipeline);
  save({ mode: 'hive' });
  save({ mode: 'fake' });
  save({ mode: 'pipeline', resumeFrom: 'task-id' });
  const modes = useUiPrefs.getState().collaboration;
  assert.deepEqual(modes[team.id], {
    mode: 'hive',
    settings: { hive: { mode: 'hive' }, pipeline },
  });
  assert.equal(modes.other, undefined);
});

test('one original assignment counts once across review, repairs, missing links and a blocked final result', () => {
  const parent = task('root', {
    agentId: 'lead',
    routeMode: 'router',
    mandate: '[蜂巢模式]',
  });
  const original = task('one', {
    routeMode: 'delegated',
    parentTaskId: parent.id,
    review: review('superseded', { reworkTaskId: 'fix' }),
  });
  const latest = task('fix', {
    reworkOf: original.id,
    parentTaskId: original.id,
    routeMode: 'delegated',
    review: review('reviewing'),
    worktreePath: '/wt',
    report: '新版报告',
  });
  const dep = task('after', { dependsOn: ['one'] });
  const byId = index([original, parent, dep]);
  assert.equal(assignmentOutcome(original, byId).incomplete, true);
  for (const change of [
    { roomId: 'foreign' },
    { agentId: 'someone-else' },
    { reworkOf: 'unrelated' },
  ]) {
    byId.set(latest.id, { ...latest, ...change });
    assert.equal(assignmentOutcome(original, byId).settled, false);
  }
  byId.set(latest.id, latest);
  const render = () =>
    renderToStaticMarkup(
      createElement(DelegationTreeCard, {
        parentTask: parent,
        childrenTasks: [original, latest],
        byId,
        preview: true,
        agentsById: new Map(room.agents.map((a) => [a.id, a])),
        onOpenTask() {},
        onMergeWorktree() {},
        onRollbackMerge() {},
        onInspectDiff() {},
      }),
    );
  assert.match(render(), /蜂巢协作（0\/1）/);
  assert.equal(resolveUpstreamDeps(dep, byId)[0].settled, false);
  latest.review = review('blocked', { issues: ['尚缺证据'] });
  const result = assignmentOutcome(original, byId);
  assert.equal(result.task.id, 'fix');
  assert.equal(result.settled, true);
  assert.equal(result.accepted, false);
  assert.equal(resolveUpstreamDeps(dep, byId)[0].failed, true);
  const html = render();
  assert.match(html, /蜂巢协作（1\/1）/);
  assert.match(html, /1 项需处理/);
  assert.doesNotMatch(html, /查看变更|合并到主目录|撤销合并/);
  latest.review = review('passed');
  assert.equal(assignmentOutcome(original, byId).accepted, false);
  latest.review = review('passed', {
    fingerprint: 'current',
    reviewTaskId: 'qa',
    evidence: ['checked'],
  });
  assert.equal(resolveUpstreamDeps(dep, byId)[0].settled, true);
});

test('preview seat activity, sidebar results and conversation cards share the same assignments', () => {
  const sidebar = previewSidebarTasks();
  const byId = index(sidebar);
  assert.equal(byId.size, sidebar.length);
  for (const workspace of PREVIEW_ROOMS) {
    const tasks = sampleTasks(workspace);
    assert.equal(
      tasks.filter((t) => t.agentId === workspace.leadAgentId).length,
      1,
    );
    const timeline = index(tasks);
    for (const t of tasks) {
      const shown = byId.get(t.id);
      assert.equal(shown.roomId, workspace.id);
      assert.equal(shown.status, t.status);
      assert.equal(shown.prompt, t.prompt);
      for (const id of t.dependsOn ?? []) {
        assert.equal(byId.get(id).roomId, workspace.id);
        assert.ok(timeline.get(id).completedAt <= t.createdAt);
        assert.ok(byId.get(id).completedAt <= shown.createdAt);
      }
    }
  }
  const states = previewAgentStates(1);
  assert.ok(states.some((s) => s.status === 'waiting_approval'));
  assert.ok(states.some((s) => s.status === 'error'));
  for (const state of states) {
    const task = byId.get(state.taskId);
    assert.equal(state.roomId, task.roomId);
    assert.equal(state.agentId, task.agentId);
    if (state.status === 'delegating') {
      assert.ok(
        sidebar.some(
          (t) =>
            t.parentTaskId === task.id &&
            ['running', 'waiting_approval'].includes(t.status),
        ),
      );
    } else
      assert.ok(
        ['failed', 'running', 'waiting_approval'].includes(task.status),
      );
  }
});

test('mobile hive receipts belong to the selected lead, never to a direct message or broadcast', () => {
  const workspace = PREVIEW_ROOMS.find((r) => r.id === 'preview-3');
  const lead = workspace.agents.find((a) => a.id === workspace.leadAgentId);
  const worker = workspace.agents.find((a) => a.roleType === 'worker');
  const render = (selectedAgent, broadcastMode = false) =>
    renderToStaticMarkup(
      createElement(MobileController, {
        rooms: PREVIEW_ROOMS,
        selectedRoom: workspace,
        selectedAgent,
        tasks: previewSidebarTasks(),
        allApprovals: [],
        approvalNotes: {},
        quickPrompts: [],
        connection: '实时连接',
        dispatching: false,
        broadcastMode,
        isLanClient: false,
      }),
    );
  const leadView = render(lead);
  assert.match(leadView, /协作方式：自动模式/);
  assert.match(leadView, /蜂巢协作/);
  assert.match(leadView, /2\/3 已回执/);
  assert.doesNotMatch(leadView, /修复登录跳转/);
  const direct = render(worker);
  assert.match(direct, /生成首屏 3D 交互布局结构/);
  assert.doesNotMatch(direct, /协作方式：|蜂巢协作|已回执/);
  const broadcast = render(lead, true);
  assert.match(broadcast, /全楼主管群发模式/);
  assert.doesNotMatch(broadcast, /协作方式：|蜂巢协作|已回执|生成首屏/);
});

test('turn origin separates typed instructions from system turns', () => {
  assert.equal(turnOrigin(task('a')), '');
  assert.equal(turnOrigin(task('a', { routeMode: 'router' })), '');
  assert.equal(turnOrigin(task('a', { routeMode: 'delegated' })), '主管派发');
  assert.equal(turnOrigin(task('a', { reviewOf: 'x' })), '独立复查');
  assert.equal(turnOrigin(task('a', { reworkOf: 'x' })), '返工修复');
  assert.equal(
    turnOrigin(
      task('a', {
        routeMode: 'router',
        parentTaskId: 'p',
        prompt: '[团队任务全部回执汇总 (2/2)] 内部汇总',
      }),
    ),
    '团队回执',
  );
});

test('search matches displayed text only and filters combine with it', () => {
  const source = task('source', { prompt: '重构支付模块' });
  const turns = [
    source,
    task('done', { summary: '登录入口已修复', createdAt: at(1) }),
    task('running', {
      status: 'running',
      prompt: '检查登录测试',
      createdAt: at(2),
    }),
    task('failed', {
      status: 'failed',
      prompt: '发布到官网',
      error: '构建失败',
      createdAt: at(3),
    }),
    task('branch', {
      prompt: '调整样式',
      worktreePath: '/wt/a',
      worktreeBranch: 'agent/style-fix',
      createdAt: at(4),
    }),
    task('callback', {
      routeMode: 'router',
      parentTaskId: 'source',
      prompt: '[团队任务全部回执汇总 (1/1)] 隐藏的内部汇总文本',
      createdAt: at(5),
    }),
  ];
  const byId = index(turns);
  const ids = (options) =>
    filterTurns(turns, byId, { query: '', filter: 'all', ...options }).map(
      (t) => t.id,
    );

  assert.deepEqual(
    ids({}),
    turns.map((t) => t.id),
  );
  assert.deepEqual(ids({ query: ' 登录 ' }), ['done', 'running']);
  assert.deepEqual(ids({ query: '构建失败' }), ['failed']);
  assert.deepEqual(ids({ query: 'STYLE-FIX' }), ['branch']);
  // A lead callback displays its source goal, so the raw summary prompt is not searchable.
  assert.deepEqual(ids({ query: '隐藏的内部汇总' }), []);
  assert.deepEqual(ids({ query: '支付' }), ['source', 'callback']);
  assert.deepEqual(ids({ filter: 'active' }), ['running']);
  assert.deepEqual(ids({ filter: 'attention' }), ['failed']);
  assert.deepEqual(ids({ filter: 'worktree' }), ['branch']);
  assert.deepEqual(ids({ filter: 'active', query: '支付' }), []);
});

test('recent goals, chat filters and the coordinating badge follow the latest assignment attempt', () => {
  const goal = task('goal', {
    agentId: 'lead',
    routeMode: 'router',
    prompt: '交付登录页',
    createdAt: at(2),
  });
  const child = task('original', {
    routeMode: 'delegated',
    parentTaskId: goal.id,
    prompt: '校验布局',
    review: review('superseded', { reworkTaskId: 'fix' }),
  });
  const fixed = task('fix', {
    routeMode: 'delegated',
    reworkOf: child.id,
    parentTaskId: child.id,
    prompt: 'private-repair',
    status: 'running',
    worktreePath: 'private-path',
    worktreeBranch: 'fix/nav',
  });
  const records = [
    goal,
    child,
    fixed,
    task('stranger', {
      roomId: 'another',
      parentTaskId: 'goal',
      status: 'failed',
      routeMode: 'delegated',
    }),
    task('old'),
    task('removed-member', { agentId: 'missing' }),
    task('orphan', { routeMode: 'delegated' }),
    task('callback', {
      parentTaskId: goal.id,
      agentId: 'lead',
      routeMode: 'router',
      prompt: '[团队任务全部回执汇总 (1/1)] internal',
    }),
    task('review', {
      parentTaskId: 'original',
      reviewOf: child.id,
      prompt: 'private-review',
      status: 'failed',
    }),
  ];
  const byId = index(records);
  const children = new Map([[goal.id, [child]]]);
  const find = (filter, query = '') =>
    filterTurns([goal], byId, { filter, query }, children);
  const recent = () =>
    recentGoals([room], records).map(({ task, state }) => [task.id, state]);
  assert.deepEqual(recent(), [
    ['goal', '进行中'],
    ['old', '已完成'],
  ]);
  assert.ok(turnProgress(goal, [child], byId).coordinating);
  assert.deepEqual(find('active', '校验布局'), [goal]);
  assert.deepEqual(find('worktree', 'FIX/NAV'), [goal]);
  assert.deepEqual(find('all', 'private'), []);
  assert.deepEqual(find('attention'), []);
  fixed.status = 'waiting_approval';
  assert.equal(recent()[0][1], '待审批');
  assert.deepEqual(find('attention'), [goal]);
  fixed.status = 'failed';
  assert.equal(recent()[0][1], '需处理');
  assert.equal(turnProgress(goal, [child], byId).coordinating, false);
});

test('the local delivery sheet and clipboard include all workers but distinguish claims from evidence', () => {
  const workspace = PREVIEW_ROOMS.find((r) => r.id === 'preview-3');
  const [lead, ...workers] = sampleTasks(workspace);
  const summary = previewDelivery(lead, index([lead, ...workers]));
  const markup = renderToStaticMarkup(
    createElement(DeliverySummaryContent, { data: summary }),
  );
  assert.match(markup, /分工与结果/);
  assert.match(markup, /已校验两种视口无横向溢出/);
  assert.match(markup, /暂无复查记录/);
  assert.match(markup, /index-layout.tsx/);
  assert.doesNotMatch(markup, /查看任务详情|复查通过|已合并/);
  const text = copyDeliveryText(summary);
  assert.match(text, /2\/3 已回执/);
  assert.match(text, /apps\/web\/src\/styles\/studioHome.css/);
  assert.match(text, /依赖 编剧/);
  assert.match(text, /剪辑师 · 执行中/);
  assert.match(text, /视觉设计师/);
  const item = summary.assignments[0];
  item.checks = [
    {
      name: 'build',
      status: 'failed',
      inconclusive: true,
      evidence: 'timed out',
    },
  ];
  item.review = review('blocked', {
    issues: ['等待重新验证'],
    reviewerName: '质检',
  });
  assert.equal(deliveryState(item).text, '复查受阻');
  const updated = copyDeliveryText(summary);
  assert.match(updated, /自动检查.*无法确认/);
  assert.match(updated, /等待重新验证/);
  assert.doesNotMatch(updated, /复查通过/);
});

test('attention covers failures, pending approvals and unresolved reviews', () => {
  assert.equal(needsAttention(task('a')), false);
  assert.equal(needsAttention(task('a', { status: 'cancelled' })), false);
  assert.equal(needsAttention(task('a', { status: 'stalled' })), true);
  assert.equal(needsAttention(task('a', { status: 'waiting_approval' })), true);
  assert.equal(
    needsAttention(task('a', { review: review('changes_requested') })),
    true,
  );
  assert.equal(
    needsAttention(task('a', { review: review('reviewing') })),
    false,
  );
  assert.equal(
    needsAttention(
      task('a', { review: review('changes_requested'), mergedAt: at(9) }),
    ),
    false,
  );
});

test('prompt history keeps only instructions typed for this member, newest first', () => {
  const tasks = [
    task('1', { prompt: '第一条', createdAt: at(1) }),
    task('2', { prompt: '第二条', createdAt: at(2) }),
    task('3', { prompt: ' 第一条 ', createdAt: at(3) }),
    task('4', {
      prompt: '主管派的活',
      routeMode: 'delegated',
      createdAt: at(4),
    }),
    task('5', { prompt: '别人的指令', agentId: 'lead', createdAt: at(5) }),
    task('6', { prompt: '别处的指令', roomId: 'elsewhere', createdAt: at(6) }),
    task('7', { prompt: '复查任务', reviewOf: '1', createdAt: at(7) }),
  ];
  assert.deepEqual(promptHistory(tasks, 'r', 'dev'), ['第一条', '第二条']);
  assert.deepEqual(promptHistory(tasks, 'r', 'dev', 1), ['第一条']);
  assert.deepEqual(promptHistory(tasks, 'r', 'lead'), ['别人的指令']);
});

test('arrow recall walks the history and leaves an edited draft alone', () => {
  const history = ['最新', '较早', '最早'];
  assert.equal(recallCursor(history, -1, '', 'older'), 0);
  assert.equal(recallCursor(history, 0, '最新', 'older'), 1);
  assert.equal(recallCursor(history, 2, '最早', 'older'), null);
  assert.equal(recallCursor(history, 1, '较早', 'newer'), 0);
  assert.equal(recallCursor(history, 0, '最新', 'newer'), -1);
  assert.equal(recallCursor(history, -1, '', 'newer'), null);
  // Typing changes the draft, so the arrows move the caret again.
  assert.equal(recallCursor(history, 0, '最新，补充一句', 'older'), null);
  assert.equal(recallCursor(history, -1, '自己写的草稿', 'older'), null);
  // The draft was cleared after sending while the cursor still pointed into the history.
  assert.equal(recallCursor(history, 2, '', 'older'), 0);
  assert.equal(recallCursor([], -1, '', 'older'), null);
});

test('step trail lists the latest distinct steps of one task, oldest first', () => {
  const running = task('run', { status: 'running' });
  const event = (bubbleText, changes = {}) => ({
    taskId: 'run',
    roomId: 'r',
    agentId: 'dev',
    status: 'running_cmd',
    bubbleText,
    ...changes,
  });
  const events = [
    event('运行测试'),
    event('运行测试'),
    event('别的任务', { taskId: 'other' }),
    event('别的成员', { agentId: 'lead' }),
    event('已加入该成员执行队列，前面还有 1 项'),
    event('修改 login.ts'),
    event('', { status: 'idle' }),
    event('阅读路由配置'),
    event('分析需求'),
    event('最早的一步'),
  ];
  assert.deepEqual(stepTrail(running, events), [
    '分析需求',
    '阅读路由配置',
    '修改 login.ts',
    '运行测试',
  ]);
  assert.deepEqual(stepTrail(running, events, 2), [
    '修改 login.ts',
    '运行测试',
  ]);
  assert.deepEqual(stepTrail(task('done'), events), []);
});

test('durations use the completion time, or now for unfinished turns', () => {
  const now = Date.parse(at(10));
  assert.equal(turnDuration(task('a', { completedAt: at(3) }), now), 180_000);
  assert.equal(turnDuration(task('a', { status: 'running' }), now), 600_000);
  assert.equal(turnDuration(task('a'), now), undefined);
  assert.equal(
    turnDuration(task('a', { completedAt: '2025-01-01T00:00:00Z' }), now),
    undefined,
  );
  assert.equal(formatElapsed(0), '0 秒');
  assert.equal(formatElapsed(59_999), '59 秒');
  assert.equal(formatElapsed(125_000), '2 分 05 秒');
  assert.equal(formatElapsed(3_723_000), '1 小时 02 分');
});

test('approvals attach to their turn and never disappear with paging', () => {
  const approval = (id, changes = {}) => ({
    id,
    roomId: 'r',
    agentId: 'dev',
    agentName: '小陈',
    question: `问题 ${id}`,
    status: 'pending',
    createdAt: at(1),
    ...changes,
  });
  const turns = [
    task('old'),
    task('waiting', { status: 'waiting_approval', createdAt: at(2) }),
  ];
  const assigned = assignApprovals(
    [
      approval('own', { taskId: 'waiting' }),
      approval('hidden', { taskId: 'not-shown' }),
      approval('untagged'),
      approval('other-member', { agentId: 'lead', taskId: 'waiting' }),
      approval('answered', { taskId: 'waiting', status: 'approved' }),
    ],
    turns,
    'dev',
  );
  assert.deepEqual([...assigned.keys()], ['waiting']);
  assert.deepEqual(
    assigned.get('waiting').map((a) => a.id),
    ['own', 'hidden', 'untagged'],
  );
  const loose = assignApprovals(
    [approval('x', { taskId: 'gone' })],
    [task('old')],
    'dev',
  );
  assert.deepEqual(
    loose.get('').map((a) => a.id),
    ['x'],
  );
});

test('workbench turns offer the actions that apply to each task', () => {
  const props = {
    room,
    agent: room.agents[1],
    prompts: [],
    onInspectDiff() {},
    onStopTask() {},
    approvals: [
      {
        id: 'ap',
        roomId: 'r',
        agentId: 'dev',
        agentName: '小陈',
        taskId: 'ask',
        question: '是否允许删除旧的登录页',
        status: 'pending',
        createdAt: at(6),
      },
      {
        id: 'elsewhere',
        roomId: 'other-room',
        agentId: 'dev',
        agentName: '小陈',
        question: '另一工作区的审批',
        status: 'pending',
        createdAt: at(6),
      },
    ],
    tasks: [
      task('typed', { summary: '登录入口已修复', completedAt: at(2) }),
      task('delegated', {
        routeMode: 'delegated',
        prompt: '调整样式',
        summary: '样式已调整',
        worktreePath: '/wt/style',
        worktreeBranch: 'agent/style',
        review: review('passed', {
          fingerprint: 'f',
          reviewTaskId: 'rv',
          evidence: ['测试通过'],
        }),
        createdAt: at(3),
        completedAt: at(4),
      }),
      task('ask', {
        status: 'waiting_approval',
        prompt: '清理旧页面',
        createdAt: at(5),
      }),
    ],
  };
  const html = renderToStaticMarkup(createElement(MemberWorkbench, props));
  const turn = (prompt) => {
    const at = html.indexOf(prompt);
    assert.notEqual(at, -1, `${prompt} is rendered`);
    return html.slice(
      html.lastIndexOf('<article', at),
      html.indexOf('</article>', at),
    );
  };

  const typed = turn('修复登录跳转');
  assert.match(typed, /用时 2 分 00 秒/);
  assert.match(typed, /复制回复.*展开全文.*重新编辑/s);
  assert.doesNotMatch(typed, /查看改动|停止|取消排队/);

  const delegated = turn('调整样式');
  assert.match(delegated, /主管派发/);
  assert.match(delegated, /复查通过/);
  assert.match(delegated, /复制回复.*查看改动/s);
  assert.doesNotMatch(delegated, /重新编辑|停止/);

  const ask = turn('清理旧页面');
  assert.match(ask, /是否允许删除旧的登录页.*批准.*驳回/s);
  assert.match(ask, /停止/);
  assert.doesNotMatch(ask, /展开全文|查看改动/);

  assert.doesNotMatch(html, /另一工作区的审批/);
  assert.match(html, /等待确认/);
  assert.match(html, /加载更早的对话/);

  const preview = renderToStaticMarkup(
    createElement(MemberWorkbench, { ...props, preview: true }),
  );
  assert.doesNotMatch(
    preview,
    /复制回复|重新编辑|查看改动|加载更早的对话|搜索对话|是否允许删除/,
  );
});

test('workbench shows one page of turns until earlier ones are requested', () => {
  const tasks = Array.from({ length: 15 }, (_, i) =>
    task(`t${i}`, { prompt: `指令-${i}-完`, createdAt: at(i) }),
  );
  const html = renderToStaticMarkup(
    createElement(MemberWorkbench, {
      room,
      agent: room.agents[1],
      prompts: [],
      tasks,
    }),
  );
  assert.doesNotMatch(html, /指令-2-完/);
  assert.match(html, /指令-3-完.*指令-14-完/s);
  assert.match(html, /加载更早的对话/);
});

test('lead workbench renders inline delegation tree and specialist view shows pass-through back navigation', () => {
  const leadTask = task('lead-1', {
    agentId: 'lead',
    agentName: '主管',
    routeMode: 'router',
    prompt: '优化登录页，支持手机验证码登录',
    summary: '已拆成 2 项任务并派发专员执行',
    createdAt: at(1),
    completedAt: at(8),
  });
  const feTask = task('fe-1', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    parentTaskId: 'lead-1',
    prompt: '实现验证码登录表单',
    summary: '表单已完成',
    worktreePath: '/wt/fe',
    worktreeBranch: 'feat/login-form',
    createdAt: at(2),
    completedAt: at(5),
  });
  const qaTask = task('qa-1', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    parentTaskId: 'lead-1',
    status: 'running',
    prompt: '回归测试手机登录',
    createdAt: at(3),
  });

  const leadHtml = renderToStaticMarkup(
    createElement(MemberWorkbench, {
      room,
      agent: room.agents[0],
      prompts: [],
      tasks: [leadTask, feTask, qaTask],
      onInspectDiff() {},
      onSelect() {},
    }),
  );
  assert.match(leadHtml, /派单进度/);
  assert.match(leadHtml, /1\/2 已回执/);
  assert.match(leadHtml, /feat\/login-form/);
  assert.match(leadHtml, /变更/);
  assert.match(leadHtml, /直通/);
  assert.doesNotMatch(leadHtml, /返回主管/);

  const specialistHtml = renderToStaticMarkup(
    createElement(MemberWorkbench, {
      room,
      agent: room.agents[1],
      prompts: [],
      tasks: [leadTask, feTask],
      onSelect() {},
    }),
  );
  assert.match(specialistHtml, /返回主管/);
  assert.match(specialistHtml, /主管派单/);
  assert.match(specialistHtml, /优化登录页，支持手机验证码登录/);
});

test('approval policy menu, markdown file chips, and summary sanitizer behave cleanly', () => {
  assert.deepEqual(
    APPROVAL_POLICY_OPTIONS.map((o) => o.label),
    ['请求批准', '帮我批准', '完全访问权限'],
  );
  const autoHtml = renderToStaticMarkup(
    createElement(ApprovalPolicyMenu, { value: 'auto', onChange() {} }),
  );
  assert.match(autoHtml, /帮我批准/);
  assert.doesNotMatch(autoHtml, /is-full-access/);

  const fullHtml = renderToStaticMarkup(
    createElement(ApprovalPolicyMenu, { value: 'full_access', onChange() {} }),
  );
  assert.match(fullHtml, /完全访问权限/);
  assert.match(fullHtml, /is-full-access/);

  const mdHtml = renderToStaticMarkup(
    createElement(FormattedMarkdown, {
      content:
        '查看 [`登录恢复`](/E:/proj/src/login.ts) 与 [文档](https://example.com)\n\n> 重要提示\n\n| 项 | 结果 |\n| --- | --- |\n| 状态 | 通过 |',
    }),
  );
  assert.match(mdHtml, /class="md-inline-code md-file-ref"/);
  assert.match(mdHtml, />登录恢复<\/code>/);
  assert.match(mdHtml, /class="md-link"/);
  assert.match(mdHtml, /<blockquote class="md-quote">/);
  assert.match(mdHtml, /<table class="md-table">/);

  assert.equal(
    sanitizeSummary(':{"Path":"E:/proj/src/a.ts"}}'),
    '已完成分析并生成详细报告（点击查看任务详情）',
  );
  assert.equal(sanitizeSummary('正常完成的摘要'), '正常完成的摘要');
});

test('delegation tree surfaces live step hint, upstream deps, delivery preview, and merge/rollback controls honoring mergeBlockReason', () => {
  const leadTask = task('lead-10', {
    agentId: 'lead',
    agentName: '主管',
    routeMode: 'router',
    prompt: '重构多智能体交接链路',
    createdAt: at(1),
  });
  const readyChild = task('c-ready', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    parentTaskId: 'lead-10',
    prompt: '实现交接卡片',
    summary: '交接卡片已完成',
    report: '已完成交接卡片与单测',
    worktreePath: '/wt/ready',
    worktreeBranch: 'feat/handoff-card',
    changedFiles: [
      { status: 'M', path: 'apps/web/src/components/DelegationTreeCard.tsx' },
      { status: 'A', path: 'apps/web/src/components/taskLineageModel.ts' },
    ],
    review: review('passed', {
      fingerprint: 'fp-1',
      reviewTaskId: 'rv-1',
      evidence: ['单测全部通过'],
    }),
    createdAt: at(2),
    completedAt: at(4),
  });
  const blockedChild = task('c-blocked', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    parentTaskId: 'lead-10',
    dependsOn: ['c-ready'],
    prompt: '联调回滚按钮',
    summary: '待复查',
    worktreePath: '/wt/blocked',
    worktreeBranch: 'feat/rollback',
    review: review('changes_requested', { issues: ['缺少失败提示'] }),
    createdAt: at(3),
    completedAt: at(5),
  });
  const mergedChild = task('c-merged', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    parentTaskId: 'lead-10',
    prompt: '补充预览样例',
    worktreePath: '/wt/merged',
    worktreeBranch: 'feat/preview',
    mergedAt: at(6),
    createdAt: at(4),
    completedAt: at(5),
  });
  const runningChild = task('c-run', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    parentTaskId: 'lead-10',
    dependsOn: ['c-ready'],
    integratedFrom: ['c-ready'],
    status: 'running',
    prompt: '运行前端回归测试',
    createdAt: at(5),
  });

  const agentStates = {
    [`${room.id}:dev`]: {
      roomId: room.id,
      agentId: 'dev',
      status: 'running_cmd',
      taskId: 'c-run',
      bubbleText: '正在执行 member-workbench 单测',
      lastUpdated: at(6),
    },
  };

  const children = [readyChild, blockedChild, mergedChild, runningChild];
  const byId = index([leadTask, ...children]);
  const agentsById = new Map(room.agents.map((a) => [a.id, a]));
  const html = renderToStaticMarkup(
    createElement(DelegationTreeCard, {
      parentTask: leadTask,
      childrenTasks: children,
      agentsById,
      byId,
      agentStates,
      onOpenTask() {},
      onSelectAgent() {},
      onInspectDiff() {},
      onMergeWorktree() {},
      onRollbackMerge() {},
    }),
  );

  assert.match(html, /3\/4 已回执/);
  assert.match(html, /2 个文件改动/);
  assert.match(html, /已集成 1 项上游改动/);
  assert.match(html, /正在执行 member-workbench 单测/);
  assert.match(html, /dtree-status is-warning[^>]*>[\s\S]*?待处理/);
  assert.match(html, /依赖 小陈/);
  assert.match(html, /报告/);
  assert.match(html, /查看变更/);
  assert.match(html, /撤销合并/);
  assert.match(html, /缺少失败提示/);

  const mergeButtons = [
    ...html.matchAll(
      /<button[^>]*class="dtree-chip-btn is-primary"[^>]*>[\s\S]*?<\/button>/g,
    ),
  ].map((m) => m[0]);
  assert.equal(mergeButtons.length, 2);
  assert.equal(
    mergeButtons[0].includes('disabled'),
    false,
    'passed review enables inline merge',
  );
  assert.equal(
    mergeButtons[1].includes('disabled'),
    true,
    'changes_requested blocks inline merge',
  );

  const previewHtml = renderToStaticMarkup(
    createElement(DelegationTreeCard, {
      parentTask: leadTask,
      childrenTasks: children,
      agentsById,
      byId,
      preview: true,
      onOpenTask() {},
      onSelectAgent() {},
      onInspectDiff() {},
      onMergeWorktree() {},
      onRollbackMerge() {},
    }),
  );
  assert.doesNotMatch(previewHtml, /合并到主目录|撤销合并|查看变更/);
  assert.match(previewHtml, /依赖 小陈/);
  assert.match(previewHtml, /报告/);
});

test('task lineage model builds full clickable chain and merges server lineage & structured handoff', () => {
  const lead = task('lead-1', {
    agentId: 'lead',
    agentName: '主管',
    routeMode: 'router',
    prompt: '完成多智能体协同重构',
    createdAt: at(1),
  });
  const upstream = task('up-1', {
    agentId: 'be',
    agentName: '周后端',
    routeMode: 'delegated',
    parentTaskId: 'lead-1',
    prompt: '补充任务交接接口字段',
    createdAt: at(2),
    completedAt: at(3),
  });
  const current = task('cur-1', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    parentTaskId: 'lead-1',
    dependsOn: ['up-1', 'older-dep'],
    integratedFrom: ['up-1', 'older-dep'],
    prompt: '渲染任务传递链路',
    handoff: {
      expectedFiles: ['apps/web/src/components/TaskDetailModal.tsx'],
      verifyCommand: 'pnpm --filter @agent-office/web typecheck',
      handoffNotes: '保持深浅色模式样式一致',
    },
    changedFiles: [
      { status: 'M', path: 'apps/web/src/components/TaskDetailModal.tsx' },
    ],
    report: '链路组件已落地',
    review: review('changes_requested', {
      reviewTaskId: 'rev-1',
      reworkTaskId: 'rew-1',
      issues: ['缺少空态处理'],
    }),
    createdAt: at(4),
    completedAt: at(5),
  });
  const downstream = task('down-1', {
    agentId: 'qa',
    agentName: '陈质检',
    routeMode: 'delegated',
    parentTaskId: 'lead-1',
    dependsOn: ['cur-1'],
    prompt: '回归验收链路跳转',
    createdAt: at(6),
  });
  const rev = task('rev-1', {
    agentId: 'qa',
    agentName: '陈质检',
    routeMode: 'delegated',
    reviewOf: 'cur-1',
    prompt: '独立复查',
    createdAt: at(7),
  });
  const rew = task('rew-1', {
    agentId: 'dev',
    agentName: '小陈',
    routeMode: 'delegated',
    reworkOf: 'cur-1',
    prompt: '补齐空态处理',
    createdAt: at(8),
  });

  const serverLineage = {
    parent: {
      id: 'lead-1',
      agentId: 'lead',
      agentName: '主管',
      routeMode: 'router',
      status: 'completed',
      promptPreview: '完成多智能体协同重构',
      createdAt: at(1),
    },
    upstream: [
      {
        id: 'older-dep',
        agentId: 'arch',
        agentName: '顾架构',
        routeMode: 'delegated',
        status: 'completed',
        promptPreview: '输出交接数据结构设计',
        changedFilesCount: 3,
        createdAt: at(0),
      },
    ],
    children: [],
    reviews: [],
  };

  const lineage = buildTaskLineage(
    current,
    [lead, upstream, current, downstream, rev, rew],
    serverLineage,
  );
  assert.equal(lineage.hasLinks, true);
  assert.deepEqual(
    lineage.origins.map((n) => [n.id, n.relation]),
    [['lead-1', 'parent']],
  );
  assert.deepEqual(
    lineage.upstreams.map((n) => [n.id, n.agentName, n.changedFilesCount]),
    [
      ['older-dep', '顾架构', 3],
      ['up-1', '周后端', undefined],
    ],
  );
  assert.deepEqual(
    lineage.followUps.map((n) => [n.id, n.relation]),
    [
      ['down-1', 'dependent'],
      ['rev-1', 'review'],
      ['rew-1', 'rework'],
    ],
  );

  const leadLineage = buildTaskLineage(lead, [
    lead,
    upstream,
    current,
    downstream,
  ]);
  assert.deepEqual(
    leadLineage.followUps.map((n) => n.id),
    ['up-1', 'cur-1', 'down-1'],
  );

  const deps = resolveUpstreamDeps(current, index([upstream, current]));
  assert.deepEqual(
    deps.map((d) => [d.id, d.agentName, d.settled]),
    [
      ['up-1', '周后端', true],
      ['older-dep', '#older-', false],
    ],
  );

  const extracted = extractTaskHandoff(current);
  assert.deepEqual(extracted.expectedFiles, [
    'apps/web/src/components/TaskDetailModal.tsx',
  ]);
  assert.deepEqual(extracted.integratedFrom, ['up-1', 'older-dep']);
  assert.equal(lineage.current.integratedFromCount, 2);
  assert.equal(extracted.changedFiles.length, 1);
  assert.equal(
    extracted.verifyCommand,
    'pnpm --filter @agent-office/web typecheck',
  );
  assert.equal(extracted.handoffNotes, '保持深浅色模式样式一致');
  assert.equal(extracted.reviewIssue, '缺少空态处理');
  assert.equal(
    hasStructuredDeliveryReport({ conclusion: '完成', raw: '完成' }),
    true,
  );
  assert.equal(hasStructuredDeliveryReport({ raw: '仅原文' }), false);
});

test('team presets plan idempotently within seat cap and render in solo-lead empty state & create modal', async () => {
  const validSprites = new Set(CHARACTER_PRESETS.map((p) => p.id));
  for (const preset of TEAM_PRESETS) {
    assert.ok(preset.members.length >= 2);
    for (const member of preset.members) {
      assert.ok(
        validSprites.has(member.sprite),
        `valid sprite: ${member.sprite}`,
      );
      assert.ok(member.instructions.length > 10);
    }
  }

  const soloRoom = {
    id: 'solo',
    name: '单人工作室',
    folderPath: 'E:/demo',
    theme: 'modern',
    leadAgentId: 'lead',
    createdAt: at(0),
    updatedAt: at(0),
    skills: [],
    mcpServers: [],
    agents: [
      {
        id: 'lead',
        name: '林主管',
        title: 'Team Lead',
        roleType: 'lead',
        provider: 'antigravity',
        instructions: '统筹',
        skills: [],
        mcpServers: [],
        avatar: { sprite: 'lead', deskIndex: 0, accentColor: '#3b4252' },
      },
    ],
  };

  const fullstack = TEAM_PRESETS[0];
  const plan = planTeamPreset(soloRoom, fullstack);
  assert.equal(plan.provider, 'antigravity');
  assert.equal(plan.toAdd.length, 3);
  assert.equal(plan.skippedExisting, 0);

  // Deduplicates by existing title and enforces MAX_ROOM_AGENTS capacity.
  const nearlyFull = {
    ...soloRoom,
    agents: [
      ...soloRoom.agents,
      {
        ...soloRoom.agents[0],
        id: 'fe',
        name: '已有前端',
        title: '前端工程师',
        roleType: 'worker',
      },
      ...Array.from({ length: MAX_ROOM_AGENTS - 3 }, (_, idx) => ({
        ...soloRoom.agents[0],
        id: `w-${idx}`,
        name: `专员${idx}`,
        title: `岗位${idx}`,
        roleType: 'worker',
      })),
    ],
  };
  const cappedPlan = planTeamPreset(nearlyFull, fullstack);
  assert.equal(cappedPlan.skippedExisting, 1);
  assert.equal(cappedPlan.toAdd.length, 1);
  assert.equal(cappedPlan.skippedCapacity, 1);

  // Sequential creation reports progress and preserves partial creations on failure.
  const calls = [];
  const progress = [];
  const partial = await applyTeamPreset(
    soloRoom,
    fullstack,
    async (roomId, body) => {
      calls.push({ roomId, body });
      if (calls.length === 2) throw new Error('模拟接口失败');
      return { id: `created-${calls.length}`, ...body };
    },
    (idx, total, name) => progress.push(`${idx}/${total}:${name}`),
  );
  assert.equal(partial.created.length, 1);
  assert.match(partial.failed ?? '', /模拟接口失败/);
  assert.deepEqual(progress, ['1/3:林前端', '2/3:周后端']);

  // Solo Lead empty-state surfaces 1-click team setup; preview hides it.
  const emptyHtml = renderToStaticMarkup(
    createElement(MemberWorkbench, {
      room: soloRoom,
      agent: soloRoom.agents[0],
      tasks: [],
      preview: false,
      terminalActive: false,
      onTerminalChange() {},
      loading: false,
      prompts: [],
      onSelect() {},
      onSettings() {},
      onOffice() {},
      onFeedback() {},
      onOpenTask() {},
      onRefreshRoom: async () => {},
      onAddSpecialist() {},
    }),
  );
  assert.match(emptyHtml, /快速组建团队/);
  assert.match(emptyHtml, /全栈研发小队/);
  assert.match(emptyHtml, /代码审查与架构组/);
  assert.match(emptyHtml, /一键组建 \(\+3人\)/);

  const previewEmptyHtml = renderToStaticMarkup(
    createElement(MemberWorkbench, {
      room: soloRoom,
      agent: soloRoom.agents[0],
      tasks: [],
      preview: true,
      terminalActive: false,
      onTerminalChange() {},
      loading: false,
      prompts: [],
      onSelect() {},
      onSettings() {},
      onOffice() {},
      onFeedback() {},
      onOpenTask() {},
      onRefreshRoom: async () => {},
    }),
  );
  assert.doesNotMatch(previewEmptyHtml, /快速组建团队/);

  const createModalHtml = renderToStaticMarkup(
    createElement(AgentConfigModal, {
      room: soloRoom,
      initialAgentId: null,
      onClose() {},
      onRefreshRoom: async () => {},
    }),
  );
  assert.match(createModalHtml, /快速组建团队/);
  assert.match(createModalHtml, /全栈研发小队/);
});

test('team presets auto-assign distinct worker vs reviewer models from health catalog and keep QA instructions consistent', async () => {
  const fullstack = TEAM_PRESETS.find((p) => p.id === 'fullstack-squad');
  assert.ok(fullstack);
  const qa = fullstack.members.find((m) => m.name === '陈质检');
  assert.ok(qa?.reviewRole);
  assert.match(qa.instructions, /tests\/\*\*/);
  assert.match(qa.instructions, /readOnlyReview/);

  assert.equal(
    normalizeReviewModelKey('openai/GPT-6.2-Astra-high'),
    'gpt-6.2-astra',
  );
  assert.equal(normalizeReviewModelKey('custom:my-model'), undefined);
  assert.equal(normalizeReviewModelKey('auto'), undefined);

  const factoryRoom = {
    id: 'fac',
    name: 'Factory 工作室',
    folderPath: 'E:/demo',
    theme: 'modern',
    leadAgentId: 'lead',
    createdAt: at(0),
    updatedAt: at(0),
    skills: [],
    mcpServers: [],
    agents: [
      {
        id: 'lead',
        name: '主管',
        title: 'Team Lead',
        roleType: 'lead',
        provider: 'factory',
        instructions: '统筹',
        skills: [],
        mcpServers: [],
        avatar: { sprite: 'lead', deskIndex: 0, accentColor: '#3b4252' },
      },
    ],
  };

  const multiModelHealth = {
    ok: true,
    providers: {
      factory: {
        available: true,
        defaultModel: 'claude-sonnet-4-6',
        models: [
          { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
          { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
        ],
      },
      codex: { available: false },
      antigravity: { available: false },
    },
  };

  const multiPlan = planTeamPreset(factoryRoom, fullstack, multiModelHealth);
  assert.equal(multiPlan.crossModelReady, true);
  assert.equal(multiPlan.crossProviderUsed, false);
  const fe = multiPlan.toAdd.find((m) => m.name === '林前端');
  const be = multiPlan.toAdd.find((m) => m.name === '周后端');
  const reviewer = multiPlan.toAdd.find((m) => m.name === '陈质检');
  assert.equal(fe?.model, 'claude-sonnet-4-6');
  assert.equal(be?.model, 'claude-sonnet-4-6');
  assert.equal(reviewer?.model, 'claude-opus-5-5');
  assert.notEqual(
    normalizeReviewModelKey(fe?.model),
    normalizeReviewModelKey(reviewer?.model),
  );

  // applyTeamPreset forwards distinct per-member provider & model to api.addAgent.
  const dispatched = [];
  await applyTeamPreset(
    factoryRoom,
    fullstack,
    async (_roomId, body) => {
      dispatched.push(body);
      return { id: `ag-${dispatched.length}`, ...body };
    },
    undefined,
    multiModelHealth,
  );
  assert.deepEqual(
    dispatched.map((d) => [d.name, d.provider, d.model]),
    [
      ['林前端', 'factory', 'claude-sonnet-4-6'],
      ['周后端', 'factory', 'claude-sonnet-4-6'],
      ['陈质检', 'factory', 'claude-opus-5-5'],
    ],
  );

  // Only reasoning-effort variants of the same model do not count as distinct -> cross-provider fallback.
  const crossProviderHealth = {
    ok: true,
    providers: {
      factory: {
        available: true,
        models: [
          { id: 'gemini-4-carbon-high', label: 'Carbon High' },
          { id: 'gemini-4-carbon-low', label: 'Carbon Low' },
        ],
      },
      codex: {
        available: true,
        models: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }],
      },
      antigravity: { available: false },
    },
  };
  const crossPlan = planTeamPreset(factoryRoom, fullstack, crossProviderHealth);
  assert.equal(crossPlan.crossModelReady, true);
  assert.equal(crossPlan.crossProviderUsed, true);
  assert.equal(crossPlan.toAdd[0].provider, 'factory');
  assert.equal(crossPlan.toAdd[0].model, 'gemini-4-carbon-high');
  assert.equal(crossPlan.toAdd[2].provider, 'codex');
  assert.equal(crossPlan.toAdd[2].model, 'gpt-6.2-astra');

  // Single model across all available CLIs surfaces gentle hint and still sets concrete model.
  const singleModelHealth = {
    ok: true,
    providers: {
      factory: {
        available: true,
        models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }],
      },
      codex: { available: false },
      antigravity: { available: false },
    },
  };
  const singlePlan = planTeamPreset(factoryRoom, fullstack, singleModelHealth);
  assert.equal(singlePlan.crossModelReady, false);
  assert.equal(singlePlan.toAdd[0].model, 'claude-sonnet-4-6');
  assert.match(singlePlan.modelHint ?? '', /仅检测到 1 个可用模型/);

  // UI preview renders auto-assigned models & cross-model badge, or single-model hint.
  const multiHtml = renderToStaticMarkup(
    createElement(AgentConfigModal, {
      room: factoryRoom,
      health: multiModelHealth,
      initialAgentId: null,
      onClose() {},
      onRefreshRoom: async () => {},
    }),
  );
  assert.match(multiHtml, /已自动分配异构复查模型/);
  assert.match(multiHtml, /claude-sonnet-4-6/);
  assert.match(multiHtml, /claude-opus-5-5/);

  const singleHtml = renderToStaticMarkup(
    createElement(AgentConfigModal, {
      room: factoryRoom,
      health: singleModelHealth,
      initialAgentId: null,
      onClose() {},
      onRefreshRoom: async () => {},
    }),
  );
  assert.doesNotMatch(singleHtml, /已自动分配异构复查模型/);
  assert.match(singleHtml, /仅检测到 1 个可用模型/);
});

test('command palette, dock pass-through return, and statusbar policy visibility behave cleanly', () => {
  const leadTask = task('p-1', {
    agentId: 'lead',
    agentName: '主管',
    routeMode: 'router',
    prompt: '上线发布检查',
    createdAt: at(1),
  });
  const waitingTask = task('w-1', {
    status: 'waiting_approval',
    prompt: '删除过期缓存目录',
    createdAt: at(2),
  });
  const callbackTask = task('cb-1', {
    agentId: 'lead',
    agentName: '主管',
    routeMode: 'router',
    parentTaskId: 'p-1',
    prompt: '[团队任务全部回执汇总 (2/2)] 内部文本',
    createdAt: at(3),
  });
  const cpHtml = renderToStaticMarkup(
    createElement(CommandPalette, {
      open: true,
      onClose() {},
      rooms: [{ ...room, folderPath: 'E:/demo' }],
      tasks: [leadTask, waitingTask, callbackTask],
      commands: [],
      onRoom() {},
      onAgent() {},
      onTask() {},
    }),
  );
  assert.match(cpHtml, /待审批/);
  assert.doesNotMatch(cpHtml, /waiting_approval/);
  assert.doesNotMatch(cpHtml, /内部文本/);

  const dockHtml = renderToStaticMarkup(
    createElement(FloatingCommandDock, {
      preview: false,
      isBuildingBroadcast: false,
      visibleRoomsCount: 1,
      selectedRoom: { ...room, approvalPolicy: 'full_access' },
      dockAgent: { ...room.agents[1], provider: 'codex', roleType: 'worker' },
      isPassThrough: true,
      dispatching: false,
      activeWorkerTasks: [],
      tasks: [],
      connection: '实时连接',
      health: null,
      healthFailed: false,
      output: undefined,
      showOutput: false,
      onToggleOutput() {},
      availableQuickPrompts: [],
      onSubmitPrompt() {},
      onSaveQuickPrompt() {},
      onResetDockSession() {},
      onOpenAgentConfig() {},
      onOpenTaskDetail() {},
      onOpenFeedback() {},
      onOpenWorkflows() {},
      onStopAgent() {},
      onReturnToLead() {},
      approvalPolicy: 'full_access',
      onChangeApprovalPolicy() {},
    }),
  );
  assert.match(dockHtml, /返回主管/);
  assert.match(dockHtml, /完全访问权限/);

  const headerHtml = renderToStaticMarkup(
    createElement(StudioHeader, {
      view: 'workbench',
      connection: '实时连接',
      folderPath: 'E:/demo',
      approvalPolicy: 'ask',
      leftCollapsed: false,
      onToggleLeft() {},
      onViewChange() {},
      health: null,
      healthFailed: false,
      onRefreshHealth: async () => true,
      tasks: [],
      pendingApprovalCount: 0,
      onOpenApprovals() {},
      preview: false,
      onTogglePreview() {},
      canOpenLibrary: true,
      onOpenLibrary() {},
      isLanClient: false,
      lanStatus: null,
      onOpenLanModal() {},
      onEnterMobileView() {},
      rightCollapsed: false,
      onToggleRight() {},
    }),
  );
  assert.match(headerHtml, /status-policy-chip is-ask/);
  assert.match(headerHtml, /请求批准/);
});
