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
const { roleOverview } = await vite.ssrLoadModule(
  '/src/components/roleOverview.ts',
);
const { StudioTaskPanel } = await vite.ssrLoadModule(
  '/src/components/StudioTaskPanel.tsx',
);
const { MemberWorkbench } = await vite.ssrLoadModule(
  '/src/components/MemberWorkbench.tsx',
);
const { getDraftPrompt, setDraftPrompt, appendDraftPrompt } =
  await vite.ssrLoadModule('/src/store/draftStore.ts');

const room = {
  id: 'r',
  leadAgentId: 'lead',
  createdAt: '2026-01-01T00:00:00Z',
  agents: [
    { id: 'lead', name: '主管', roleType: 'lead' },
    { id: 'dev', name: '小陈', title: '前端开发' },
    { id: 'qa', name: '测试人员' },
  ],
};
const task = (id, changes = {}) => ({
  id,
  roomId: room.id,
  agentId: 'dev',
  agentName: '小陈',
  createdAt: '2026-01-01T12:00:00Z',
  status: 'completed',
  routeMode: 'delegated',
  prompt: '修复登录跳转',
  ...changes,
});
const event = (taskId, changes = {}) => ({
  taskId,
  roomId: room.id,
  agentId: 'dev',
  timestamp: '2026-01-01T12:01:00Z',
  status: 'running_cmd',
  bubbleText: '运行登录测试',
  ...changes,
});
const overview = (tasks, events = []) =>
  roleOverview(room, new Map(tasks.map((t) => [t.id, t])), events);
const render = (tasks, changes = {}) =>
  renderToStaticMarkup(
    createElement(StudioTaskPanel, {
      room,
      tasks,
      events: [],
      onOpenTaskDetail() {},
      ...changes,
    }),
  );

test('workbench isolates recent turns by room and member, in chronological order', () => {
  const props = {
    room,
    agent: room.agents[1],
    prompts: [],
    tasks: [
      task('other', { roomId: 'elsewhere', prompt: '另一工作区的任务' }),
      task('qa', { agentId: 'qa', prompt: '另一成员的任务' }),
      task('running', {
        status: 'running',
        createdAt: '2026-01-01T12:05:00Z',
        prompt: '检查测试结果',
      }),
      task('done', { summary: '登录入口已修复' }),
    ],
  };
  const html = renderToStaticMarkup(createElement(MemberWorkbench, props));
  assert.match(html, /修复登录跳转.*登录入口已修复.*检查测试结果.*执行中/s);
  assert.doesNotMatch(html, /另一工作区的任务|另一成员的任务/);
  const sample = renderToStaticMarkup(
    createElement(MemberWorkbench, {
      ...props,
      preview: true,
    }),
  );
  assert.match(sample, /生成首屏/);
  assert.doesNotMatch(sample, /登录入口已修复|查看历史对话|成员设置|任务详情/);
});

test('prompt shortcuts preserve an existing draft', () => {
  setDraftPrompt('请先分析代码');
  appendDraftPrompt('列出风险');
  assert.equal(getDraftPrompt(), '请先分析代码\n列出风险');
  setDraftPrompt('');
  appendDraftPrompt('单条指令');
  assert.equal(getDraftPrompt(), '单条指令');
  setDraftPrompt('');
});

test('each seat shows its own running assignment before queued work, with only the newest matching step', () => {
  const running = task('run', {
    status: 'running',
    parentTaskId: 'supervisor',
  });
  const tasks = [
    task('other', { roomId: 'other', agentId: 'qa' }),
    task('next', { status: 'queued', createdAt: '2026-01-01T12:01:00Z' }),
    running,
    task('supervisor', {
      routeMode: 'router',
      agentId: 'lead',
      summary: '已分配任务',
    }),
  ];
  const events = [
    event('run', { roomId: 'other', bubbleText: '其他工作室' }),
    event('run', { agentId: 'lead', bubbleText: '派发任务' }),
    event('next', { bubbleText: '正在排队' }),
    event(undefined, { bubbleText: '缺少任务 ID' }),
    event('run'),
    event('run', {
      timestamp: '2026-01-01T12:00:32Z',
      bubbleText: '较早的步骤',
    }),
  ];
  const [lead, dev, qa] = overview(tasks, events);
  assert.equal(lead.status, '1 项协作中');
  assert.equal(lead.detail, undefined);
  assert.equal(dev.task.id, running.id);
  assert.equal(dev.queued, 1);
  assert.equal(dev.detail, '运行登录测试');
  assert.equal(qa.status, '近期无任务');
  const html = render(tasks, { events });
  assert.match(html, /另有 1 项排队/);
  assert.match(html, /小陈<small> · 前端开发/);
  assert.doesNotMatch(html, /其他工作室|派发任务|缺少任务 ID|较早的步骤/);
});

test('approval, resume and completion take precedence over stale live messages', () => {
  const approval = event('work', {
    status: 'waiting_approval',
    bubbleText: '确认部署',
  });
  const view = (status, frames) =>
    overview([task('work', { status, summary: '已完成验证' })], frames)[1];
  assert.equal(view('waiting_approval', [approval]).detail, '确认部署');
  assert.equal(view('waiting_approval', [event('work')]).detail, undefined);
  assert.equal(view('running', [approval]).detail, undefined);
  assert.equal(view('completed', [event('work')]).detail, '已完成验证');
  assert.equal(
    view('running', [event('work', { timestamp: room.createdAt })]).detail,
    undefined,
  );
  const [first, second] = ['12:01', '12:02'].map((time) =>
    task(time, { status: 'queued', createdAt: '2026-01-01T' + time + ':00Z' }),
  );
  assert.equal(overview([second, first])[1].task.id, first.id);
});

test('repair, retest and escalation display the original goal and the correct round instead of protocol data', () => {
  const lead = task('lead', { routeMode: 'router', agentId: 'lead' });
  const source = task('original', {
    parentTaskId: lead.id,
    review: {
      status: 'reworking',
      round: 1,
      issues: ['Safari 丢失参数'],
      reviewTaskId: 'qa1',
      reworkTaskId: 'fix',
    },
  });
  const fix = task('fix', {
    status: 'running',
    reworkOf: source.id,
    parentTaskId: source.id,
    prompt: '内部返工指令',
  });
  const qa = task('qa1', {
    agentId: 'qa',
    reviewOf: source.id,
    prompt: '内部复查指令',
    summary: '<office-review>',
  });
  const [, repairing, firstResult] = overview([source, fix, qa]);
  assert.equal(repairing.goal, source.prompt);
  assert.equal(repairing.status, '返工中');
  assert.match(repairing.detail, /Safari/);
  assert.match(firstResult.detail, /需要返工.*Safari/);
  assert.equal(firstResult.status, '已退回小陈修复');

  const superseded = {
    ...source,
    review: { ...source.review, status: 'superseded' },
  };
  const repaired = {
    ...fix,
    status: 'completed',
    createdAt: '2026-01-01T12:02:00Z',
    review: {
      status: 'reviewing',
      reviewerName: '测试人员',
      reviewTaskId: 'qa2',
      round: 2,
      issues: [],
    },
  };
  const retest = { ...qa, id: 'qa2', status: 'running', reviewOf: repaired.id };
  const [supervisor, developer, tester] = overview(
    [lead, superseded, repaired, retest],
    [event('qa2', { agentId: 'qa', bubbleText: '<office-review>{"verdict":' })],
  );
  assert.equal(supervisor.status, '1 项协作中');
  assert.match(developer.status, /测试人员.*复查中/);
  assert.equal(tester.goal, source.prompt);
  assert.equal(tester.status, '复查中');
  assert.doesNotMatch(tester.detail, /office-review|verdict/);
  const failed = {
    ...repaired,
    review: {
      ...repaired.review,
      decisionBy: 'lead',
      status: 'changes_requested',
      issues: ['返回按钮异常'],
    },
  };
  const html = render([
    lead,
    superseded,
    failed,
    { ...retest, status: 'completed' },
  ]);
  assert.match(html, /待主管处理/);
  assert.match(html, /返回按钮异常/);
  assert.doesNotMatch(html, /内部返工指令|内部复查指令|office-review/);
});

test('default overview and timeline have keyboard-accessible task entries and isolate preview, loading and errors', () => {
  const tasks = [task('work', { status: 'running', prompt: '当前真实任务' })];
  const html = render(tasks);
  assert.match(html, /<details class="role-progress" open=""/);
  assert.match(html, /<button type="button" title="查看小陈的任务详情"/);
  assert.match(html, /<button type="button" class="tl-title">当前真实任务/);
  const preview = render(tasks, { preview: true, events: [event('work')] });
  assert.doesNotMatch(
    preview,
    /当前真实任务|运行登录测试|的任务详情|刷新团队任务|合并到主目录/,
  );
  assert.doesNotMatch(render([], { loading: true }), /近期无任务/);
  assert.match(render([], { error: '连接已断开' }), /连接已断开.*重试/);
  assert.match(render([]), /近期无任务/);
});
