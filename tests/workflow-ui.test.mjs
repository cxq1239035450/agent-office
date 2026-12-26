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
const server = await createServer({
  root: fileURLToPath(new URL('../apps/web/', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  esbuild: { jsx: 'automatic' },
  logLevel: 'silent',
});
after(() => server.close());

const { WorkflowRunCard, WorkflowPanel } = await server.ssrLoadModule(
  '/src/components/WorkflowPanel.tsx',
);
const { TaskReviewPanel } = await server.ssrLoadModule(
  '/src/components/TaskReviewPanel.tsx',
);
const { StudioTaskPanel } = await server.ssrLoadModule(
  '/src/components/StudioTaskPanel.tsx',
);
const { CodePreviewModal } = await server.ssrLoadModule(
  '/src/components/CodePreviewModal.tsx',
);
const { FilesLogsTab } = await server.ssrLoadModule(
  '/src/components/FilesLogsTab.tsx',
);
const { ModelSelector } = await server.ssrLoadModule(
  '/src/components/ModelSelector.tsx',
);
const { ReasoningSelector } = await server.ssrLoadModule(
  '/src/components/ReasoningSelector.tsx',
);
const { CreateRoomDialog } = await server.ssrLoadModule(
  '/src/components/CreateRoomDialog.tsx',
);
const { api, setClientSessionToken } =
  await server.ssrLoadModule('/src/api/client.ts');
const render = (component, props) =>
  renderToStaticMarkup(createElement(component, props));
const run = {
  id: 'run/A',
  roomId: 'room/A',
  prompt: '检查导出结果',
  status: 'suspended',
  createdAt: '2026-01-01T12:00:00.000Z',
  updatedAt: '2026-01-01T12:00:00.000Z',
};

test('workflow composer offers lead routing and specialist branches', () => {
  const room = {
    id: run.roomId,
    approvalPolicy: 'full_access',
    agents: [
      { id: 'lead', name: '主管', title: '主管', roleType: 'lead' },
      { id: 'audit', name: '林工', title: '审核', roleType: 'worker' },
    ],
  };
  const html = render(WorkflowPanel, { room, onOpenTask() {} });
  assert.match(html, /由主管拆单/);
  assert.match(html, /独立站维护/);
  assert.match(html, /多语种翻译/);
  assert.match(html, /value="audit"/);
  assert.doesNotMatch(html, /value="lead"/);
  assert.match(html, /派发前暂停，等待我的审批/);
  assert.match(html, /正在检查 内置工作流 运行时/);
  assert.match(html, /当前工作区权限：完全访问权限/);
  assert.match(html, /workflow-policy-note is-full-access/);
  assert.match(html, /<button[^>]*type="submit"[^>]*disabled/);

  const soloHtml = render(WorkflowPanel, {
    room: {
      id: run.roomId,
      agents: [{ id: 'lead', name: '主管', title: '主管', roleType: 'lead' }],
    },
    onOpenTask() {},
  });
  assert.match(soloHtml, /当前工作区暂无专员/);
  assert.match(soloHtml, /当前工作区权限：帮我批准/);
});

test('files tab exposes approval policy control and loading directory state, and timeline shows upstream deps', () => {
  const upstream = {
    ...branch,
    id: 'up-task',
    agentName: '后端开发',
    prompt: '提供接口字段',
  };
  const downstream = {
    ...branch,
    id: 'down-task',
    agentName: '前端开发',
    dependsOn: ['up-task'],
  };
  const room = {
    id: run.roomId,
    folderPath: 'E:/demo',
    theme: 'modern',
    approvalPolicy: 'ask',
    agents: [],
  };
  const filesHtml = render(FilesLogsTab, {
    room,
    tasks: [upstream, downstream],
    onRefreshTasks() {},
    onRefreshRoom: async () => {},
    onRemoveRoom: async () => {},
    onOpenFilePreview() {},
    onInspectDiff() {},
    onMergeWorktree: async () => {},
  });
  assert.match(filesHtml, /操作批准策略/);
  assert.match(filesHtml, /value="ask" selected/);
  assert.match(filesHtml, /正在读取目录/);
  assert.doesNotMatch(filesHtml, /当前目录为空/);

  const timelineHtml = render(StudioTaskPanel, {
    room,
    tasks: [upstream, downstream],
    loading: false,
    error: '',
    preview: false,
    onRetry() {},
    onTasks() {},
    onAgent() {},
    onOpenTaskDetail() {},
  });
  assert.match(timelineHtml, /依赖 后端开发/);
});

const review = {
  status: 'changes_requested',
  round: 2,
  reviewerName: '校对员',
  reviewerModel: 'other-model',
  issues: ['遗漏占位符 {count}'],
  evidence: ['核对了德语词条'],
  reviewTaskId: 'review-1',
  fingerprint: 'version-1',
  checks: [{ name: '格式检查', status: 'passed', evidence: 'JSON 可解析' }],
};
const branch = {
  id: 'task-1',
  roomId: run.roomId,
  agentId: 'worker',
  agentName: '译员',
  model: 'writer-model',
  status: 'completed',
  worktreePath: 'checkout',
  worktreeBranch: 'feature/translation',
  prompt: '翻译结算页',
  createdAt: run.createdAt,
  review,
};
function taskAt(status) {
  return {
    ...branch,
    review: status && {
      ...review,
      status,
      issues: status === 'passed' ? [] : review.issues,
    },
  };
}

test('review report separates checks from verdict and offers only applicable next actions', () => {
  const report = (status) =>
    render(TaskReviewPanel, {
      task: taskAt(status),
      busy: false,
      onReview() {},
      onRework() {},
      onOpen() {},
    });
  const rejected = report('changes_requested');
  assert.match(rejected, /第 2 轮 · 需要返工/);
  assert.match(rejected, /译员 · writer-model/);
  assert.match(rejected, /校对员 · other-model/);
  assert.match(rejected, /JSON 可解析/);
  assert.match(rejected, /遗漏占位符/);
  assert.match(rejected, /核对了德语词条/);
  assert.match(rejected, /退回原员工返工/);
  assert.match(report(), /发起独立复查/);
  for (const status of ['stale', 'blocked']) {
    assert.match(report(status), /重新复查/);
    assert.doesNotMatch(report(status), /退回原员工返工/);
  }
  for (const status of ['reviewing', 'reworking', 'superseded', 'passed']) {
    assert.doesNotMatch(report(status), /发起独立复查|重新复查|退回原员工返工/);
  }
  const card = render(WorkflowRunCard, {
    run: { ...run, status: 'changes_requested', review, taskId: branch.id },
    onResume() {},
    onOpenTask() {},
  });
  assert.match(card, /第 2 轮 · 需要返工/);
  assert.match(card, /遗漏占位符/);
  assert.match(card, /查看关联任务/);
  assert.doesNotMatch(card, /批准并继续/);
});

test('blocked tasks point to the missing model and only retry when the recorded model is usable', () => {
  const report = (role) =>
    render(TaskReviewPanel, {
      task: {
        ...branch,
        review: {
          ...review,
          status: 'blocked',
          decisionBy: 'user',
          modelSetup: { role, agentId: 'x' },
        },
      },
      busy: false,
      onReview() {},
      onRework() {},
      onOpen() {},
      onConfigure() {},
    });
  assert.match(report('worker'), /设置执行模型/);
  assert.doesNotMatch(report('worker'), /重新复查|退回原员工返工/);
  assert.match(report('reviewer'), /待你处理.*设置复查模型.*重新复查/s);
  const html = render(WorkflowRunCard, {
    run: {
      ...run,
      status: 'changes_requested',
      review: { ...review, decisionBy: 'lead' },
      taskId: branch.id,
    },
    onResume() {},
    onOpenTask() {},
  });
  assert.match(html, /待主管处理/);
});

test('timeline, files and diff gate merging by the exact task and current review', () => {
  const diff = {
    taskId: branch.id,
    files: [{ path: 'de.json', status: 'M' }],
    diffText: '+translation',
  };
  const preview = (task) =>
    render(CodePreviewModal, {
      mode: 'diff',
      title: 'Diff',
      task,
      diff,
      onMerge() {},
      onClose() {},
    });
  const list = {
    room: { id: run.roomId, agents: [] },
    events: [],
    onMergeWorktree() {},
    onOpenTaskDetail() {},
  };
  const mergeButton = (html) => {
    const button = html.match(
      /<button[^>]*>(?:(?!<\/button>)[\s\S])*?合并到主目录/,
    );
    assert.ok(button, 'expected merge action');
    return button[0];
  };
  for (const status of [
    undefined,
    'pending',
    'reviewing',
    'changes_requested',
    'blocked',
    'stale',
    'reworking',
    'superseded',
    'passed',
  ]) {
    const task = taskAt(status);
    const props = { ...list, tasks: [task] };
    for (const html of [
      render(StudioTaskPanel, props),
      render(FilesLogsTab, props),
      preview(task),
    ]) {
      assert.equal(
        mergeButton(html).includes('disabled'),
        status !== 'passed',
        status,
      );
    }
  }
  const passed = taskAt('passed');
  assert.match(
    mergeButton(
      preview({ ...passed, review: { ...passed.review, issues: ['应修复'] } }),
    ),
    /disabled/,
  );
  assert.match(
    mergeButton(
      preview({ ...passed, review: { ...passed.review, evidence: [] } }),
    ),
    /disabled/,
  );
  assert.match(
    mergeButton(
      preview({
        ...passed,
        review: { ...passed.review, checks: [{ status: 'failed' }] },
      }),
    ),
    /disabled/,
  );
  assert.match(
    mergeButton(preview({ ...passed, id: 'other-task' })),
    /disabled/,
  );
  assert.match(
    mergeButton(preview({ ...passed, status: 'failed' })),
    /disabled/,
  );
  assert.match(
    mergeButton(preview({ ...passed, reviewOf: 'another-task' })),
    /disabled/,
  );
  const sample = render(StudioTaskPanel, {
    ...list,
    tasks: [branch],
    preview: true,
  });
  assert.doesNotMatch(sample, /翻译结算页|独立复查|合并到主目录/);
});

test('only suspended runs expose decisions, terminal records retain details and a task link', () => {
  const card = (changes) =>
    render(WorkflowRunCard, {
      run: { ...run, ...changes },
      onResume() {},
      onOpenTask() {},
    });
  assert.match(card({}), /批准并继续/);
  assert.match(card({}), /拒绝<\/button>/);
  assert.match(card({}), /历史记录未注明/);
  assert.match(
    card({ targetName: '导出审核员', workerId: 'reviewer' }),
    /执行人 · 导出审核员/,
  );
  assert.match(card({ workerId: 'reviewer' }), /执行人 · reviewer/);
  assert.match(card({}), /<code>run\/A<\/code>/);
  for (const status of ['running', 'completed', 'failed', 'rejected']) {
    assert.doesNotMatch(card({ status }), /审批意见|批准并继续/);
  }
  const failed = card({
    status: 'failed',
    taskId: 'task-1',
    error: '成员离线',
  });
  assert.match(failed, /成员离线/);
  assert.match(failed, /查看关联任务/);
  assert.match(
    card({ status: 'completed', summary: '已通过检查' }),
    /已通过检查/,
  );
});

test('effort selector retains a saved selection and restricts unknown models to the CLI vocabulary', () => {
  const html = (provider) =>
    render(ReasoningSelector, {
      provider,
      value: 'high',
      model: 'custom',
      onChange() {},
    });
  for (const provider of ['codex', 'antigravity', 'factory']) {
    assert.match(html(provider), /思考程度/);
    assert.match(html(provider), /跟随 CLI 默认/);
    assert.match(html(provider), /value="high" selected/);
  }
  assert.match(html('codex'), /value="ultra"/);
  assert.doesNotMatch(html('antigravity'), /value="ultra"|value="off"/);
  assert.match(html('factory'), /value="off"/);
});

test('Factory selection accepts custom model IDs and follows the CLI default', () => {
  const html = render(ModelSelector, {
    provider: 'factory',
    value: 'custom:reviewer-model-0',
    onChange() {},
  });
  assert.match(html, /跟随 CLI 默认/);
  assert.match(html, /自定义模型 ID/);
  assert.match(html, /value="custom:reviewer-model-0"/);
  assert.doesNotMatch(html, /Agent ID|Mastra Agent/);
});

test('new workspace offers Factory CLI instead of the removed Mastra Agent engine', () => {
  const html = render(CreateRoomDialog, {
    open: true,
    onClose() {},
    onCreated() {},
  });
  assert.match(html, /value="factory">Factory CLI/);
  assert.match(html, /主管思考程度/);
  assert.match(html, /value="codex"/);
  assert.match(html, /value="antigravity"/);
  assert.doesNotMatch(html, /value="mastra"|Mastra Agent/);
});

test('workflow client uses scoped paths, submitted decision and session token', async (t) => {
  const calls = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return Response.json(init.method === 'POST' ? run : [run]);
  });
  setClientSessionToken('test-token');
  assert.deepEqual(await api.listWorkflows(run.roomId), [run]);
  const input = {
    prompt: run.prompt,
    workerId: 'audit',
    requireApproval: true,
  };
  assert.deepEqual(await api.startWorkflow(run.roomId, input), run);
  const decision = { approved: false, comment: '先补验收条件' };
  assert.deepEqual(await api.resumeWorkflow(run.roomId, run.id, decision), run);
  const base = '/api/rooms/room%2FA/workflows';
  assert.deepEqual(
    calls.map((call) => call.url),
    [base, base, base + '/run%2FA/resume'],
  );
  for (const [index, body] of [input, decision].entries()) {
    const { init } = calls[index + 1];
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['X-Agent-Office-Token'], 'test-token');
    assert.deepEqual(JSON.parse(init.body), body);
  }
  fetchMock.mock.mockImplementation(
    async () => new Response('已经处理', { status: 409 }),
  );
  await assert.rejects(
    api.resumeWorkflow(run.roomId, run.id, decision),
    /已经处理/,
  );
  fetchMock.mock.mockImplementation(async () =>
    Response.json(
      { statusCode: 409, message: '请先完成复查' },
      { status: 409 },
    ),
  );
  await assert.rejects(api.reviewTask(run.roomId, branch.id), {
    message: '请先完成复查',
    status: 409,
  });
  fetchMock.mock.mockImplementation(async () =>
    Response.json({ message: ['模型相同', '请选择另一模型'] }, { status: 400 }),
  );
  await assert.rejects(api.reworkTask(run.roomId, branch.id), {
    message: '模型相同；请选择另一模型',
    status: 400,
  });
});

test('workflow availability distinguishes runtime setup, older backends and connection failures', async (t) => {
  const availability = { available: false, reason: '请安装 内置工作流 运行时' };
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/rooms/room%2FA/workflows/availability');
    assert.equal(init.method ?? 'GET', 'GET');
    return Response.json(availability);
  });
  assert.deepEqual(await api.getWorkflowAvailability(run.roomId), availability);
  mock.mock.mockImplementation(async () => Response.json({ available: true }));
  assert.equal((await api.getWorkflowAvailability(run.roomId)).available, true);
  mock.mock.mockImplementation(async () => new Response('', { status: 404 }));
  await assert.rejects(
    api.getWorkflowAvailability(run.roomId),
    /重启更新后的后端/,
  );
  mock.mock.mockImplementation(async () => {
    throw new TypeError('Network failure');
  });
  await assert.rejects(
    api.getWorkflowAvailability(run.roomId),
    /后端服务在线后重试/,
  );
  mock.mock.mockImplementation(async () => Response.json({}));
  await assert.rejects(
    api.getWorkflowAvailability(run.roomId),
    /检查 内置工作流/,
  );
});
