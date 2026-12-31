import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  StateStoreService,
  SCHEMA_VERSION,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  WatchdogService,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');
const {
  saveDispatch,
} = require('../apps/server/dist/runtime/dispatch-restart.js');

function roster(folderPath, extra = {}) {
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
    ...extra,
  };
}

async function until(read, what = 'local task transition') {
  for (let i = 0; i < 500; i++) {
    const result = read();
    if (result) return result;
    await delay(10);
  }
  throw Error('Expected ' + what + ' did not arrive');
}

/**
 * One mock engine for every provider. A run stays open while `hold(req)` is true, until the test
 * releases it or the runtime stops it, so an asking task can be kept running.
 */
function fixture(t, { git = false, room: extra } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-peer-'));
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
  const room = roster(root, extra);
  const data = join(root, 'data');
  const gateway = { broadcast() {}, invalidate() {} };
  const calls = [],
    stops = [],
    gates = new Map();
  const impl = {
    hold: () => true,
    reply: (req) => ({ success: true, output: req.agent.id + ' 完成' }),
  };
  const adapter = {
    async runTask(req) {
      calls.push(req);
      if (impl.hold(req))
        await new Promise((open) => gates.set(req.taskId, open));
      return impl.reply(req);
    },
    async stopTask(_room, _agent, id) {
      stops.push(id);
      if (id) gates.get(id)?.();
      else for (const open of gates.values()) open();
    },
  };
  const f = { room, root, data, calls, stops, impl };
  f.open = () => {
    f.store = new StateStoreService(data);
    f.runtime = new RuntimeService(
      gateway,
      f.store,
      new WorktreeService({ syncRoomToDir: async () => {} }),
      new WatchdogService(f.store, gateway),
      {
        buildPromptContext: async () => ({}),
        extractAndPersistPostTaskReflection: async (_r, _a, _id, output) => ({
          cleanedOutput: output,
          notesAdded: 0,
        }),
        recordApprovalFeedback: async () => {},
      },
    );
    for (const p of ['codex', 'antigravity', 'factory'])
      f.runtime.setAdapter(p, adapter);
  };
  f.close = async () => {
    for (const open of gates.values()) open();
    await f.runtime.onModuleDestroy();
    f.store.onModuleDestroy();
  };
  f.open();
  const member = (id) => room.agents.find((a) => a.id === id);
  /** Starts a task and returns once its engine run has begun. */
  f.start = async (agentId, dto) => {
    const { task } = await f.runtime.dispatchTask(room, member(agentId), {
      async: true,
      ...dto,
    });
    await until(
      () => calls.some((c) => c.taskId === task.id),
      agentId + ' run',
    );
    return f.store.getTask(task.id);
  };
  /** A task the user gave a specialist without the lead. */
  f.direct = (agentId, prompt = '处理登录页') =>
    f.start(agentId, { routeMode: 'pass_through', prompt });
  f.peer = (kind, from, toAgentId, prompt = '登录接口返回什么字段？', more) =>
    f.runtime.requestPeer(room, {
      kind,
      fromTaskId: from.id,
      fromAgentId: from.agentId,
      toAgentId,
      prompt,
      ...more,
    });
  f.release = (task) => gates.get(task.id)?.();
  const ended = (task) =>
    ['completed', 'failed', 'cancelled'].includes(
      f.store.getTask(task.id)?.status,
    );
  f.settle = (task) =>
    until(
      () => ended(task) && f.store.getTask(task.id),
      'end of ' + task.agentId,
    );
  /** Lets a held run end. Waits for the run to open first, so an early call is not lost. */
  f.finish = async (task) => {
    await until(() => gates.has(task.id) || ended(task), 'run of ' + task.id);
    f.release(task);
    return f.settle(task);
  };
  f.callOf = (task) => calls.find((c) => c.taskId === task.id);
  f.leadCalls = () => calls.filter((c) => c.agent.id === 'lead');
  t.after(async () => {
    await f.close();
    assert.ok(root.startsWith(join(tmpdir(), 'agent-office-peer-')));
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  });
  return f;
}

test('only a running specialist task may ask or hand over, one level deep and twice at most', async (t) => {
  const f = fixture(t, { git: true });
  const lead = await f.start('lead', { routeMode: 'router', prompt: '安排' });
  const web = await f.direct('web');
  const refuse = (promise, pattern) => assert.rejects(promise, pattern);

  await refuse(f.peer('consult', lead, 'web'), /只适用于专员/);
  await refuse(
    f.peer('consult', { id: web.id, agentId: 'api' }, 'doc'),
    /自己正在执行的任务/,
  );
  await refuse(
    f.peer('consult', { id: 'missing', agentId: 'web' }, 'api'),
    /自己正在执行的任务/,
  );
  await refuse(f.peer('consult', web, 'lead'), /只在专员之间/);
  await refuse(f.peer('consult', web, 'web'), /自己/);
  await refuse(f.peer('consult', web, 'nobody'), /没有这位成员/);
  await refuse(f.peer('consult', web, 'api', '   '), /写明/);
  await refuse(f.peer('consult', web, 'api', 'x'.repeat(8001)), /过长/);
  await refuse(f.peer('gossip', web, 'api'), /consult 或 handoff/);
  assert.equal(f.store.listChildTasks('room', web.id).length, 0);

  const first = await f.peer('consult', web, 'api');
  assert.equal(first.status, 'started');
  const answer = await until(() => f.callOf(first.task), 'answer run');
  // An answer cannot pull in a third colleague.
  await refuse(
    f.peer('consult', f.store.getTask(first.task.id), 'doc'),
    /不能再继续咨询或转交/,
  );
  await refuse(
    f.peer('handoff', f.store.getTask(first.task.id), 'doc'),
    /不能再继续咨询或转交/,
  );
  assert.equal(answer.agent.id, 'api');

  const second = await f.peer('handoff', web, 'doc', '补充登录文档');
  assert.equal(second.status, 'started');
  await refuse(f.peer('consult', web, 'doc'), /最多咨询或转交 2 次/);
  await refuse(f.peer('handoff', web, 'api'), /最多咨询或转交 2 次/);

  await f.finish(second.task);
  const done = await f.finish(web);
  assert.equal(done.status, 'completed');
  await refuse(f.peer('consult', done, 'api'), /自己正在执行的任务/);
  await f.finish(lead);
});

test('a question is read-only, runs beside the colleague own task and never reaches the lead', async (t) => {
  const f = fixture(t, { git: true });
  const busy = await f.direct('api', '重构订单接口');
  const web = await f.direct('web', '修登录页的表单校验');
  f.impl.reply = (req) => ({
    success: true,
    output: req.readOnlyReview ? '返回 token 和 expiresAt' : 'done',
  });

  const asked = await f.peer('consult', web, 'api');
  assert.equal(asked.status, 'started');
  assert.equal(asked.queue, undefined, 'a busy colleague still answers');
  const run = await until(() => f.callOf(asked.task), 'answer run');
  assert.equal(run.readOnlyReview, true);
  assert.match(run.prompt, /^\[同事咨询\] 前端工程师/);
  assert.match(run.prompt, /修登录页的表单校验/);
  assert.match(run.prompt, /登录接口返回什么字段？/);
  const record = f.store.getTask(asked.task.id);
  assert.deepEqual(record.peer, {
    kind: 'consult',
    fromTaskId: web.id,
    fromAgentId: 'web',
    fromAgentName: '前端工程师',
  });
  assert.equal(record.routeMode, 'delegated');
  assert.equal(record.parentTaskId, web.id);
  assert.equal(record.worktreePath, undefined);
  assert.equal(f.store.getTask(busy.id).status, 'running');

  const waiting = f.runtime.waitForTasks(f.room, {
    taskIds: [asked.task.id],
    waiterTaskId: web.id,
    timeoutMs: 20_000,
  });
  f.release(asked.task);
  const result = await waiting;
  assert.equal(result.allCompleted, true);
  assert.match(
    result.tasks[0].report ?? result.tasks[0].summary,
    /返回 token 和 expiresAt/,
  );
  assert.equal(f.store.getTask(busy.id).status, 'running');
  assert.equal(f.store.getTask(web.id).status, 'running');

  await f.finish(web);
  await f.finish(busy);
  await delay(80);
  assert.equal(f.leadCalls().length, 0, 'a question alone needs no summary');
});

test('an open question ends with the asking task, and the asker can stop waiting', async (t) => {
  const f = fixture(t);
  const web = await f.direct('web');
  const open = await f.peer('consult', web, 'api');
  const answer = await until(() => f.callOf(open.task), 'answer run');
  // Without Git there is one shared folder; a read-only answer does not wait for it.
  assert.equal(resolve(answer.workingDir), resolve(f.root));
  assert.equal(answer.readOnlyReview, true);
  await f.finish(web);
  const dropped = await f.settle(open.task);
  assert.equal(dropped.status, 'cancelled');
  assert.match(dropped.error, /提问方的任务已结束/);
  assert.ok(f.stops.includes(open.task.id));

  const again = await f.direct('web');
  const other = await f.peer('consult', again, 'doc');
  await until(() => f.callOf(other.task), 'second answer run');
  await assert.rejects(
    f.runtime.cancelPeerConsult(f.room, other.task.id, web.id),
    /只能取消自己发起的咨询/,
  );
  await assert.rejects(
    f.runtime.cancelPeerConsult(f.room, again.id, again.id),
    /只能取消自己发起的咨询/,
  );
  assert.deepEqual(
    await f.runtime.cancelPeerConsult(f.room, other.task.id, again.id),
    { cancelled: true },
  );
  const stopped = f.store.getTask(other.task.id);
  assert.equal(stopped.status, 'cancelled');
  assert.match(stopped.error, /提问方不再等待/);
  assert.deepEqual(
    await f.runtime.cancelPeerConsult(f.room, other.task.id, again.id),
    { cancelled: false },
  );
  assert.equal(f.store.getTask(again.id).status, 'running');
  await f.finish(again);
});

test('questions wait in their own small pool instead of taking a worker slot', async (t) => {
  const f = fixture(t, { git: true });
  const web = await f.direct('web');
  const api = await f.direct('api');
  const one = await f.peer('consult', web, 'api');
  const two = await f.peer('consult', web, 'doc');
  await until(() => f.callOf(one.task) && f.callOf(two.task), 'two answers');
  const three = await f.peer('consult', api, 'web');
  assert.equal(three.status, 'started');
  assert.equal(three.queue?.reason, 'room_limit');
  assert.equal(f.store.getTask(three.task.id).status, 'queued');
  assert.equal(f.callOf(three.task), undefined);
  await f.finish(one.task);
  await until(() => f.callOf(three.task), 'queued answer');
  await f.finish(three.task);
  await f.finish(two.task);
  await f.finish(web);
  await f.finish(api);
});

test('handed-over work runs in its own worktree and the lead reports once when all of it settled', async (t) => {
  const f = fixture(t, { git: true });
  f.impl.reply = (req) => ({
    success: true,
    output:
      req.agent.id === 'lead'
        ? '主管汇总：登录页与接口均完成'
        : req.agent.id + ' 的交付',
  });
  const web = await f.direct('web', '做登录功能');
  const handed = await f.peer('handoff', web, 'api', '补登录接口', {
    expectedFiles: ['src/login.ts'],
    verifyCommand: 'pnpm test',
    handoffNotes: '字段见设计稿',
  });
  assert.equal(handed.status, 'started');
  assert.match(handed.message, /不需要等待/);
  const run = await until(() => f.callOf(handed.task), 'handoff run');
  const record = f.store.getTask(handed.task.id);
  assert.equal(record.peer.kind, 'handoff');
  assert.equal(record.parentTaskId, web.id);
  assert.ok(record.worktreePath, 'handoff gets its own checkout');
  assert.notEqual(resolve(run.workingDir), resolve(f.root));
  assert.equal(resolve(run.workingDir), resolve(record.worktreePath));
  assert.notEqual(run.readOnlyReview, true);
  assert.match(run.prompt, /^\[同事转交\] 前端工程师/);
  assert.match(run.prompt, /补登录接口/);
  assert.deepEqual(record.handoff.expectedFiles, ['src/login.ts']);
  assert.equal(f.store.getTask(web.id).status, 'running');
  await assert.rejects(
    f.runtime.summarizeTask(f.room, handed.task.id),
    /仍有任务未结束/,
  );

  // The direct task ends first; the summary waits for the handed-over part.
  await f.finish(web);
  await delay(80);
  assert.equal(f.leadCalls().length, 0);
  await f.finish(handed.task);
  const summary = await until(() => f.leadCalls()[0], 'closing summary');
  assert.match(summary.prompt, /^\[团队任务全部回执汇总 \(2\/2\)\]/);
  assert.match(summary.prompt, /用户把任务直接交给了/);
  assert.match(summary.prompt, /做登录功能/);
  assert.match(summary.prompt, /web 的交付/);
  assert.match(summary.prompt, /api 的交付/);
  assert.match(summary.prompt, /由 前端工程师 在执行中转交/);
  const leadTask = f.store.getTask(summary.taskId);
  assert.equal(leadTask.routeMode, 'router');
  assert.equal(leadTask.parentTaskId, web.id);
  await f.finish(leadTask);
  await delay(80);
  assert.equal(f.leadCalls().length, 1, 'reported once');

  // The user may ask for the summary again from any task of the piece of work.
  const manual = await f.runtime.summarizeTask(f.room, handed.task.id);
  assert.equal(manual.task.parentTaskId, web.id);
  await until(() => f.leadCalls().length === 2, 'manual summary');
  assert.match(f.leadCalls()[1].prompt, /团队任务全部回执汇总 \(2\/2\)/);
  await f.finish(manual.task);
});

test('one specialist alone reports directly unless the room always wants a closing summary', async (t) => {
  const plain = fixture(t);
  plain.impl.hold = () => false;
  const solo = await plain.direct('web');
  await plain.settle(solo);
  await delay(80);
  assert.equal(plain.leadCalls().length, 0);
  await assert.rejects(
    plain.runtime.summarizeTask(plain.room, 'missing'),
    /not found/,
  );
  // Asking by hand still works for a single task.
  const manual = await plain.runtime.summarizeTask(plain.room, solo.id);
  await plain.settle(manual.task);
  assert.match(plain.leadCalls()[0].prompt, /团队任务全部回执汇总 \(1\/1\)/);

  const always = fixture(t, { room: { closingSummary: 'always' } });
  always.impl.hold = () => false;
  const task = await always.direct('web', '改按钮颜色');
  await always.settle(task);
  const summary = await until(() => always.leadCalls()[0], 'always summary');
  assert.match(summary.prompt, /团队任务全部回执汇总 \(1\/1\)/);
  assert.match(summary.prompt, /用户把任务直接交给了/);
  assert.match(summary.prompt, /改按钮颜色/);
  await always.settle({ id: summary.taskId, agentId: 'lead' });
  await delay(80);
  assert.equal(always.leadCalls().length, 1);

  // A task the user stopped gets no report on top.
  always.impl.hold = (req) => req.agent.id === 'web';
  const stopped = await always.direct('web', '停掉的任务');
  await always.runtime.stopAgentTask('codex', 'room', 'web', stopped.id);
  await always.settle(stopped);
  await delay(80);
  assert.equal(always.leadCalls().length, 1);
});

test('a room that asks first hands work over only after the user agrees', async (t) => {
  const f = fixture(t, { room: { approvalPolicy: 'ask' } });
  f.impl.reply = (req) => ({ success: true, output: req.agent.id + ' 的交付' });
  const web = await f.direct('web', '做结算页');
  const toApi = await f.peer('handoff', web, 'api', '补结算接口');
  assert.equal(toApi.status, 'awaiting_user');
  assert.equal(toApi.task, undefined);
  const toDoc = await f.peer('handoff', web, 'doc', '写结算文档');
  assert.equal(toDoc.status, 'awaiting_user');
  // Requests waiting for consent count toward the limit.
  await assert.rejects(f.peer('consult', web, 'api'), /最多咨询或转交 2 次/);
  const pending = f.store.listPendingApprovals();
  assert.equal(pending.length, 2);
  assert.ok(pending.every((a) => a.agentId === 'web' && !a.taskId));
  assert.match(
    pending.find((a) => a.id === toApi.approvalId).question,
    /转交给 后端工程师[\s\S]*补结算接口/,
  );
  assert.equal(f.store.getTask(web.id).status, 'running');
  assert.equal(f.store.listChildTasks('room', web.id).length, 0);

  await f.finish(web);
  await delay(80);
  assert.equal(f.leadCalls().length, 0, 'the summary waits for the decision');
  assert.equal(f.calls.length, 1);

  f.runtime.resolveApproval(f.room, toDoc.approvalId, 'rejected', '不用');
  await delay(80);
  assert.equal(f.calls.length, 1, 'a refused handoff starts nothing');
  assert.equal(f.leadCalls().length, 0);

  f.runtime.resolveApproval(f.room, toApi.approvalId, 'approved');
  const run = await until(
    () => f.calls.find((c) => c.agent.id === 'api'),
    'approved handoff',
  );
  const record = f.store.getTask(run.taskId);
  assert.equal(record.peer.kind, 'handoff');
  assert.equal(record.parentTaskId, web.id);
  await f.finish(record);
  const summary = await until(() => f.leadCalls()[0], 'summary after consent');
  assert.match(summary.prompt, /团队任务全部回执汇总 \(2\/2\)/);
  assert.doesNotMatch(summary.prompt, /文档专员/);
  await f.finish({ id: summary.taskId, agentId: 'lead' });
});

test('work handed on from a lead assignment is awaited and reported with it', async (t) => {
  const f = fixture(t, { git: true });
  f.impl.reply = (req) => ({ success: true, output: req.agent.id + ' 的交付' });
  const lead = await f.start('lead', {
    routeMode: 'router',
    prompt: '上线登录',
  });
  const web = await f.start('web', {
    routeMode: 'delegated',
    parentTaskId: lead.id,
    prompt: '做登录页',
    isolateWorktree: true,
  });
  assert.ok(web.worktreePath);

  // A colleague answering reads the asker's checkout.
  const asked = await f.peer('consult', web, 'api');
  const answer = await until(() => f.callOf(asked.task), 'answer run');
  assert.equal(resolve(answer.workingDir), resolve(web.worktreePath));
  assert.equal(answer.readOnlyReview, true);
  await f.finish(asked.task);

  const handed = await f.peer('handoff', web, 'doc', '写登录说明');
  await until(() => f.callOf(handed.task), 'handoff run');
  const waiting = f.runtime.waitForTasks(f.room, {
    waiterTaskId: lead.id,
    timeoutMs: 20_000,
  });
  await f.finish(web);
  await f.finish(handed.task);
  const result = await waiting;
  assert.equal(result.allCompleted, true);
  assert.deepEqual(
    result.tasks.map((x) => x.id).sort(),
    [web.id, handed.task.id].sort(),
  );
  await f.finish(lead);
  await delay(80);
  assert.equal(f.leadCalls().length, 1, 'awaited results are not sent twice');
});

test('a lead that ended early is woken only after handed-over work settled too', async (t) => {
  const f = fixture(t, { git: true });
  f.impl.reply = (req) => ({ success: true, output: req.agent.id + ' 的交付' });
  const lead = await f.start('lead', {
    routeMode: 'router',
    prompt: '上线登录',
  });
  const web = await f.start('web', {
    routeMode: 'delegated',
    parentTaskId: lead.id,
    prompt: '做登录页',
  });
  await f.finish(lead);
  const handed = await f.peer('handoff', web, 'api', '补登录接口');
  await until(() => f.callOf(handed.task), 'handoff run');
  await f.finish(web);
  await delay(100);
  assert.equal(f.leadCalls().length, 1, 'still waiting for the handoff');
  await f.finish(handed.task);
  const wake = await until(() => f.leadCalls()[1], 'lead wake-up');
  assert.match(wake.prompt, /团队任务全部回执汇总 \(2\/2\)/);
  assert.match(wake.prompt, /由 前端工程师 在执行中转交/);
  assert.doesNotMatch(wake.prompt, /用户把任务直接交给了/);
  await f.finish({ id: wake.taskId, agentId: 'lead' });
  await delay(80);
  assert.equal(f.leadCalls().length, 2);
});

test('independent goals and member chats never consume each other’s direct-work summaries', async (t) => {
  const f = fixture(t);
  f.impl.hold = () => false;
  const general = await f.direct('web', '普通聊天里的登录页');
  await f.settle(general);
  const fresh = await f.start('lead', {
    newGoal: true,
    prompt: '只讨论邀请邮件',
  });
  await f.settle(fresh);
  assert.equal(f.callOf(fresh).teamBrief, undefined);
  const privateTask = await f.start('api', {
    newGoal: true,
    prompt: '独立的接口核对',
  });
  await f.settle(privateTask);
  const reply = await f.start('lead', {
    goalId: fresh.id,
    prompt: '把这件事交给同事',
  });
  await f.settle(reply);
  assert.match(f.callOf(reply).teamBrief, /只讨论邀请邮件/);
  assert.doesNotMatch(f.callOf(reply).teamBrief, /登录页|独立的接口核对/);
  const nextGeneral = await f.start('lead', { prompt: '普通任务有哪些进展' });
  await f.settle(nextGeneral);
  assert.match(f.callOf(nextGeneral).teamBrief, /普通聊天里的登录页/);
  assert.doesNotMatch(
    f.callOf(nextGeneral).teamBrief,
    /邀请邮件|独立的接口核对/,
  );
});

test('a lead summary cannot fall back to the general CLI session for a scoped assignment', async (t) => {
  const f = fixture(t);
  f.impl.hold = () => false;
  f.impl.reply = (req) => ({
    success: true,
    output: '完成',
    sessionId: req.taskId,
  });
  const chat = await f.start('lead', { prompt: '团队日常' });
  await f.settle(chat);
  const standalone = await f.start('web', {
    prompt: '核对公开材料',
    newGoal: true,
  });
  await f.settle(standalone);
  const summary = await f.runtime.summarizeTask(f.room, standalone.id);
  await f.settle(summary.task);
  assert.equal(f.callOf(summary.task).sessionId, undefined);
  assert.equal(f.callOf(summary.task).priorSummary, undefined);
  assert.equal(f.store.getAgentSession('room', 'lead').sessionId, chat.id);
  const related = f.runtime.goalHistory('room', standalone.id).tasks;
  assert.deepEqual(
    related.map((t) => t.id),
    [standalone.id, summary.task.id],
  );
});

test('an explicit goal reaches assigned work but stays out of a private consultation and general sessions', async (t) => {
  const f = fixture(t);
  f.impl.reply = (req) => ({
    success: true,
    output: '已完成',
    sessionId: req.taskId,
  });
  const general = await f.direct('web', '其他项目会话');
  await f.finish(general);
  const first = await f.start('lead', {
    newGoal: true,
    prompt: '核对会员邀请入口',
  });
  await f.finish(first);
  const next = await f.start('lead', {
    goalId: first.id,
    prompt: '请前端补充说明',
  });
  const worker = await f.start('web', {
    prompt: '检查按钮',
    routeMode: 'delegated',
    parentTaskId: next.id,
    autoWakeLead: false,
  });
  const call = f.callOf(worker);
  assert.match(call.teamBrief, /核对会员邀请入口/);
  assert.doesNotMatch(call.teamBrief, /其他项目会话/);
  assert.equal(call.priorSummary, undefined);
  assert.equal(call.sessionId, undefined);
  const question = await f.peer('consult', worker, 'api', '接口返回什么枚举？');
  const consult = await until(() => f.callOf(question.task));
  assert.equal(consult.readOnlyReview, true);
  assert.doesNotMatch(consult.prompt, /核对会员邀请入口/);
  assert.equal(consult.teamBrief, undefined);
  await f.finish(question.task);
  await f.finish(worker);
  await f.finish(next);
  assert.equal(f.store.getAgentSession('room', 'web').sessionId, general.id);
  assert.equal(f.store.getAgentSession('room', 'lead'), undefined);
  assert.equal(f.store.enclosingGoalTurn('room', question.task.id), next.id);
  assert.equal(f.store.enclosingGoalTurn('other', question.task.id), undefined);
  const related = f.runtime
    .goalHistory('room', first.id)
    .tasks.map((t) => t.id);
  for (const task of [first, next, worker, question.task])
    assert.ok(related.includes(task.id));
  assert.ok(!related.includes(general.id));
});

test('the lead next turn is told once what specialists did for the user directly', async (t) => {
  const f = fixture(t);
  f.impl.hold = () => false;
  f.impl.reply = (req) => ({
    success: true,
    output: req.agent.id === 'web' ? '登录页的校验已修好' : 'ok',
  });
  const direct = await f.direct('web', '修登录页校验');
  await f.settle(direct);
  const first = await f.start('lead', {
    routeMode: 'router',
    prompt: '现在进度如何',
  });
  await f.settle(first);
  const brief = f.callOf(first).teamBrief;
  assert.match(brief, /\[成员直接处理的任务（留档）\]/);
  assert.ok(brief.includes(direct.id));
  assert.match(brief, /修登录页校验/);
  assert.match(brief, /登录页的校验已修好/);
  await delay(5);
  const second = await f.start('lead', { routeMode: 'router', prompt: '继续' });
  await f.settle(second);
  assert.equal(f.callOf(second).teamBrief, undefined);
});

test('the colleague link survives a reopen, an older database gains the column, and a restart drops unanswered questions', async (t) => {
  const f = fixture(t);
  const web = await f.direct('web');
  const asked = await f.peer('consult', web, 'api');
  await until(() => f.callOf(asked.task), 'answer run');
  const link = f.store.getTask(asked.task.id).peer;
  const at = new Date().toISOString();
  const queued = {
    id: 'queued-question',
    prompt: '排队中的咨询',
    status: 'queued',
    roomId: 'room',
    agentId: 'doc',
    agentName: '文档专员',
    provider: 'factory',
    routeMode: 'delegated',
    parentTaskId: web.id,
    peer: link,
    createdAt: at,
    heartbeatAt: at,
  };
  f.store.createTask(
    queued,
    saveDispatch({
      room: f.room,
      agent: f.room.agents[3],
      dto: { isolateWorktree: false, autoWakeLead: false },
    }),
  );
  await f.close();

  const db = new DatabaseSync(join(f.data, 'agent-office.sqlite'));
  const stored = db
    .prepare('SELECT peer_json FROM tasks WHERE id = ?')
    .get(asked.task.id);
  assert.deepEqual(JSON.parse(stored.peer_json), link);
  db.close();

  f.open();
  await f.store.onModuleInit();
  assert.deepEqual(f.store.getTask(asked.task.id).peer, link);
  assert.equal(f.store.getTask(asked.task.id).status, 'interrupted');
  const before = f.calls.length;
  await f.runtime.restoreQueuedTasks([f.room]);
  const dropped = f.store.getTask('queued-question');
  assert.equal(dropped.status, 'cancelled');
  assert.match(dropped.summary, /咨询未开始/);
  await assert.rejects(
    f.runtime.resumeTask(f.room, asked.task.id),
    /由提问方重新发起/,
  );
  await delay(50);
  assert.equal(f.calls.length, before);
  await f.close();

  // A version 1 database predates the link.
  const old = new DatabaseSync(join(f.data, 'agent-office.sqlite'));
  old.exec('ALTER TABLE tasks DROP COLUMN peer_json; PRAGMA user_version = 1;');
  old.close();
  f.open();
  await f.store.onModuleInit();
  const check = new DatabaseSync(join(f.data, 'agent-office.sqlite'));
  const columns = check.prepare('PRAGMA table_info(tasks)').all();
  assert.ok(columns.some((c) => c.name === 'peer_json'));
  assert.equal(
    check.prepare('PRAGMA user_version').get().user_version,
    SCHEMA_VERSION,
  );
  check.close();
  assert.equal(f.store.getTask(asked.task.id).peer, undefined);
});
