import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from '../apps/web/node_modules/vite/dist/node/index.js';
import { StateStoreService } from '../apps/server/dist/store/state-store.service.js';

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

const model = await vite.ssrLoadModule('/src/components/agentFeedbackModel.ts');
const { AgentFeedbackPanel } = await vite.ssrLoadModule(
  '/src/components/AgentFeedbackPanel.tsx',
);

const task = (id, createdAt, extra = {}) => ({
  id,
  roomId: 'room',
  agentId: 'dev',
  agentName: '小开',
  provider: 'codex',
  routeMode: 'pass_through',
  prompt: `指令 ${id}`,
  status: 'completed',
  heartbeatAt: createdAt,
  createdAt,
  ...extra,
});

test('conversations split by CLI session, newest conversation first, turns in chat order', () => {
  const tasks = [
    task('t4', '2026-12-01T10:04:00Z', { sessionId: 'S2' }),
    task('t1', '2026-12-01T10:01:00Z', { sessionId: 'S1' }),
    task('t3', '2026-12-01T10:03:00Z', { sessionId: 'S2' }),
    task('t2', '2026-12-01T10:02:00Z', { sessionId: 'S1' }),
    task('t5', '2026-12-01T10:05:00Z', { status: 'running' }),
    task('t0', '2026-12-01T10:00:00Z', { status: 'failed' }),
  ];
  const groups = model.groupAgentConversations(tasks);
  assert.deepEqual(
    groups.map((g) => g.turns.map((t) => t.id)),
    [['t5'], ['t3', 't4'], ['t1', 't2'], ['t0']],
  );
  assert.equal(groups[1].sessionId, 'S2');
  assert.equal(groups[1].startedAt, '2026-12-01T10:03:00Z');
  assert.equal(groups[1].lastTurnAt, '2026-12-01T10:04:00Z');
  assert.deepEqual(
    tasks.map((t) => t.id),
    ['t4', 't1', 't3', 't2', 't5', 't0'],
    'input order is not mutated',
  );
  assert.deepEqual(model.groupAgentConversations([]), []);
});

test('latest feedback skips in-flight tasks and process messages drop the final reply', () => {
  const tasks = [
    task('done', '2026-12-01T10:00:00Z'),
    task('live', '2026-12-01T10:01:00Z', { status: 'running' }),
  ];
  const { latest, lastFinished } = model.pickLatestFeedback(tasks);
  assert.equal(latest.id, 'live');
  assert.equal(lastFinished.id, 'done');
  assert.equal(
    model.pickLatestFeedback([
      task('q', '2026-12-01T10:00:00Z', { status: 'queued' }),
    ]).lastFinished,
    undefined,
  );
  assert.deepEqual(
    model.intermediateMessages(
      ['先看目录', '先看目录', '  ', '再跑测试', '最终结论', '最终结论'],
      '最终结论',
    ),
    ['先看目录', '再跑测试'],
  );
  assert.deepEqual(
    model
      .mergeTasks(
        [task('a', '1', { status: 'running' })],
        [task('a', '1'), task('b', '2')],
      )
      .map((t) => [t.id, t.status]),
    [
      ['a', 'running'],
      ['b', 'completed'],
    ],
  );
});

test('the active task wins over newer queued turns and the latest reply is picked by finish time', () => {
  const tasks = [
    task('later', '6', { status: 'queued' }),
    task('next', '5', { status: 'queued' }),
    task('doing', '4', { status: 'waiting_approval' }),
    task('cancel', '3', { status: 'cancelled', completedAt: '3' }),
    task('last', '1', { completedAt: '4' }),
  ];
  const current = model.pickLatestFeedback(tasks);
  assert.equal(current.latest.id, 'doing');
  assert.equal(current.lastFinished.id, 'last');
  assert.deepEqual(
    current.queued.map((t) => t.id),
    ['next', 'later'],
  );
  assert.deepEqual(
    current.history.map((t) => t.id),
    ['cancel'],
  );
  const queueOnly = model.pickLatestFeedback(tasks.slice(0, 2));
  assert.equal(queueOnly.latest.id, 'next');
  assert.deepEqual(
    queueOnly.queued.map((t) => t.id),
    ['later'],
  );
  assert.deepEqual(
    model.mergeTasks([], tasks).map((t) => t.id),
    ['cancel', 'last'],
    'stale active history is ignored',
  );
});

function feedback(tasks, state = { status: 'thinking' }) {
  const room = {
    id: 'room',
    leadAgentId: 'lead',
    agents: [
      {
        id: 'lead',
        name: '主管',
        title: '主管',
        roleType: 'lead',
        provider: 'codex',
        avatar: {},
      },
      {
        id: 'dev',
        name: '小开',
        title: '开发',
        roleType: 'worker',
        provider: 'codex',
        avatar: {},
      },
    ],
  };
  return renderToStaticMarkup(
    createElement(AgentFeedbackPanel, {
      room,
      tasks,
      agentStates: { 'room:dev': { roomId: 'room', agentId: 'dev', ...state } },
      selectedAgentId: 'dev',
      onSelectAgent() {},
      onOpenTaskDetail() {},
    }),
  );
}

test('feedback panel puts the latest reply first, shows it only once and folds older conversations', () => {
  const tasks = [
    task('new', '2026-12-01T10:03:00Z', {
      sessionId: 'S2',
      summary: '已修复登录页',
      completedAt: '2026-12-01T10:04:00Z',
    }),
    task('old2', '2026-12-01T10:01:00Z', {
      sessionId: 'S1',
      summary: '第二轮回复',
    }),
    task('old1', '2026-12-01T10:00:00Z', {
      sessionId: 'S1',
      summary: '第一轮回复',
    }),
    task('prior', '2026-11-30T10:00:00Z', {
      sessionId: 'S0',
      summary: '上周的回复',
    }),
    task('other', '2026-12-01T10:05:00Z', {
      agentId: 'lead',
      agentName: '主管',
      summary: '主管的回复',
    }),
    task('elsewhere', '2026-12-01T10:05:00Z', {
      roomId: 'another-room',
      summary: '另一个房间',
    }),
  ];
  const html = feedback(tasks);
  assert.match(html, /aria-pressed="true"[^>]*title="小开 · 处理中"/);
  assert.match(html, /小开 的最新反馈/);
  const latest = html.slice(0, html.indexOf('历史对话'));
  assert.match(latest, /指令 new/);
  assert.match(latest, /已修复登录页/);
  assert.doesNotMatch(latest, /第一轮回复|主管的回复/);
  assert.match(html, /2 段 · 3 轮/);
  assert.match(
    html,
    /<details class="fb-conversation" open=""><summary><span class="fb-conv-title">对话 2<\/span><span class="fb-muted">2 轮/,
  );
  assert.match(
    html,
    /<details class="fb-conversation"><summary><span class="fb-conv-title">对话 1<\/span><span class="fb-muted">1 轮/,
  );
  assert.ok(
    html.indexOf('第一轮回复') < html.indexOf('第二轮回复'),
    'turns read top-down in chat order',
  );
  assert.equal(html.match(/已修复登录页/g)?.length, 1);
  assert.doesNotMatch(html, /主管的回复|另一个房间/);
});

test('feedback shows only the current live step and separates the FIFO queue', () => {
  const tasks = [
    task('pending', '3', { status: 'queued', prompt: '修正导出' }),
    task('running', '1', { status: 'running', prompt: '检查登录' }),
    task('previous', '0', { summary: '上次完成的任务' }),
  ];
  const html = feedback(tasks, {
    taskId: 'running',
    status: 'reading',
    bubbleText: '读取组件',
  });
  assert.match(
    html,
    /检查登录.*读取组件.*后续排队 · 1 项.*修正导出.*上次完成的任务/s,
  );
  assert.doesNotMatch(
    feedback(tasks, {
      taskId: 'previous',
      status: 'writing',
      bubbleText: '旧消息',
    }),
    /旧消息/,
  );
  assert.doesNotMatch(
    feedback(tasks, {
      taskId: 'running',
      agentId: 'other',
      status: 'writing',
      bubbleText: '别人的消息',
    }),
    /别人的消息/,
  );
});

test('feedback uses version-matched review issues and goals, never internal prompts or raw verdicts', () => {
  const original = task('original', '1', {
    agentId: 'author',
    agentName: '小林',
    prompt: '校验邮箱格式',
    review: {
      status: 'reworking',
      reviewTaskId: 'check',
      issues: ['未处理空值'],
    },
  });
  const check = task('check', '2', {
    routeMode: 'delegated',
    reviewOf: 'original',
    prompt: '独立复查当前工作树',
    summary: '<office-review>{"verdict":"changes_requested"}</office-review>',
  });
  const html = feedback([original, check]);
  assert.match(html, /校验邮箱格式/);
  assert.match(html, /需要返工 · 未处理空值/);
  assert.match(html, /已退回小林修复/);
  assert.doesNotMatch(
    html,
    /独立复查当前工作树|office-review|changes_requested|主管派发/,
  );
  const reviewing = feedback([original, { ...check, status: 'running' }], {
    taskId: 'check',
    status: 'thinking',
    bubbleText: '<office-review>{"verdict":"passed"}',
  });
  assert.match(reviewing, /整理复查结论/);
  assert.doesNotMatch(reviewing, /office-review|verdict/);
  const newer = {
    ...original,
    review: { ...original.review, reviewTaskId: 'different' },
  };
  assert.doesNotMatch(
    feedback([newer, check]),
    /未处理空值|已退回小林修复|office-review/,
  );
  const rework = task('new', '3', {
    status: 'running',
    reworkOf: original.id,
    routeMode: 'delegated',
    prompt: '在当前隔离工作树按原始需求修复',
  });
  assert.match(feedback([original, rework]), /返工修复 · 校验邮箱格式/);
  assert.doesNotMatch(feedback([rework]), /当前隔离工作树/);
});

async function storeFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'office-feedback-'));
  const store = new StateStoreService(join(root, 'data'));
  t.after(async () => {
    store.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });
  const rec = {
    id: 'detail',
    roomId: 'room',
    agentId: 'dev',
    agentName: 'Dev',
    provider: 'codex',
    prompt: 'p',
    status: 'running',
    routeMode: 'pass_through',
    createdAt: '2026-12-01T10:00:00Z',
    heartbeatAt: '2026-12-01T10:00:00Z',
  };
  rec.logPath = await store.initTaskSpillLog(root, rec);
  return { root, store, rec };
}

test('router diagnostics stay in the spill log without displacing the answer in conversation', async (t) => {
  const { store, rec } = await storeFixture(t);
  const task = { ...rec, status: 'completed', routeMode: 'router', summary: '两位专员均已回执。' };
  await store.appendTaskSpillLog(rec.logPath, [
    '[开发环境] 正在准备工作树',
    '[Barrier] 主管进入挂起等待状态 (0/2)',
    '[Barrier] 收到完成通知 (2/2)',
    '[项目验证] 检查已完成',
  ].join('\n'), 'stdout');
  assert.equal((await store.extractTaskDetail(task)).fullResponse, task.summary);
  await store.appendTaskSpillLog(rec.logPath, '完整回复\n[Barrier] 结束\n补充结论\n', 'stdout');
  assert.equal((await store.extractTaskDetail(task)).fullResponse, '完整回复\n补充结论');
  await store.appendTaskSpillLog(rec.logPath, msg('final', '真实结论') + '\n', 'stdout');
  await store.appendTaskSpillLog(rec.logPath, '{"type":"error","message":"retrying"}\n', 'stdout');
  const detail = await store.extractTaskDetail(task);
  assert.equal(detail.fullResponse, '真实结论');
  assert.deepEqual(detail.messages, ['真实结论']);
});

const msg = (id, text) =>
  JSON.stringify({
    type: 'item.completed',
    item: { id, type: 'agent_message', text },
  });

test('task detail parses appended log bytes incrementally without losing or duplicating lines', async (t) => {
  const { store, rec } = await storeFixture(t);
  await store.appendTaskSpillLog(
    rec.logPath,
    msg('m1', '先看目录') + '\n',
    'stdout',
  );
  await store.appendTaskSpillLog(
    rec.logPath,
    JSON.stringify({
      type: 'item.started',
      item: { id: 'c1', type: 'command_execution', command: 'pnpm test' },
    }) + '\n',
    'stdout',
  );
  let detail = await store.extractTaskDetail(rec);
  assert.deepEqual(detail.messages, ['先看目录']);
  assert.equal(detail.steps[0].status, 'running');

  await store.appendTaskSpillLog(
    rec.logPath,
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'c1', type: 'command_execution', command: 'pnpm test' },
    }) + '\n',
    'stdout',
  );
  const line = msg('m2', '半行写入');
  await appendFile(rec.logPath, line.slice(0, 20));
  detail = await store.extractTaskDetail(rec);
  assert.deepEqual(
    detail.messages,
    ['先看目录'],
    'a half-written line is not parsed',
  );
  assert.equal(detail.steps[0].status, 'done');
  await appendFile(rec.logPath, line.slice(20));
  detail = await store.extractTaskDetail(rec);
  assert.deepEqual(
    detail.messages,
    ['先看目录', '半行写入'],
    'a complete tail without newline is visible',
  );
  await appendFile(rec.logPath, '\n');
  detail = await store.extractTaskDetail(rec);
  assert.deepEqual(
    detail.messages,
    ['先看目录', '半行写入'],
    'the tail is committed once',
  );

  detail.messages.push('mutated by caller');
  assert.deepEqual((await store.extractTaskDetail(rec)).messages, [
    '先看目录',
    '半行写入',
  ]);

  const big = '中文结论'.repeat(200_000);
  await store.appendTaskSpillLog(rec.logPath, msg('m3', big) + '\n', 'stdout');
  detail = await store.extractTaskDetail(rec);
  assert.equal(
    detail.fullResponse,
    big,
    'multi-byte text spanning read chunks survives intact',
  );
  assert.equal(detail.messages.length, 3);
});

test('task detail reparses a rewritten log and agent history can be filtered', async (t) => {
  const { root, store, rec } = await storeFixture(t);
  await store.appendTaskSpillLog(
    rec.logPath,
    msg('m1', '旧内容'.repeat(50)) + '\n',
    'stdout',
  );
  assert.equal((await store.extractTaskDetail(rec)).messages.length, 1);
  await writeFile(rec.logPath, '--- STREAM ---\n' + msg('n1', '新内容') + '\n');
  assert.deepEqual((await store.extractTaskDetail(rec)).messages, ['新内容']);

  for (const [id, agentId, createdAt] of [
    ['a1', 'dev', '1'],
    ['b1', 'lead', '2'],
    ['a2', 'dev', '3'],
  ]) {
    store.createTask({
      ...rec,
      id,
      agentId,
      createdAt,
      heartbeatAt: createdAt,
      logPath: join(root, `${id}.log`),
    });
  }
  assert.deepEqual(
    store.listRoomTasks('room', 10, 'dev').map((x) => x.id),
    ['a2', 'a1'],
  );
  assert.deepEqual(
    store.listRoomTasks('room', 10).map((x) => x.id),
    ['a2', 'b1', 'a1'],
  );
});
