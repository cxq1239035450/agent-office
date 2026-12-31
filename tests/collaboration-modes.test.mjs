import './fixtures/local-only.cjs';
import { desktopCollaborationPrefs } from '../apps/desktop/src/collaboration-prefs.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  COLLABORATION_MODES,
  planCollaboration,
  isCollaborationOptions,
  normalizeCollaborationPrefs,
} from '../packages/shared/dist/index.js';

const require = createRequire(import.meta.url);
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  WatchdogService,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');

function roster(folderPath = '') {
  const profile = (id, title, provider = 'codex') => ({
    id,
    name: title,
    title,
    provider,
    roleType: id === 'lead' ? 'lead' : 'worker',
    instructions: '',
    skills: [],
  });
  return {
    id: 'room',
    folderPath,
    leadAgentId: 'lead',
    agents: [
      profile('lead', '林主管'),
      profile('web', '前端工程师'),
      profile('api', '后端工程师', 'antigravity'),
      profile('doc', '文档专员', 'factory'),
    ],
  };
}

async function until(read) {
  for (let i = 0; i < 400; i++) {
    const result = read();
    if (result) return result;
    await delay(10);
  }
  throw Error('Expected local task transition did not arrive');
}

function fixture(t, { git = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-strategies-'));
  if (git) {
    const run = (...args) => execFileSync('git', args, { cwd: root });
    run('init', '-q');
    run(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture',
    );
  }
  const room = roster(root);
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const runtime = new RuntimeService(
    gateway,
    store,
    new WorktreeService({ syncRoomToDir: async () => {} }),
    new WatchdogService(store, gateway),
    {
      buildPromptContext: async () => ({}),
      extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
        cleanedOutput: output,
        notesAdded: 0,
      }),
      recordApprovalFeedback: async () => {},
    },
  );
  const calls = [],
    stops = [];
  const impl = {
    async respond(req) {
      return {
        success: true,
        output: req.agent.name + ' 已交接 ' + req.prompt.slice(0, 30),
      };
    },
    stop() {},
  };
  const adapter = {
    async runTask(req) {
      calls.push(req);
      return impl.respond(req);
    },
    async stopTask(_room, _agent, id) {
      stops.push(id);
      impl.stop(id);
    },
  };
  for (const p of ['codex', 'antigravity', 'factory'])
    runtime.setAdapter(p, adapter);
  const submit = (mode, settings = {}, prompt = '完成指定任务', extra = {}) =>
    runtime.dispatchTask(room, room.agents[0], {
      routeMode: 'router',
      prompt,
      collaboration: { mode, ...settings },
      ...extra,
    });
  const children = (id) => store.listChildTasks(room.id, id);
  t.after(async () => {
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    assert.ok(root.startsWith(join(tmpdir(), 'agent-office-strategies-')));
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  });
  return { room, runtime, store, calls, stops, impl, submit, children };
}

test('all eight choices are distinct, auto ranks by skills, workload and explicit intent', () => {
  const room = roster();
  const pick = (goal, options = {}, history = []) =>
    planCollaboration(room, goal, { mode: 'auto', ...options }, history);
  assert.equal(COLLABORATION_MODES.length, 8);
  assert.equal(pick('你好').mode, 'solo');
  assert.deepEqual(pick('修复登录页面的 CSS').memberIds, ['web']);
  assert.deepEqual(pick('给后端接口添加鉴权').memberIds, ['api']);
  assert.deepEqual(pick('更新 README').memberIds, ['doc']);
  assert.equal(pick('前端和后端分别完成登录功能').mode, 'hive');
  assert.equal(pick('请主管派发登录需求').mode, 'supervisor');
  assert.deepEqual(pick('先做后端接口，再实现前端页面').memberIds, [
    'api',
    'web',
  ]);
  assert.equal(pick('来一次圆桌讨论').mode, 'roundtable');
  assert.equal(pick('多方案择优').mode, 'arena');
  assert.equal(pick('给出两套方案对比并择优').memberIds.length, 2);
  assert.equal(pick('对 2 个方案评审').mode, 'arena');
  assert.equal(pick('三套方案对比', { maxMembers: 2 }).memberIds.length, 2);
  assert.equal(pick('讨论三轮如何改进').rounds, 3);
  assert.equal(pick('讨论三轮', { mode: 'roundtable', rounds: 1 }).rounds, 1);
  assert.equal(pick('两位成员一起讨论').memberIds.length, 2);
  assert.equal(pick('自主认领任务').mode, 'swarm');
  assert.equal(pick('自组织并行处理', { singleOnly: true }).mode, 'solo');
  room.agents.push({ ...room.agents[1], id: 'web-other' });
  assert.deepEqual(
    pick('布局', {}, [{ agentId: 'web', roomId: 'room', status: 'running' }])
      .memberIds,
    ['web-other'],
  );
  assert.deepEqual(
    pick('布局', {}, [
      { agentId: 'web-other', roomId: 'room', status: 'completed' },
    ]).memberIds,
    ['web-other'],
  );
  room.agents = room.agents.slice(0, 2);
  assert.equal(pick('圆桌').mode, 'solo');
  assert.throws(() => pick('圆桌', { mode: 'roundtable' }), /两位/);
});

test('bad settings and nested or cross-room dispatches fail before any assignment', async (t) => {
  const f = fixture(t);
  for (const opts of [
    { mode: 'nope' },
    { mode: 'auto', rounds: 10 },
    { mode: 'swarm', memberIds: ['web', 'web'] },
    { mode: 'hive', timeoutMinutes: 1 },
    {
      mode: 'pipeline',
      stages: [{ agentId: 'web', instruction: 'long'.repeat(200) }],
    },
    { mode: 'solo', roleType: 'lead' },
    { mode: 'auto', checkpoint: 'true' },
    { mode: 'arena', winnerTaskId: 'x' },
  ]) {
    assert.equal(isCollaborationOptions(opts), false);
    await assert.rejects(f.submit(opts.mode, opts), /无效/);
  }
  for (const opts of [
    { memberIds: ['web', 'foreign'] },
    { memberIds: ['web', 'lead'] },
    { memberIds: ['web'] },
  ]) {
    await assert.rejects(f.submit('hive', opts), /工作区|两位/);
  }
  await assert.rejects(f.submit('auto', {}, 'task', { hive: true }), /新目标/);
  await assert.rejects(f.submit('pipeline', { resumeFrom: 'missing' }), /继续/);
  await assert.rejects(
    f.runtime.dispatchTask(f.room, f.room.agents[1], {
      prompt: 'x',
      collaboration: { mode: 'auto' },
    }),
    /主管/,
  );
  await assert.rejects(
    f.submit('arena', {}, 'task', { parentTaskId: 'foreign' }),
    /新目标/,
  );
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.listRoomTasks('room').length, 0);
});

test('auto routes to one worker and preserves a root in the original conversation; manual solo cannot delegate', async (t) => {
  const f = fixture(t);
  const { task } = await f.submit('auto', {}, '修复登录界面 CSS');
  assert.equal(task.status, 'completed', task.error);
  assert.deepEqual(
    f.calls.map((c) => c.agent.id),
    ['web'],
  );
  assert.equal(task.agentId, 'lead');
  assert.match(task.summary, /前端/);
  assert.equal(f.children(task.id)[0].parentTaskId, task.id);
  assert.equal(
    f.runtime.getDeliverySummary('room', task.id).collaboration.mode,
    'solo',
  );
  const manual = await f.submit('solo', { memberIds: ['doc'] }, '并行处理 API');
  assert.deepEqual(manual.task.collaboration.memberIds, ['doc']);
  assert.equal(f.calls.length, 2);
  const self = await f.submit('solo', { memberIds: ['lead'] });
  assert.equal(self.task.status, 'completed', self.task.error);
  assert.equal(f.calls.at(-1).agent.roleType, 'worker');
  assert.equal(f.children(self.task.id).length, 0);
  const normal = await f.submit('supervisor');
  assert.equal(normal.task.collaboration.mode, 'supervisor');
  assert.equal(f.calls.at(-1).agent.roleType, 'lead');
});

test('hive starts two workers on different branches, synthesizes once and keeps the resolved mode on disk', async (t) => {
  const f = fixture(t, { git: true });
  let current = 0,
    high = 0;
  f.impl.respond = async (req) => {
    if (req.agent.id === 'lead')
      return { success: true, output: '汇总了两份结果' };
    current++;
    high = Math.max(current, high);
    await until(() => high === 2);
    current--;
    return { success: true, output: '独立检查完成' };
  };
  const { task } = await f.submit(
    'hive',
    { memberIds: ['web', 'api'] },
    '前端修复样式；后端修复接口',
  );
  assert.equal(task.status, 'completed', task.error);
  assert.equal(high, 2);
  assert.notEqual(f.calls[0].workingDir, f.calls[1].workingDir);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].readOnlyReview, true);
  assert.match(f.calls[2].prompt, /独立检查完成/);
  assert.equal(f.store.getTask(task.id).collaboration.mode, 'hive');
  const result = f.runtime.getDeliverySummary('room', task.id);
  assert.deepEqual([result.total, result.settled, result.hive], [2, 2, true]);
  assert.equal(result.assignments[0].step.kind, 'assignment');
});

test('pipeline respects order, carries upstream reports, stops on failure and resumes at the failed stage', async (t) => {
  const f = fixture(t);
  let fail = true;
  f.impl.respond = async (req) =>
    req.agent.id === 'web' && fail
      ? { success: false, output: '', error: 'build failed' }
      : { success: true, output: '上游交付 ' + req.agent.id };
  const { task } = await f.submit('pipeline', {
    memberIds: ['api', 'web', 'doc'],
    stages: [{ agentId: 'api', instruction: '整理接口字段' }],
  });
  assert.equal(task.status, 'failed');
  assert.deepEqual(
    f.calls.map((c) => c.agent.id),
    ['api', 'web'],
  );
  assert.equal(f.calls[0].prompt, '整理接口字段');
  assert.match(f.calls[1].teamBrief, /上游交付 api/);
  const children = f.children(task.id);
  assert.deepEqual(children[1].dependsOn, [children[0].id]);
  await assert.rejects(
    f.submit('pipeline', { resumeFrom: task.id }, '改了目标'),
    /继续/,
  );
  fail = false;
  const result = await f.submit('pipeline', { resumeFrom: task.id });
  assert.equal(result.task.status, 'completed', result.task.error);
  // The lead closes a multi-stage pipeline with one read-only summary.
  assert.deepEqual(
    f.calls.map((c) => c.agent.id),
    ['api', 'web', 'web', 'doc', 'lead'],
  );
  assert.equal(f.calls.at(-1).readOnlyReview, true);
  assert.equal(result.task.collaboration.board[0].source, '已复用');
  assert.equal(
    f.runtime.getDeliverySummary('room', result.task.id).collaboration.pipeline,
    undefined,
  );
});

test('a pipeline of several stages closes with the lead summary and keeps accepted stages when it fails', async (t) => {
  const f = fixture(t);
  f.impl.respond = async (req) => ({
    success: true,
    output:
      req.agent.id === 'lead'
        ? '主管汇总：两步均已完成'
        : '阶段结论 ' + req.agent.id,
  });
  const done = await f.submit('pipeline', { memberIds: ['api', 'doc'] });
  assert.equal(done.task.status, 'completed', done.task.error);
  const summary = f.calls.at(-1);
  assert.equal(summary.agent.id, 'lead');
  assert.equal(summary.readOnlyReview, true);
  assert.match(summary.prompt, /阶段结论 api/);
  assert.match(summary.prompt, /阶段结论 doc/);
  assert.match(done.task.report, /^主管汇总：两步均已完成/);
  assert.match(done.task.report, /流水线已完成 2\/2 步/);

  // One stage has nothing to combine, so it reports for itself.
  const before = f.calls.length;
  const single = await f.submit('pipeline', {
    memberIds: ['api', 'doc'],
    stages: [{ agentId: 'doc', when: 'changes' }],
  });
  assert.equal(single.task.status, 'completed', single.task.error);
  assert.match(single.task.report, /流水线已完成 1\/2 步/);
  assert.deepEqual(
    f.calls.slice(before).map((c) => c.agent.id),
    ['api'],
  );

  f.impl.respond = async (req) =>
    req.agent.id === 'lead'
      ? { success: false, output: '', error: 'summary engine down' }
      : { success: true, output: '阶段结论 ' + req.agent.id };
  const kept = await f.submit('pipeline', { memberIds: ['api', 'doc'] });
  assert.equal(kept.task.status, 'completed', kept.task.error);
  assert.match(kept.task.report, /^阶段结论 doc/);
  assert.match(kept.task.report, /主管汇总未完成（summary engine down）/);
  assert.match(kept.task.report, /流水线已完成 2\/2 步/);
});

test('pipeline skips optional stages, retries a clean failure only once, and requires explicit approval', async (t) => {
  const f = fixture(t);
  f.impl.respond = async (req) =>
    f.calls.length === 1
      ? { success: false, output: '', error: 'crashed' }
      : { success: true, output: 'finished ' + req.agent.id };
  const job = f.submit('pipeline', {
    memberIds: ['api', 'web', 'doc'],
    checkpoint: true,
    onFailure: 'retry',
    stages: [{ agentId: 'web', when: 'changes' }],
  });
  const pending = await until(() => f.store.listPendingApprovals()[0]);
  assert.equal(f.calls.length, 2);
  f.runtime.resolveApproval(f.room, pending.id, 'approved', '注意变更日志');
  const { task } = await job;
  assert.equal(task.status, 'completed', task.error);
  assert.equal(task.collaboration.board[1].status, 'skipped');
  assert.deepEqual(
    f.calls.map((c) => c.agent.id),
    ['api', 'api', 'doc', 'lead'],
  );
  assert.match(f.calls[2].mandate, /注意变更日志/);
  const stop = f.submit('pipeline', {
    memberIds: ['api', 'web'],
    checkpoint: true,
  });
  const reject = await until(() => f.store.listPendingApprovals()[0]);
  f.runtime.resolveApproval(f.room, reject.id, 'rejected', '停止');
  assert.equal((await stop).task.status, 'failed');
  assert.equal(f.calls.at(-1).agent.id, 'api');
});

test('roundtable genuinely exchanges prior comments with no workspace mutation or session inheritance', async (t) => {
  const f = fixture(t);
  const { task } = await f.submit('roundtable', {
    memberIds: ['web', 'api'],
    rounds: 2,
  });
  assert.equal(task.status, 'completed', task.error);
  assert.equal(f.calls.length, 5);
  assert.ok(
    f.calls.every((r) => r.readOnlyReview && !r.sessionId && !r.teamBrief),
  );
  assert.doesNotMatch(f.calls[0].mandate, /上一轮发言/);
  assert.match(f.calls[2].mandate, /上一轮发言/);
  assert.match(f.calls[2].mandate, /后端工程师 已交接/);
  assert.match(f.calls[4].prompt, /第 2 轮/);
  assert.deepEqual(
    f
      .children(task.id)
      .map((t) => t.collaboration.step.round)
      .sort(),
    [1, 1, 2, 2],
  );
  assert.ok(!f.store.getAgentSession('room', 'web'));
});

test('arena hides sibling answers, validates the judge and never promotes a made-up winner', async (t) => {
  const f = fixture(t);
  let key = 'B';
  f.impl.respond = async (req) => ({
    success: true,
    output:
      req.agent.id === 'lead'
        ? `说明\n<office-choice>{"winner":"${key}","reason":"符合目标"}</office-choice>`
        : '方案内容' + req.agent.id,
  });
  const settings = { memberIds: ['web', 'api'] };
  const { task } = await f.submit('arena', settings);
  assert.equal(task.status, 'completed', task.error);
  assert.ok(f.calls.every((c) => c.readOnlyReview));
  assert.ok(!f.calls[0].teamBrief);
  assert.doesNotMatch(f.calls[1].mandate, /方案内容web/);
  assert.match(f.calls.at(-1).prompt, /方案内容web/);
  assert.equal(f.store.getTask(task.collaboration.winnerTaskId).agentId, 'api');
  assert.match(task.summary, /推荐 B/);
  key = 'Z';
  const invalid = await f.submit('arena', settings);
  assert.equal(invalid.task.status, 'failed');
  assert.equal(invalid.task.collaboration.winnerTaskId, undefined);
});

test('implementation competition requires isolated checkouts and does not start a writer in a shared directory', async (t) => {
  const f = fixture(t);
  const { task } = await f.submit('arena', {
    arenaOutput: 'implementation',
    memberIds: ['web', 'api'],
  });
  assert.equal(task.status, 'failed');
  assert.match(task.error, /独立 Git/);
  assert.equal(f.calls.length, 0);
});

test('swarm accepts independent bids, resolves competing ownership and bounds peer help to one read-only wave', async (t) => {
  const f = fixture(t);
  f.impl.respond = async (r) => ({
    success: true,
    output: r.prompt.includes('认领任务')
      ? '我认领这一项 <office-claim>{"id":1}</office-claim>'
      : r.agent.id === 'web'
        ? '已完成页面。<office-help>{"memberId":"api","question":"字段是什么"}</office-help>'
        : r.prompt.startsWith('协助')
          ? '字段已经核对。<office-help>{"memberId":"web","question":"继续请求"}</office-help>'
          : '已完成',
  });
  const { task } = await f.submit(
    'swarm',
    { memberIds: ['web', 'api'] },
    '界面布局；接口响应',
  );
  assert.equal(task.status, 'completed', task.error);
  const board = task.collaboration.board;
  assert.equal(board.length, 3);
  assert.ok(board.every((c) => c.status === 'done'));
  assert.equal(board[0].source, '主动认领');
  assert.equal(board[1].memberId, 'api');
  assert.equal(board[2].memberId, 'api');
  assert.equal(f.calls.filter((c) => c.prompt.startsWith('协助')).length, 1);
  assert.ok(f.calls.find((c) => c.prompt.startsWith('协助')).readOnlyReview);
});

test('cancelling a parent stops only its running and queued members and never starts another round', async (t) => {
  const f = fixture(t);
  const running = new Map();
  f.impl.respond = (req) =>
    new Promise((resolve) => running.set(req.taskId, resolve));
  f.impl.stop = (id) =>
    running.get(id)?.({ success: false, output: '', error: 'stopped' });
  const first = await f.submit(
    'roundtable',
    { memberIds: ['web', 'api'], rounds: 3 },
    '讨论',
    { async: true },
  );
  await until(() => running.size === 2);
  const queued = await f.submit('solo', { memberIds: ['doc'] }, '下一项', {
    async: true,
  });
  assert.equal(queued.task.status, 'queued');
  await f.runtime.stopAgentTask('codex', 'room', 'lead', first.task.id);
  await until(() =>
    f.children(first.task.id).every((t) => t.status === 'cancelled'),
  );
  await until(() => f.calls.some((c) => c.agent.id === 'doc'));
  assert.equal(f.store.getTask(first.task.id).status, 'cancelled');
  assert.equal(f.calls.length, 3);
  assert.ok(!f.stops.includes(f.calls[2].taskId));
  running.get(f.calls[2].taskId)({ success: true, output: '已完成' });
  await until(() => f.store.getTask(queued.task.id)?.status === 'completed');
});
test('device preferences do not persist a resume, unrecognized modes or agent capabilities', () => {
  const raw = {
    a: {
      mode: 'hive',
      settings: {
        hive: { mode: 'hive', memberIds: ['api', 'web'] },
        pipeline: { mode: 'pipeline', resumeFrom: 'x' },
      },
    },
    b: { mode: 'solo', settings: { solo: { mode: 'auto' } } },
    c: { mode: 'debug', settings: { debug: { mode: 'debug' } } },
    d: { mode: 'auto', settings: { auto: { mode: 'auto', grant: 'all' } } },
  };
  const valid = normalizeCollaborationPrefs(raw);
  assert.deepEqual(Object.keys(valid), ['a']);
  assert.deepEqual(valid.a.settings, { hive: raw.a.settings.hive });
});

test('read-only limits follow manual stages and automatic solo without hijacking a direct session', async (t) => {
  const f = fixture(t, { git: true });
  f.store.upsertAgentSession({
    roomId: 'room',
    agentId: 'web',
    sessionId: 'personal',
    lastSummary: 'personal draft',
    updatedAt: new Date().toISOString(),
  });
  const a = await f.submit('auto', {}, '只分析登录页面的 CSS，禁止修改代码。');
  assert.equal(a.task.collaboration.readOnly, true);
  assert.equal(f.calls[0].readOnlyReview, true);
  assert.equal(f.calls[0].sessionId, undefined);
  assert.equal(f.calls[0].workingDir, f.room.folderPath);
  const b = await f.submit(
    'pipeline',
    { memberIds: ['web', 'api'] },
    '只读，按顺序整理结果',
  );
  assert.equal(b.task.status, 'completed', b.task.error);
  assert.ok(f.calls.every((r) => r.readOnlyReview));
  assert.match(
    f.calls.findLast((c) => c.agent.id === 'api').mandate,
    /上一步只读结论：前端工程师/,
  );
  await assert.rejects(
    f.submit('arena', { arenaOutput: 'implementation' }, '不要修改项目'),
    /只读/,
  );
  await f.submit('solo', { memberIds: ['web'] }, '实现前端入口');
  assert.equal(f.calls.at(-1).readOnlyReview, false);
  assert.equal(f.store.getAgentSession('room', 'web').sessionId, 'personal');
});

test('only one simultaneous resume can acquire a failed pipeline', async (t) => {
  const f = fixture(t);
  f.impl.respond = async () => ({
    success: false,
    error: 'temporary',
    output: '',
  });
  const { task } = await f.submit('pipeline', { memberIds: ['api', 'doc'] });
  assert.equal(task.status, 'failed');
  let release;
  f.impl.respond = async () => {
    if (!release)
      await new Promise((resolve) => {
        release = resolve;
      });
    return { success: true, output: 'finished' };
  };
  const launch = () =>
    f.submit('pipeline', { resumeFrom: task.id }, task.prompt, { async: true });
  const attempts = await Promise.allSettled([launch(), launch()]);
  const failed = attempts.filter((a) => a.status === 'rejected');
  assert.equal(failed.length, 1);
  assert.match(failed[0].reason.message, /已在继续/);
  await until(() => release);
  release();
  const next = attempts.find((a) => a.status === 'fulfilled').value.task;
  await until(() => f.store.getTask(next.id)?.status === 'completed');
  assert.equal(f.children(next.id).length, 2);
});

test('swarm reads a bounded claim at the end of long replies and hides protocol text in receipts', async (t) => {
  const f = fixture(t);
  f.impl.respond = async (req) => ({
    success: true,
    output: req.prompt.startsWith('认领')
      ? '理由'.repeat(2400) +
        '<office-claim>{"id":' +
        (req.agent.id === 'web' ? 2 : 1) +
        '}</office-claim>'
      : '成员建议',
  });
  const { task } = await f.submit(
    'swarm',
    { memberIds: ['web', 'api'] },
    '任务一；任务二',
  );
  assert.equal(task.status, 'completed', task.error);
  assert.deepEqual(
    task.collaboration.board.map((t) => t.memberId),
    ['api', 'web'],
  );
  for (const row of f.children(task.id)) {
    assert.doesNotMatch(row.summary + (row.report ?? ''), /office-claim/);
  }
});

test('arena records a human override while proposals and judgment stay non-writing', async (t) => {
  const f = fixture(t);
  f.impl.respond = async (req) => ({
    success: true,
    output:
      req.agent.id === 'lead'
        ? '<office-choice>{"winner":"A","reason":"评审"}</office-choice>'
        : '建议内容',
  });
  const job = f.submit('arena', {
    memberIds: ['web', 'api'],
    checkpoint: true,
  });
  const approval = await until(() => f.store.listPendingApprovals()[0]);
  assert.match(approval.question, /评审建议 A/);
  f.runtime.resolveApproval(f.room, approval.id, 'approved', 'b');
  const { task } = await job;
  assert.equal(task.status, 'completed', task.error);
  assert.equal(f.store.getTask(task.collaboration.winnerTaskId).agentId, 'api');
  assert.ok(f.calls.every((c) => c.readOnlyReview));
});

test('stopping a parent waiting on an approval releases its children and closes the request', async (t) => {
  const f = fixture(t);
  const { task } = await f.submit(
    'pipeline',
    { memberIds: ['web', 'api'], checkpoint: true },
    '交接',
    { async: true },
  );
  await until(() => f.store.listPendingApprovals().length === 1);
  await f.runtime.stopAgentTask('codex', 'room', 'lead', task.id);
  assert.equal(f.store.listPendingApprovals().length, 0);
  assert.equal(f.store.getTask(task.id).status, 'cancelled');
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.listActiveTasks().length, 0);
});
function withIndependentReviewer(f) {
  f.room.agents[1].model = 'model-one';
  f.room.agents[2].model = 'model-two';
  f.room.agents[3].model = 'model-check';
  f.room.agents[3].title = '测试审查员';
}

const verified =
  '<office-review>{"verdict":"passed","issues":[],"evidence":["核对了工作树内的候选文件"]}</office-review>';

test('isolated implementation candidates require distinct reviews and never alter the main checkout', async (t) => {
  const f = fixture(t, { git: true });
  withIndependentReviewer(f);
  f.impl.respond = async (req) => {
    if (req.agent.id === 'doc') return { success: true, output: verified };
    if (req.agent.id === 'lead')
      return {
        success: true,
        output:
          '<office-choice>{"winner":"A","reason":"结果更清楚"}</office-choice>',
      };
    assert.notEqual(req.workingDir, f.room.folderPath);
    writeFileSync(join(req.workingDir, 'candidate.txt'), req.agent.id);
    return { success: true, output: '我的候选已经写入 candidate.txt' };
  };
  const { task } = await f.submit('arena', {
    memberIds: ['api', 'web'],
    arenaOutput: 'implementation',
  });
  assert.equal(task.status, 'completed', task.error + ' ' + task.report);
  assert.equal(
    f.calls.filter((c) => c.agent.id === 'doc' && c.readOnlyReview).length,
    2,
  );
  const winners = f
    .children(task.id)
    .filter((t) => t.collaboration?.step?.kind === 'candidate');
  assert.equal(winners.length, 2);
  assert.notEqual(winners[0].worktreePath, winners[1].worktreePath);
  assert.ok(
    winners.every((row) => row.review.status === 'passed' && !row.mergedAt),
  );
  const best = f.store.getTask(task.collaboration.winnerTaskId);
  assert.equal(
    readFileSync(join(best.worktreePath, 'candidate.txt'), 'utf8'),
    'api',
  );
  assert.equal(existsSync(join(f.room.folderPath, 'candidate.txt')), false);
});

test('empty code candidates cannot consume a judging call or be presented as a winning implementation', async (t) => {
  const f = fixture(t, { git: true });
  const { task } = await f.submit('arena', {
    memberIds: ['api', 'web'],
    arenaOutput: 'implementation',
  });
  assert.equal(task.status, 'failed');
  assert.match(task.error, /实际文件变更/);
  assert.equal(task.collaboration.winnerTaskId, undefined);
  assert.equal(f.calls.length, 2);
});

test('continuing a pipeline checks the reviewed version before reusing a changed checkout', async (t) => {
  const f = fixture(t, { git: true });
  withIndependentReviewer(f);
  f.impl.respond = async (req) => {
    if (req.agent.id === 'doc') return { success: true, output: verified };
    if (req.agent.id === 'web')
      return { success: false, output: '', error: 'step failed' };
    writeFileSync(join(req.workingDir, 'source.txt'), 'initial');
    return { success: true, output: '已经完成' };
  };
  const first = await f.submit('pipeline', { memberIds: ['api', 'web'] });
  assert.equal(first.task.status, 'failed');
  const source = f.store.getTask(first.task.collaboration.board[0].taskId);
  assert.equal(source.review.status, 'passed', JSON.stringify(source.review));
  writeFileSync(
    join(source.worktreePath, 'source.txt'),
    'changed after review',
  );
  const calls = f.calls.length;
  const next = await f.submit('pipeline', { resumeFrom: first.task.id });
  assert.equal(next.task.status, 'failed');
  assert.match(next.task.error, /工作树已变化/);
  assert.equal(f.calls.length, calls);
});

test('auto respects requested round count during execution, panels and history', async (t) => {
  const f = fixture(t);
  const { task } = await f.submit('auto', {}, '两位专家讨论三轮改进方向');
  assert.equal(task.status, 'completed', task.error);
  assert.equal(task.collaboration.rounds, 3);
  assert.equal(f.children(task.id).length, 6);
  assert.equal(f.calls.length, 7);
  const view = f.runtime.getDeliverySummary(f.room.id, task.id);
  assert.deepEqual(
    view.assignments.map((a) => [a.step.round, a.step.index]),
    [
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
      [3, 1],
      [3, 2],
    ],
  );
});

test('auto and manual work cannot be interrupted by an unrelated room stopping its tasks', async (t) => {
  const f = fixture(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  f.impl.respond = async () => {
    await gate;
    return { success: true, output: '完成' };
  };
  const { task } = await f.submit(
    'hive',
    { memberIds: ['api', 'web'] },
    '只读检查',
    { async: true },
  );
  await until(() => f.calls.length === 2);
  await f.runtime.stopRoomTasks('unrelated');
  assert.equal(f.store.getTask(task.id).status, 'running');
  assert.equal(f.stops.length, 0);
  release();
  await until(() => f.store.getTask(task.id).status === 'completed');
});
test('desktop settings survive an origin change and are read only from the application profile', (t) => {
  const f = fixture(t);
  const dir = f.room.folderPath;
  const storage = desktopCollaborationPrefs(dir);
  assert.equal(storage.read(), null);
  const settings = {
    pipeline: { mode: 'pipeline', memberIds: ['web', 'api'], checkpoint: true },
  };
  assert.ok(
    storage.save({ room: { mode: 'pipeline', settings }, malformed: 42 }),
  );
  const reopened = desktopCollaborationPrefs(dir).read();
  assert.deepEqual(Object.keys(reopened), ['room']);
  assert.deepEqual(reopened.room, { mode: 'pipeline', settings });
  assert.ok(
    storage.save({
      room: { mode: 'auto', settings: { auto: { mode: 'auto' }, ...settings } },
    }),
  );
  assert.equal(desktopCollaborationPrefs(dir).read().room.mode, 'auto');
  assert.equal(existsSync(join(dir, 'collaboration.json.tmp')), false);
  writeFileSync(join(dir, 'collaboration.json'), '{bad json');
  assert.equal(storage.read(), null);
});
