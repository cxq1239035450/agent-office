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
import {
  classifyEngineFailure,
  engineBlock,
  MODE_LABELS,
  planCollaboration,
  rankSpecialists,
  reassignBlock,
  reassignCandidates,
  teamEngineAdvice,
} from '../packages/shared/dist/index.js';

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
  EngineHealth,
  engineCooldownMs,
  engineLimit,
} = require('../apps/server/dist/runtime/engine-health.js');

const LIMIT = 'AGENT_OFFICE_MAX_PARALLEL_PER_ENGINE';
const COOLDOWN = 'AGENT_OFFICE_ENGINE_COOLDOWN_SECONDS';

/** Two front-end members on different engines, so one can stand in for the other. */
function roster(folderPath = '') {
  const profile = (id, name, title, provider = 'codex') => ({
    id,
    name,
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
      profile('lead', '林主管', '林主管'),
      profile('web', '前端甲', '前端工程师'),
      profile('web2', '前端乙', '前端工程师'),
      profile('ui', '前端丙', '前端工程师', 'factory'),
      profile('api', '后端甲', '后端工程师', 'antigravity'),
    ],
  };
}

const idle = { running: 0, queued: 0, limit: 3 };

async function until(read, what = 'local task transition') {
  for (let i = 0; i < 500; i++) {
    const result = read();
    if (result) return result;
    await delay(10);
  }
  throw Error('Expected ' + what + ' did not arrive');
}

/** Sets environment variables for one test and restores them afterwards. */
function withEnv(t, values) {
  const before = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(before))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
}

/**
 * One mock engine for every provider. A run stays open while `hold(req)` is true, until the test
 * releases it or the runtime stops it.
 */
function fixture(t, { git = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-engines-'));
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
  const data = join(root, 'data');
  const gateway = { broadcast() {}, invalidate() {} };
  const calls = [],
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
      if (id) gates.get(id)?.();
      else for (const open of gates.values()) open();
    },
  };
  const f = { room, root, data, calls, impl };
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
  f.member = (id) => room.agents.find((a) => a.id === id);
  f.dispatch = (agentId, dto) =>
    f.runtime.dispatchTask(room, f.member(agentId), {
      async: true,
      routeMode: 'pass_through',
      prompt: '处理登录页',
      ...dto,
    });
  /** Starts a task and returns once its engine run has begun. */
  f.start = async (agentId, dto) => {
    const { task } = await f.dispatch(agentId, dto);
    await until(() => f.callOf(task), agentId + ' run');
    return f.store.getTask(task.id);
  };
  const ended = (task) =>
    ['completed', 'failed', 'cancelled'].includes(
      f.store.getTask(task.id)?.status,
    );
  f.settle = (task) =>
    until(
      () => ended(task) && f.store.getTask(task.id),
      'end of ' + task.agentId,
    );
  f.finish = async (task) => {
    await until(() => gates.has(task.id) || ended(task), 'run of ' + task.id);
    gates.get(task.id)?.();
    return f.settle(task);
  };
  f.callOf = (task) => calls.find((c) => c.taskId === task.id);
  /** What a probe would have found, without starting a CLI. */
  f.probed = (value) => {
    f.runtime.providersCache = { value, expiresAt: Date.now() + 60_000 };
  };
  t.after(async () => {
    await f.close();
    assert.ok(root.startsWith(join(tmpdir(), 'agent-office-engines-')));
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  });
  return f;
}

test('engine errors are sorted by cause, and task talk about status codes is left alone', () => {
  const cases = [
    ['API Error: 余额不足或无可用资源包', 'quota'],
    ['429 You exceeded your current quota', 'quota'],
    ['Credit balance is too low', 'quota'],
    ['HTTP 429 Too Many Requests', 'rate_limit'],
    ['rate_limit_error: slow down', 'rate_limit'],
    ['overloaded_error', 'rate_limit'],
    ['Not logged in. Please run codex login', 'auth'],
    ['身份验证失败，请重新登录', 'auth'],
    ['401 Unauthorized', 'auth'],
    ['spawn droid ENOENT', 'missing_cli'],
    [
      "'agy' is not recognized as an internal or external command",
      'missing_cli',
    ],
    ['fetch failed', 'network'],
    ['connect ETIMEDOUT 1.2.3.4:443', 'network'],
    ['测试没有通过：3 个用例失败', undefined],
    ['exit code 1', undefined],
    ['', undefined],
    [undefined, undefined],
  ];
  for (const [text, kind] of cases)
    assert.equal(classifyEngineFailure(text), kind, String(text));
});

test('an engine is passed over while it is missing, resting or needs the user', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const at = new Date(now).toISOString();
  assert.equal(engineBlock(undefined, now), undefined);
  assert.equal(engineBlock(idle, now), undefined);
  assert.equal(engineBlock({ available: true }, now), undefined);
  assert.equal(engineBlock({ available: false }, now), '引擎不可用');
  assert.match(
    engineBlock({ coolingUntil: new Date(now + 41_500).toISOString() }, now),
    /限流冷却中，约 42 秒/,
  );
  assert.equal(
    engineBlock({ coolingUntil: new Date(now - 1).toISOString() }, now),
    undefined,
  );
  assert.equal(
    engineBlock({ lastFailure: { kind: 'auth', at } }, now),
    '最近一次执行未登录',
  );
  assert.equal(
    engineBlock({ lastFailure: { kind: 'quota', at } }, now),
    '最近一次执行额度不足',
  );
  // Both pass without the user: the first on its own, the second with its rest.
  assert.equal(
    engineBlock({ lastFailure: { kind: 'network', at } }),
    undefined,
  );
  assert.equal(
    engineBlock({ lastFailure: { kind: 'rate_limit', at } }, now),
    undefined,
  );
});

test('automatic routing avoids an engine that cannot run and says whom it skipped', () => {
  const room = roster();
  const goal = '修复登录页面的 CSS';
  const pick = (options, engines) =>
    planCollaboration(room, goal, options, [], engines);

  const plain = pick({ mode: 'auto' });
  assert.deepEqual(plain.memberIds, ['web']);
  assert.equal(plain.skipped, undefined);
  // Engine states that block nobody change nothing.
  assert.deepEqual(pick({ mode: 'auto' }, { codex: idle }), plain);

  const down = { codex: { ...idle, available: false } };
  const moved = pick({ mode: 'auto' }, down);
  assert.deepEqual(moved.memberIds, ['ui']);
  assert.deepEqual(moved.skipped, [
    { agentId: 'web', reason: '前端甲（Codex CLI：引擎不可用）' },
  ]);
  assert.match(moved.reason, /已跳过 前端甲（Codex CLI：引擎不可用）/);

  // A roster the user chose is kept; the queue notice tells them about the engine.
  const manual = pick({ mode: 'solo', memberIds: ['web'] }, down);
  assert.deepEqual(manual.memberIds, ['web']);
  assert.equal(manual.skipped, undefined);

  // With every engine out the lead takes the request.
  const none = pick(
    { mode: 'auto' },
    {
      codex: { ...idle, available: false },
      factory: { ...idle, lastFailure: { kind: 'auth', at: '2026-01-01' } },
      antigravity: {
        ...idle,
        coolingUntil: new Date(Date.now() + 30_000).toISOString(),
      },
    },
  );
  assert.deepEqual(none.memberIds, ['lead']);
  assert.deepEqual(
    none.skipped.map((s) => s.agentId),
    ['web'],
  );

  // Equal fit: the member on the idle engine wins, and nobody counts as skipped.
  const busy = pick({ mode: 'auto' }, { codex: { ...idle, running: 2 } });
  assert.deepEqual(busy.memberIds, ['ui']);
  assert.equal(busy.skipped, undefined);
  const ranked = rankSpecialists(room, goal, [], down);
  assert.equal(ranked.find((r) => r.agent.id === 'web').blocked, '引擎不可用');
  assert.equal(ranked.find((r) => r.agent.id === 'ui').blocked, undefined);

  // Team modes drop the blocked engine as well.
  const team = planCollaboration(
    room,
    '并行处理前端页面和后端接口',
    { mode: 'auto' },
    [],
    down,
  );
  assert.equal(team.mode, 'hive');
  assert.ok(team.memberIds.length >= 2);
  assert.ok(!team.memberIds.some((id) => id === 'web' || id === 'web2'));
});

test('an engine comparison starts with one member per engine', () => {
  const room = roster();
  assert.equal(MODE_LABELS.arena, '多引擎对比');
  const engineOf = (id) => room.agents.find((a) => a.id === id).provider;
  const pick = (options, target = room) =>
    planCollaboration(target, '设计登录方案', { mode: 'arena', ...options });

  const byEngine = pick({});
  assert.equal(byEngine.memberIds.length, 3);
  assert.deepEqual(byEngine.memberIds.map(engineOf).sort(), [
    'antigravity',
    'codex',
    'factory',
  ]);
  assert.deepEqual(pick({ maxMembers: 2 }).memberIds.map(engineOf).length, 2);
  assert.equal(
    new Set(pick({ maxMembers: 2 }).memberIds.map(engineOf)).size,
    2,
  );
  assert.deepEqual(pick({ memberIds: ['web', 'web2'] }).memberIds, [
    'web',
    'web2',
  ]);

  // One engine only: still two candidates, the comparison just lacks a second engine.
  const single = {
    ...room,
    agents: room.agents.filter((a) => a.provider === 'codex'),
  };
  assert.deepEqual(pick({}, single).memberIds.sort(), ['web', 'web2']);

  // "三套方案" asks for three, more than the engines of this smaller room.
  const two = { ...room, agents: room.agents.filter((a) => a.id !== 'api') };
  const three = planCollaboration(two, '给出三套方案比较后择优', {
    mode: 'auto',
  });
  assert.equal(three.mode, 'arena');
  assert.equal(three.memberIds.length, 3);
});

test('a team on one model or one engine is told what it cannot do', () => {
  const on = (provider, model) => ({ provider, model });
  assert.equal(teamEngineAdvice([on('codex', 'gpt-5')]), undefined);
  const same = teamEngineAdvice([
    on('codex', 'gpt-5'),
    on('codex', 'gpt-5-high'),
  ]);
  assert.equal(same.level, 'warning');
  assert.match(same.message, /同一个模型（gpt-5）.*无法由不同模型独立复查/);
  assert.match(same.message, /建议至少一位成员改用其他引擎/);
  const engine = teamEngineAdvice([on('codex', 'gpt-5'), on('codex', 'o3')]);
  assert.equal(engine.level, 'info');
  assert.match(engine.message, /都在 Codex CLI 上/);
  assert.equal(
    teamEngineAdvice([on('codex', 'gpt-5'), on('factory', 'claude-opus')]),
    undefined,
  );
  // Models left to the CLI default cannot be compared, so only the engine is judged.
  assert.equal(teamEngineAdvice([on('codex'), on('codex')]).level, 'info');
  assert.equal(teamEngineAdvice([on('codex'), on('claude')]), undefined);
});

test('limits and rest times come from the environment and fall back when invalid', () => {
  assert.equal(engineLimit({}), 3);
  assert.equal(engineLimit({ [LIMIT]: '1' }), 1);
  assert.equal(engineLimit({ [LIMIT]: '99' }), 32);
  for (const bad of ['0', '-2', '1.5', 'many'])
    assert.equal(engineLimit({ [LIMIT]: bad }), 3, bad);
  assert.equal(engineCooldownMs({}), 60_000);
  assert.equal(engineCooldownMs({ [COOLDOWN]: '0' }), 0);
  assert.equal(engineCooldownMs({ [COOLDOWN]: '5' }), 5000);
  assert.equal(engineCooldownMs({ [COOLDOWN]: '9000' }), 600_000);
  for (const bad of ['', '-1', 'soon'])
    assert.equal(engineCooldownMs({ [COOLDOWN]: bad }), 60_000, bad);
});

test('engine health rests after a rate limit, forgets old failures and clears on success', async () => {
  let now = 1_000_000;
  const health = new EngineHealth(
    () => 30_000,
    () => now,
  );
  const tasks = [
    { provider: 'codex', status: 'running' },
    { provider: 'codex', status: 'waiting_approval' },
    { provider: 'codex', status: 'queued' },
    { provider: 'factory', status: 'queued' },
  ];
  const probes = {
    codex: { available: true },
    factory: { available: false, reason: '未安装 droid' },
  };
  let states = health.states(probes, tasks, 2);
  assert.deepEqual(states.codex, {
    available: true,
    running: 2,
    queued: 1,
    limit: 2,
  });
  assert.deepEqual(states.factory, {
    available: false,
    reason: '未安装 droid',
    running: 0,
    queued: 1,
    limit: 2,
  });
  // Not probed in this process: nothing is claimed about availability.
  assert.deepEqual(health.states(null, [], 2).claude, {
    running: 0,
    queued: 0,
    limit: 2,
  });

  health.failed('codex', 'rate_limit');
  health.failed('factory', 'auth');
  assert.equal(health.coolingFor('codex'), 30_000);
  assert.equal(health.coolingFor('factory'), 0);
  states = health.states(probes, [], 2);
  assert.equal(states.codex.coolingUntil, new Date(now + 30_000).toISOString());
  assert.equal(states.codex.lastFailure.kind, 'rate_limit');
  assert.equal(states.factory.lastFailure.kind, 'auth');

  now += 30_001;
  assert.equal(health.coolingFor('codex'), 0);
  assert.equal(health.states(probes, [], 2).codex.coolingUntil, undefined);
  await health.rested('codex');

  health.succeeded('factory');
  assert.equal(health.states(probes, [], 2).factory.lastFailure, undefined);
  now += 10 * 60_000;
  assert.equal(health.states(probes, [], 2).codex.lastFailure, undefined);

  // Shutdown wakes whoever waits for a rest to end.
  health.failed('codex', 'rate_limit');
  const waiting = health.rested('codex');
  health.close();
  await waiting;

  // A rest of zero turns the pause off; the failure is still remembered.
  const noRest = new EngineHealth(() => 0);
  noRest.failed('codex', 'rate_limit');
  assert.equal(noRest.coolingFor('codex'), 0);
  assert.equal(noRest.states(null, []).codex.lastFailure.kind, 'rate_limit');
});

test('each engine runs a limited number of specialists; the lead and questions do not count', async (t) => {
  withEnv(t, { [LIMIT]: '1' });
  // Without Git a room has one shared directory and runs one writer at a time anyway.
  const f = fixture(t, { git: true });
  const web = await f.start('web');

  const waiting = await f.dispatch('web2', { prompt: '处理注册页' });
  assert.equal(waiting.queue.reason, 'engine_limit');
  assert.match(
    waiting.queue.message,
    /Codex CLI 同时执行的任务已达上限（1 个）/,
  );
  assert.match(waiting.queue.message, /其他引擎的成员/);
  assert.equal(f.store.getTask(waiting.task.id).status, 'queued');

  // Other engines, the lead on the full engine and a question to a colleague all start.
  const other = await f.start('ui');
  const lead = await f.start('lead', { routeMode: 'router', prompt: '安排' });
  const asked = await f.runtime.requestPeer(f.room, {
    kind: 'consult',
    fromTaskId: web.id,
    fromAgentId: 'web',
    toAgentId: 'web2',
    prompt: '登录接口返回什么字段？',
  });
  await until(() => f.callOf(asked.task), 'answer on the full engine');
  assert.equal(f.callOf(waiting.task), undefined);

  const states = f.runtime.engineStates();
  assert.equal(states.codex.limit, 1);
  assert.equal(states.codex.queued, 1);
  assert.equal(states.codex.running, 3);
  assert.equal(states.factory.running, 1);
  assert.equal(states.codex.available, undefined);

  await f.finish(asked.task);
  await f.finish(web);
  await until(() => f.callOf(waiting.task), 'queued run after the slot freed');
  await f.finish(waiting.task);
  await f.finish(other);
  await f.finish(lead);
  assert.equal(f.runtime.engineStates().codex.running, 0);
});

test('a rate limit rests the engine; queued work waits for it and success clears the record', async (t) => {
  withEnv(t, { [COOLDOWN]: '0.6' });
  const f = fixture(t);
  f.impl.hold = () => false;
  f.impl.reply = (req) =>
    req.agent.id === 'web'
      ? { success: false, error: 'HTTP 429 Too Many Requests' }
      : { success: true, output: '完成' };

  const failed = await f.settle((await f.dispatch('web')).task);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.engineFailure, { kind: 'rate_limit' });
  let codex = f.runtime.engineStates().codex;
  assert.equal(codex.lastFailure.kind, 'rate_limit');
  assert.match(engineBlock(codex), /限流冷却中/);

  // Automatic routing goes to the same role on another engine meanwhile.
  const plan = planCollaboration(
    f.room,
    '修复登录页面的 CSS',
    { mode: 'auto' },
    [],
    f.runtime.engineStates(),
  );
  assert.deepEqual(plan.memberIds, ['ui']);

  const began = Date.now();
  const next = await f.dispatch('web2');
  assert.equal(next.queue.reason, 'engine_cooldown');
  assert.match(next.queue.message, /Codex CLI 刚被限流，约 1 秒后开始/);
  assert.equal(f.store.getTask(next.task.id).status, 'queued');
  const done = await f.settle(next.task);
  assert.equal(done.status, 'completed');
  assert.ok(Date.now() - began >= 300, 'the run waited for the rest to end');

  codex = f.runtime.engineStates().codex;
  assert.equal(codex.lastFailure, undefined);
  assert.equal(codex.coolingUntil, undefined);
  assert.equal(engineBlock(codex), undefined);
});

test('a task that failed because of its engine can be given once to another engine', async (t) => {
  const f = fixture(t, { git: true });
  f.impl.hold = () => false;
  const replies = {
    web: { success: false, error: 'Not logged in. Please run codex login' },
    web2: { success: false, error: '测试没有通过：3 个用例失败' },
  };
  f.impl.reply = (req) =>
    replies[req.agent.id] ?? { success: true, output: '完成' };

  const failed = await f.settle((await f.dispatch('web')).task);
  assert.deepEqual(failed.engineFailure, { kind: 'auth' });
  assert.equal(reassignBlock(f.room, failed), undefined);
  const states = f.runtime.engineStates();
  assert.deepEqual(
    reassignCandidates(f.room, failed, states).map((a) => a.id),
    ['ui', 'api'],
  );

  const refuse = (agentId, pattern) =>
    assert.rejects(f.runtime.reassignTask(f.room, failed.id, agentId), pattern);
  await refuse('web2', /也在 Codex CLI 上，改派需要换一个引擎/);
  await refuse('web', /另一位专员/);
  await refuse('lead', /另一位专员/);
  await refuse('nobody', /另一位专员/);
  f.probed({ factory: { available: false, reason: '未安装' } });
  await refuse('ui', /前端丙（Factory CLI）暂时不能接手：引擎不可用/);
  assert.deepEqual(
    reassignCandidates(f.room, failed, f.runtime.engineStates()).map(
      (a) => a.id,
    ),
    ['api'],
  );
  f.probed({ factory: { available: true } });

  const firstMove = f.runtime.reassignTask(f.room, failed.id, 'ui');
  await refuse('api', /正在改派/);
  const moved = await firstMove;
  assert.equal(moved.task.goalId, failed.id);
  assert.equal(moved.task.agentId, 'ui');
  assert.equal(moved.task.prompt, failed.prompt);
  assert.equal(moved.task.routeMode, 'pass_through');
  assert.equal((await f.settle(moved.task)).status, 'completed');
  const record = f.store.getTask(failed.id);
  assert.deepEqual(record.engineFailure, {
    kind: 'auth',
    reassignedTo: moved.task.id,
  });
  await refuse('api', /已经改派过/);
  assert.deepEqual(reassignCandidates(f.room, record, states), []);

  // A failure of the work itself stays with its member.
  const work = await f.settle((await f.dispatch('web2')).task);
  assert.equal(work.status, 'failed');
  assert.equal(work.engineFailure, undefined);
  await assert.rejects(
    f.runtime.reassignTask(f.room, work.id, 'ui'),
    /只有因引擎原因失败的任务可以改派/,
  );

  assert.match(
    reassignBlock(f.room, { ...failed, changedFiles: [{ path: 'a.ts' }] }),
    /已有文件改动/,
  );
  assert.match(
    reassignBlock(f.room, { ...failed, reviewOf: 'x' }),
    /由系统管理/,
  );
  assert.match(
    reassignBlock(f.room, { ...failed, agentId: 'lead' }),
    /主管的任务不能改派/,
  );
  assert.match(reassignBlock(f.room, { ...failed, roomId: 'else' }), /不属于/);

  // The cause and the link survive a restart.
  await f.close();
  f.open();
  assert.deepEqual(f.store.getTask(failed.id).engineFailure, {
    kind: 'auth',
    reassignedTo: moved.task.id,
  });
});

test('the lead learns the cause of an engine failure and the replacement stays under its task', async (t) => {
  const f = fixture(t, { git: true });
  f.impl.hold = (req) => req.agent.id === 'lead';
  f.impl.reply = (req) =>
    req.agent.id === 'web'
      ? { success: false, error: 'API Error: 余额不足或无可用资源包' }
      : { success: true, output: req.agent.id + ' 的交付' };
  const lead = await f.start('lead', { routeMode: 'router', prompt: '上线' });
  const web = await f.start('web', {
    routeMode: 'delegated',
    parentTaskId: lead.id,
    prompt: '做登录页',
    isolateWorktree: true,
    expectedFiles: ['src/login.tsx'],
  });
  await f.settle(web);

  const waited = await f.runtime.waitForTasks(f.room, {
    waiterTaskId: lead.id,
    taskIds: [web.id],
    timeoutMs: 5000,
  });
  assert.equal(waited.tasks[0].status, 'failed');
  assert.deepEqual(waited.tasks[0].engineFailure, { kind: 'quota' });

  const moved = await f.runtime.reassignTask(f.room, web.id, 'ui');
  const record = await f.settle(moved.task);
  assert.equal(record.status, 'completed');
  assert.equal(record.routeMode, 'delegated');
  assert.equal(record.parentTaskId, lead.id);
  assert.equal(record.goalId, undefined);
  assert.equal(record.prompt, '做登录页');
  assert.deepEqual(record.handoff?.expectedFiles, ['src/login.tsx']);
  assert.notEqual(
    resolve(f.callOf(record).workingDir),
    resolve(f.root),
    'the replacement works in its own worktree',
  );
});

test('colleagues on an engine that cannot run are not asked or handed work', async (t) => {
  const f = fixture(t, { git: true });
  const web = await f.start('web');
  f.probed({ antigravity: { available: false, reason: '未登录' } });
  const peer = (kind, toAgentId) =>
    f.runtime.requestPeer(f.room, {
      kind,
      fromTaskId: web.id,
      fromAgentId: 'web',
      toAgentId,
      prompt: '登录接口返回什么字段？',
    });
  await assert.rejects(
    peer('handoff', 'api'),
    /后端甲（Antigravity CLI）暂时不能接手：引擎不可用。请换一位同事/,
  );
  await assert.rejects(peer('consult', 'api'), /暂时不能接手/);
  const asked = await peer('consult', 'ui');
  await until(() => f.callOf(asked.task), 'answer from a running engine');
  await f.finish(asked.task);
  await f.finish(web);
});

test('a database from before engine failures gains the column on upgrade', async (t) => {
  const f = fixture(t);
  f.impl.hold = () => false;
  f.impl.reply = () => ({ success: false, error: 'spawn codex ENOENT' });
  const failed = await f.settle((await f.dispatch('web')).task);
  assert.deepEqual(failed.engineFailure, { kind: 'missing_cli' });
  await f.close();

  const file = join(f.data, 'agent-office.sqlite');
  const old = new DatabaseSync(file);
  assert.equal(
    old
      .prepare('SELECT engine_failure_json FROM tasks WHERE id = ?')
      .get(failed.id).engine_failure_json,
    '{"kind":"missing_cli"}',
  );
  old.exec(
    'ALTER TABLE tasks DROP COLUMN engine_failure_json; PRAGMA user_version = 2;',
  );
  old.close();
  f.open();
  await f.store.onModuleInit();
  const check = new DatabaseSync(file);
  const columns = check.prepare('PRAGMA table_info(tasks)').all();
  assert.ok(columns.some((c) => c.name === 'engine_failure_json'));
  assert.equal(
    check.prepare('PRAGMA user_version').get().user_version,
    SCHEMA_VERSION,
  );
  check.close();
  assert.equal(f.store.getTask(failed.id).engineFailure, undefined);
  assert.equal(f.store.getTask(failed.id).status, 'failed');
});
