import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
const {
  RoomSlots,
  TaskScheduler,
  roomWorkerLimit,
} = require('../apps/server/dist/runtime/task-scheduler.js');
const {
  buildStoredReport,
  buildTeamBrief,
  extractDeliveryReport,
  extractFinalMessage,
  DELIVERY_REPORT_FORMAT,
} = require('../apps/server/dist/runtime/team-brief.js');
const {
  trimMemoryForPrompt,
} = require('../apps/server/dist/memory/prompt-trim.js');
const {
  failureLocations,
} = require('../apps/server/dist/runtime/project-environment.js');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate, message, timeoutMs = 8_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
};

const REPORT = (who) =>
  [
    `${who} 的过程说明`,
    '[交付报告]',
    `结论：完成，${who} 已交付`,
    '改动：src/api.ts',
    '验证：npm test 通过',
    '遗留问题：无',
  ].join('\n');

/** Mock CLI whose runs stay open until the test releases them by prompt. */
function gatedAdapter() {
  const requests = [];
  const gates = new Map();
  let active = 0;
  let maxActive = 0;
  const adapter = {
    runTask: async (req) => {
      requests.push(req);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        const outcome = await new Promise((resolve) =>
          gates.set(req.prompt, resolve),
        );
        return outcome;
      } finally {
        active -= 1;
      }
    },
    stopTask: async (_room, _agent, taskId) => {
      for (const [prompt, resolve] of gates) {
        if (
          !taskId ||
          requests.some((r) => r.taskId === taskId && r.prompt === prompt)
        )
          resolve({ success: false, output: '', error: 'stopped' });
      }
    },
  };
  const release = async (prompt, outcome) => {
    await waitFor(() => gates.has(prompt), `run "${prompt}" never started`);
    const resolve = gates.get(prompt);
    gates.delete(prompt);
    resolve(outcome ?? { success: true, output: REPORT(prompt) });
  };
  return {
    adapter,
    requests,
    release,
    started: (prompt) => requests.some((r) => r.prompt === prompt),
    get maxActive() {
      return maxActive;
    },
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-collab-'));
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const feedback = [];
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (
      _room,
      _agent,
      _id,
      output,
    ) => ({
      cleanedOutput: output ?? '',
      notesAdded: 0,
    }),
    recordApprovalFeedback: async (...args) => {
      feedback.push(args);
    },
  };
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const runtime = new RuntimeService(
    gateway,
    store,
    worktree,
    watchdog,
    memory,
  );
  const worker = (id) => ({
    id,
    name: id,
    title: 'Developer',
    provider: 'codex',
    roleType: 'worker',
  });
  const room = {
    id: 'room',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [
      { id: 'lead', name: 'lead', provider: 'codex', roleType: 'lead' },
      worker('alpha'),
      worker('beta'),
      worker('gamma'),
    ],
    updatedAt: new Date().toISOString(),
  };
  const gated = gatedAdapter();
  runtime.setAdapter('codex', gated.adapter);
  const dispatch = (agentId, prompt, extra = {}) =>
    runtime.dispatchTask(
      room,
      room.agents.find((a) => a.id === agentId),
      {
        prompt,
        routeMode: 'delegated',
        isolateWorktree: false,
        async: true,
        ...extra,
      },
    );
  const status = (id) => store.getTask(id)?.status;
  t.after(async () => {
    await gated.adapter.stopTask();
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store, runtime, room, gated, dispatch, status, feedback };
}

function leadTask(store, room, id, prompt) {
  const now = new Date().toISOString();
  store.createTask({
    id,
    roomId: room.id,
    agentId: room.leadAgentId,
    agentName: 'lead',
    provider: 'codex',
    routeMode: 'router',
    prompt,
    status: 'running',
    heartbeatAt: now,
    createdAt: now,
  });
}

test('final message extraction prefers the agent answer over later error and reasoning frames', () => {
  const raw = [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: '最终答复：已完成登录页' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'reasoning', text: '内部推理' },
    }),
    JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }),
  ].join('\n');
  assert.equal(extractFinalMessage(raw), '最终答复：已完成登录页');
  assert.equal(extractFinalMessage('已汇总\n[Barrier] 收到完成通知'), '已汇总');
  assert.equal(
    extractFinalMessage('plain one\nplain two'),
    'plain one\nplain two',
  );
});

test('hive is scoped to a new lead goal and cannot create a circular or cross-room assignment', async (t) => {
  const { store, room, dispatch, gated, status } = fixture(t);
  const root = await dispatch('lead', '改善工作台', {
    hive: true,
    routeMode: 'router',
    mandate: '保留审批',
  });
  await waitFor(() => gated.started('改善工作台'), 'lead starts');
  const request = gated.requests[0];
  assert.equal(root.task.prompt, '改善工作台');
  assert.match(request.mandate, /保留审批\n\[蜂巢模式\]/);
  assert.match(request.mandate, /3 名专员/);
  assert.match(request.mandate, /delegate_batch/);
  assert.match(request.mandate, /wait_for_tasks/);
  assert.equal(store.getTask(root.task.id).mandate, request.mandate);
  await assert.rejects(dispatch('alpha', 'invalid', { hive: true }), /仅适用/);
  await assert.rejects(
    dispatch('alpha', 'cycle', { dependsOn: [root.task.id] }),
    /互相等待/,
  );
  leadTask(store, { ...room, id: 'other' }, 'foreign', '不同工作室');
  await assert.rejects(
    dispatch('alpha', 'foreign', { parentTaskId: 'foreign' }),
    /不在当前工作室/,
  );
  await gated.release('改善工作台');
  await waitFor(() => status(root.task.id) === 'completed', 'lead finishes');
  room.agents.splice(2);
  await assert.rejects(
    dispatch('lead', 'too small', { hive: true, routeMode: 'router' }),
    /至少两名专员/,
  );
  assert.equal(gated.requests.length, 1);
});

test('early release of a failed queue tail cannot bypass a busy checkout', async () => {
  const scheduler = new TaskScheduler();
  const running = scheduler.reserve('shared');
  const failed = scheduler.reserve('shared');
  assert.ok(failed.previous);
  // Setup can fail before the caller ever awaits its predecessor.
  failed.release();
  failed.release();
  const next = scheduler.reserve('shared');
  assert.ok(next.previous, 'the active slot still owns the checkout');
  let admitted = false;
  const ready = next.previous.then(() => {
    admitted = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(admitted, false);
  const independent = scheduler.reserve('isolated');
  assert.equal(independent.previous, undefined);
  independent.release();
  running.release();
  await ready;
  assert.equal(admitted, true);
  next.release();
  const fresh = scheduler.reserve('shared');
  assert.equal(fresh.previous, undefined);
  const abandoned = scheduler.reserve('shared');
  abandoned.release();
  fresh.release();
  await abandoned.previous;
  const afterCleanup = scheduler.reserve('shared');
  assert.equal(afterCleanup.previous, undefined);
  afterCleanup.release();
});

test('workers requesting isolation serialize access to a non-Git checkout and cancel safely', async (t) => {
  const { runtime, dispatch, gated, status } = fixture(t);
  const options = { isolateWorktree: true };
  const a = await dispatch('alpha', 'first', options);
  const b = await dispatch('beta', 'cancelled', options);
  const c = await dispatch('gamma', 'next', options);
  assert.equal(b.task.status, 'queued');
  assert.match(b.queue?.message, /主目录/);
  assert.equal(c.task.status, 'queued');
  assert.equal(gated.started('next'), false);
  await runtime.stopAgentTask('codex', 'room', 'beta', b.task.id);
  await gated.release('first');
  await waitFor(
    () => gated.started('next'),
    'queue advances after cancellation',
  );
  assert.equal(status(a.task.id), 'completed');
  assert.equal(gated.started('cancelled'), false);
  assert.equal(gated.maxActive, 1);
  await gated.release('next');
  await waitFor(
    () => status(c.task.id) === 'completed',
    'second worker completes',
  );
});

test('a queued dependency cannot silently switch models before it starts', async (t) => {
  const { store, room, dispatch, gated, status } = fixture(t);
  const up = await dispatch('alpha', 'contract');
  const down = await dispatch('beta', 'implement', { dependsOn: [up.task.id] });
  room.agents.find((a) => a.id === 'beta').model = 'changed-in-flight';
  await gated.release('contract');
  await waitFor(
    () => status(down.task.id) === 'failed',
    'stale dispatch is rejected',
  );
  assert.match(store.getTask(down.task.id).error, /执行人或模型已变化/);
  assert.equal(gated.started('implement'), false);
});

test('delivery report parsing keeps the last report block and skips short replies', () => {
  const message = `草稿\n[交付报告]\n结论：旧\n\n继续修改\n${REPORT('alpha')}`;
  const block = extractDeliveryReport(message);
  assert.match(block, /^\[交付报告\]/);
  assert.match(block, /alpha 已交付/);
  assert.doesNotMatch(block, /结论：旧/);
  assert.equal(extractDeliveryReport('【交付报告】'), undefined);
  assert.match(extractDeliveryReport('## 交付报告\n结论：完成'), /结论：完成/);

  assert.equal(buildStoredReport('一句话就说完了'), undefined);
  assert.match(
    buildStoredReport(REPORT('alpha'), '变更文件 (1): M src/api.ts'),
    /\[变更文件 \(1\): M src\/api\.ts\]$/,
  );
  const long = buildStoredReport('x'.repeat(5_000));
  assert.ok(long.length <= 3_000, `report too long: ${long.length}`);
  assert.match(long, /完整内容见任务日志/);
});

test('team brief carries goal, sibling progress and upstream reports, then the report format', () => {
  const base = {
    roomId: 'r',
    provider: 'codex',
    routeMode: 'delegated',
    heartbeatAt: '',
    createdAt: '',
  };
  const brief = buildTeamBrief({
    goal: '做一个带登录的待办应用',
    siblings: [
      {
        ...base,
        id: 's1',
        agentId: 'beta',
        agentName: '后端',
        prompt: '实现鉴权接口',
        status: 'completed',
        report: '结论：接口完成',
      },
    ],
    upstream: [
      {
        ...base,
        id: 'u1',
        agentId: 'gamma',
        agentName: '设计',
        prompt: '出设计稿',
        status: 'completed',
        report: '[交付报告]\n结论：设计稿在 docs/ui.md',
        worktreePath: '/tmp/wt-u1',
      },
    ],
  });
  assert.match(brief, /做一个带登录的待办应用/);
  assert.match(brief, /后端 · 已完成 · 实现鉴权接口 → 结论：接口完成/);
  assert.match(brief, /设计（任务 u1）· 已完成/);
  assert.match(brief, /docs\/ui\.md/);
  assert.match(brief, /\/tmp\/wt-u1，尚未合并/);
  assert.ok(brief.endsWith(DELIVERY_REPORT_FORMAT));
  assert.equal(
    buildTeamBrief({ siblings: [], upstream: [] }),
    DELIVERY_REPORT_FORMAT,
  );
});

test('memory trimming keeps every heading and the newest lines of each section', () => {
  const old = Array.from({ length: 40 }, (_, i) => `- 旧经验 ${i}`).join('\n');
  const text = `# 记忆\n## 经验\n${old}\n- 最新经验\n## 偏好\n- 偏好一\n- 最新偏好`;
  const trimmed = trimMemoryForPrompt(text, 160);
  assert.match(trimmed, /^# 记忆/);
  assert.match(trimmed, /## 经验/);
  assert.match(trimmed, /## 偏好/);
  assert.match(trimmed, /- 最新经验/);
  assert.match(trimmed, /- 最新偏好/);
  assert.doesNotMatch(trimmed, /旧经验 0\b/);
  assert.match(trimmed, /较早 \d+ 条见磁盘文件/);
  assert.equal(trimMemoryForPrompt('# 短\n- a', 100), '# 短\n- a');
});

test('failure locations keep checkout-relative file positions and TypeScript codes only', () => {
  const cwd = 'C:\\work\\repo';
  const output = [
    'src/app.ts(12,5): error TS2322: Type string is not assignable',
    'C:\\work\\repo\\src\\util.ts:7:3 - error TS2304: Cannot find name',
    ' FAIL  tests/login.test.ts > login works',
    'node_modules/pkg/index.js:1:1 boom',
    'D:\\elsewhere\\x.ts:3:1 outside',
    '../escape.ts:2:1 outside',
  ].join('\n');
  const found = failureLocations(output, cwd);
  assert.deepEqual(found.sort(), [
    'FAIL tests/login.test.ts',
    'src/app.ts:12 TS2322',
    'src/util.ts:7 TS2304',
  ]);
  assert.doesNotMatch(found.join(' '), /assignable|Cannot find/);
});

test('room slots are FIFO and the worker limit is read from the environment', async () => {
  assert.equal(roomWorkerLimit({}), 4);
  assert.equal(roomWorkerLimit({ AGENT_OFFICE_MAX_PARALLEL_WORKERS: '2' }), 2);
  assert.equal(
    roomWorkerLimit({ AGENT_OFFICE_MAX_PARALLEL_WORKERS: '99' }),
    32,
  );
  assert.equal(roomWorkerLimit({ AGENT_OFFICE_MAX_PARALLEL_WORKERS: '0' }), 4);
  assert.equal(roomWorkerLimit({ AGENT_OFFICE_MAX_PARALLEL_WORKERS: 'x' }), 4);

  const slots = new RoomSlots();
  const first = slots.tryAcquire('r', 1);
  assert.ok(first);
  assert.equal(slots.tryAcquire('r', 1), undefined);
  const order = [];
  const second = slots.acquire('r', 1).then((release) => {
    order.push('second');
    return release;
  });
  const third = slots.acquire('r', 1).then((release) => {
    order.push('third');
    return release;
  });
  assert.equal(slots.waiting('r'), 2);
  first();
  first();
  (await second)();
  (await third)();
  assert.deepEqual(order, ['second', 'third']);
  assert.equal(slots.active('r'), 0);
  assert.equal(slots.waiting('r'), 0);
});

test('dependent task waits for upstream, then starts with its report in the team brief', async (t) => {
  const { store, room, gated, dispatch, status } = fixture(t);
  leadTask(store, room, 'lead-turn', '用户目标：上线登录功能');
  const up = await dispatch('alpha', 'design', { parentTaskId: 'lead-turn' });
  const down = await dispatch('beta', 'build', {
    parentTaskId: 'lead-turn',
    dependsOn: [up.task.id],
  });
  assert.equal(down.task.status, 'queued');
  assert.deepEqual(down.task.dependsOn, [up.task.id]);
  assert.equal(down.queue?.reason, 'dependencies');
  assert.equal(down.queue?.ahead, 1);
  await delay(60);
  assert.equal(
    gated.started('build'),
    false,
    'downstream must not start early',
  );

  await gated.release('design');
  await waitFor(() => status(up.task.id) === 'completed', 'upstream completes');
  assert.match(store.getTask(up.task.id).report, /design 已交付/);

  await waitFor(
    () => gated.started('build'),
    'downstream starts after upstream',
  );
  const req = gated.requests.find((r) => r.prompt === 'build');
  assert.match(req.teamBrief, /用户目标：上线登录功能/);
  assert.match(req.teamBrief, /上游交付/);
  assert.match(req.teamBrief, /design 已交付/);
  assert.match(req.teamBrief, /\[交付报告\]/);
  assert.equal(req.priorSummary, undefined);
  await gated.release('build');
  await waitFor(
    () => status(down.task.id) === 'completed',
    'downstream completes',
  );
});

test('dependent task fails without running when its upstream fails', async (t) => {
  const { gated, dispatch, status, store } = fixture(t);
  const up = await dispatch('alpha', 'design');
  const down = await dispatch('beta', 'build', { dependsOn: [up.task.id] });
  await gated.release('design', {
    success: false,
    output: '',
    error: 'boom',
  });
  await waitFor(() => status(down.task.id) === 'failed', 'downstream fails');
  assert.match(store.getTask(down.task.id).error, /上游任务「alpha」未通过/);
  assert.equal(gated.started('build'), false);
});

test('dependencies are validated before anything is queued', async (t) => {
  const { dispatch, runtime, room } = fixture(t);
  await assert.rejects(
    dispatch('alpha', 'x', { dependsOn: ['missing-task'] }),
    /不在当前工作室/,
  );
  await assert.rejects(
    runtime.dispatchTask(room, room.agents[0], {
      prompt: 'lead chain',
      routeMode: 'router',
      dependsOn: ['anything'],
      isolateWorktree: false,
    }),
    /只有主管派给专员的任务可以设置依赖/,
  );
});

test('wait_for_tasks with returnWhen any returns on the first finished task', async (t) => {
  const { runtime, room, gated, dispatch } = fixture(t);
  const a = await dispatch('alpha', 'fast');
  const b = await dispatch('beta', 'slow');
  const waiting = runtime.waitForTasks(room, {
    taskIds: [a.task.id, b.task.id],
    returnWhen: 'any',
    timeoutMs: 5_000,
  });
  await gated.release('fast');
  const result = await waiting;
  assert.equal(result.timedOut, false);
  assert.equal(result.allCompleted, false);
  assert.equal(result.completedCount, 1);
  assert.deepEqual(result.pendingTaskIds, [b.task.id]);
  const fast = result.tasks.find((x) => x.id === a.task.id);
  assert.match(fast.report, /fast 已交付/);
  assert.equal(fast.summary, undefined, 'report replaces summary');

  const again = await runtime.waitForTasks(room, {
    taskIds: [a.task.id, b.task.id],
    returnWhen: 'any',
    timeoutMs: 5_000,
  });
  assert.equal(
    again.completedCount,
    1,
    'already finished task returns at once',
  );
  await gated.release('slow');
});

test('busy agent and full room return queue notices and cap concurrency', async (t) => {
  const previous = process.env.AGENT_OFFICE_MAX_PARALLEL_WORKERS;
  process.env.AGENT_OFFICE_MAX_PARALLEL_WORKERS = '2';
  t.after(() => {
    if (previous === undefined)
      delete process.env.AGENT_OFFICE_MAX_PARALLEL_WORKERS;
    else process.env.AGENT_OFFICE_MAX_PARALLEL_WORKERS = previous;
  });
  const { gated, dispatch, status } = fixture(t);
  const one = await dispatch('alpha', 'one');
  const busy = await dispatch('alpha', 'two');
  assert.equal(busy.task.status, 'queued');
  assert.equal(busy.queue?.reason, 'agent_busy');
  assert.equal(busy.queue?.ahead, 1);

  const three = await dispatch('beta', 'three');
  assert.equal(three.task.status, 'running');
  const full = await dispatch('gamma', 'four');
  assert.equal(full.task.status, 'queued');
  assert.equal(full.queue?.reason, 'room_limit');
  await delay(60);
  assert.equal(gated.started('four'), false);

  await gated.release('three');
  await waitFor(
    () => gated.started('four'),
    'room slot handed to the next task',
  );
  await gated.release('one');
  await gated.release('two');
  await gated.release('four');
  await waitFor(
    () =>
      [one, busy, three, full].every((r) => status(r.task.id) === 'completed'),
    'all tasks complete',
  );
  assert.equal(gated.maxActive, 2);
});

test('unanswered approval expires as "expired", resumes the task and skips memory feedback', async (t) => {
  const { runtime, room, dispatch, status, feedback, gated, store } =
    fixture(t);
  const run = await dispatch('alpha', 'needs-approval');
  await waitFor(() => gated.started('needs-approval'), 'task starts');
  const alpha = room.agents.find((a) => a.id === 'alpha');
  const pending = runtime.requestApproval(room, alpha, {
    question: '可以删除旧表吗？',
    taskId: run.task.id,
    wait: true,
    timeoutMs: 1_000,
  });
  await waitFor(
    () => status(run.task.id) === 'waiting_approval',
    'task pauses for approval',
  );
  const [open] = runtime.listRoomApprovals(room.id, true);
  assert.ok(open.expiresAt, 'approval records its deadline');
  const result = await pending;
  assert.equal(result.status, 'expired');
  assert.match(result.responseText, /用户在 1 秒内没有答复/);
  assert.match(result.responseText, /不是拒绝/);
  assert.equal(status(run.task.id), 'running');
  assert.equal(feedback.length, 0);

  const waited = await runtime.waitApproval(room, result.id, 1_000);
  assert.equal(waited.status, 'expired');
  assert.equal(store.getApproval(result.id).status, 'expired');
  await gated.release('needs-approval');
});

test('parent task is only inferred when exactly one lead turn is active', async (t) => {
  const { store, room, dispatch } = fixture(t);
  leadTask(store, room, 'turn-1', '第一轮');
  const single = await dispatch('alpha', 'single');
  assert.equal(single.task.parentTaskId, 'turn-1');
  leadTask(store, room, 'turn-2', '第二轮');
  const ambiguous = await dispatch('beta', 'ambiguous');
  assert.equal(ambiguous.task.parentTaskId, undefined);
  const explicit = await dispatch('gamma', 'explicit', {
    parentTaskId: 'turn-2',
  });
  assert.equal(explicit.task.parentTaskId, 'turn-2');
});
