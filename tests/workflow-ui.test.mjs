import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from '../apps/web/node_modules/vite/dist/node/index.js';

const webRequire = createRequire(new URL('../apps/web/package.json', import.meta.url));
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

const { WorkflowRunCard, WorkflowPanel } = await server.ssrLoadModule('/src/components/WorkflowPanel.tsx');
const { ModelSelector } = await server.ssrLoadModule('/src/components/ModelSelector.tsx');
const { CreateRoomDialog } = await server.ssrLoadModule('/src/components/CreateRoomDialog.tsx');
const { api, setClientSessionToken } = await server.ssrLoadModule('/src/api/client.ts');
const render = (component, props) => renderToStaticMarkup(createElement(component, props));
const run = {
  id: 'run/A', roomId: 'room/A', prompt: '检查导出结果', status: 'suspended',
  createdAt: '2026-01-01T12:00:00.000Z', updatedAt: '2026-01-01T12:00:00.000Z',
};

test('workflow composer offers lead routing and specialist branches', () => {
  const room = {
    id: run.roomId,
    agents: [
      { id: 'lead', name: '主管', title: '主管', roleType: 'lead' },
      { id: 'audit', name: '林工', title: '审核', roleType: 'worker' },
    ],
  };
  const html = render(WorkflowPanel, { room, onOpenTask() {} });
  assert.match(html, /由主管拆单/);
  assert.match(html, /value="audit"/);
  assert.doesNotMatch(html, /value="lead"/);
  assert.match(html, /派发前暂停，等待我的审批/);
  assert.match(html, /正在检查 内置工作流 运行时/);
  assert.match(html, /<button[^>]*type="submit"[^>]*disabled/);
});

test('only suspended runs expose decisions, terminal records retain details and a task link', () => {
  const card = (changes) => render(WorkflowRunCard, { run: { ...run, ...changes }, onResume() {}, onOpenTask() {} });
  assert.match(card({}), /批准并继续/);
  assert.match(card({}), /拒绝<\/button>/);
  assert.match(card({}), /历史记录未注明/);
  assert.match(card({ targetName: '导出审核员', workerId: 'reviewer' }), /执行人 · 导出审核员/);
  assert.match(card({ workerId: 'reviewer' }), /执行人 · reviewer/);
  assert.match(card({}), /<code>run\/A<\/code>/);
  for (const status of ['running', 'completed', 'failed', 'rejected']) {
    assert.doesNotMatch(card({ status }), /审批意见|批准并继续/);
  }
  const failed = card({ status: 'failed', taskId: 'task-1', error: '成员离线' });
  assert.match(failed, /成员离线/);
  assert.match(failed, /查看关联任务/);
  assert.match(card({ status: 'completed', summary: '已通过检查' }), /已通过检查/);
});

test('Factory selection accepts custom model IDs and follows the CLI default', () => {
  const html = render(ModelSelector, { provider: 'factory', value: 'custom:reviewer-model-0', onChange() {} });
  assert.match(html, /跟随 CLI 默认/);
  assert.match(html, /自定义模型 ID/);
  assert.match(html, /value="custom:reviewer-model-0"/);
  assert.doesNotMatch(html, /Agent ID|Mastra Agent/);
});

test('new workspace offers Factory CLI instead of the removed Mastra Agent engine', () => {
  const html = render(CreateRoomDialog, { open: true, onClose() {}, onCreated() {} });
  assert.match(html, /value="factory">Factory CLI/);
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
  const input = { prompt: run.prompt, workerId: 'audit', requireApproval: true };
  assert.deepEqual(await api.startWorkflow(run.roomId, input), run);
  const decision = { approved: false, comment: '先补验收条件' };
  assert.deepEqual(await api.resumeWorkflow(run.roomId, run.id, decision), run);
  const base = '/api/rooms/room%2FA/workflows';
  assert.deepEqual(calls.map((call) => call.url), [base, base, base + '/run%2FA/resume']);
  for (const [index, body] of [input, decision].entries()) {
    const { init } = calls[index + 1];
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['X-Agent-Office-Token'], 'test-token');
    assert.deepEqual(JSON.parse(init.body), body);
  }
  fetchMock.mock.mockImplementation(async () => new Response('已经处理', { status: 409 }));
  await assert.rejects(api.resumeWorkflow(run.roomId, run.id, decision), /已经处理/);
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
  await assert.rejects(api.getWorkflowAvailability(run.roomId), /重启更新后的后端/);
  mock.mock.mockImplementation(async () => { throw new TypeError('Network failure'); });
  await assert.rejects(api.getWorkflowAvailability(run.roomId), /后端服务在线后重试/);
  mock.mock.mockImplementation(async () => Response.json({}));
  await assert.rejects(api.getWorkflowAvailability(run.roomId), /检查 内置工作流/);
});
