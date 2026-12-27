import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

const require = createRequire(import.meta.url);
const safety = require('../apps/server/dist/common/fs-safety.js');
const { RoomsService } = require('../apps/server/dist/rooms/rooms.service.js');
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  CodexAdapter,
} = require('../apps/server/dist/runtime/codex.adapter.js');
const {
  AntigravityAdapter,
} = require('../apps/server/dist/runtime/antigravity.adapter.js');
const {
  FactoryAdapter,
} = require('../apps/server/dist/runtime/factory.adapter.js');
const {
  extractFinalMessage,
} = require('../apps/server/dist/runtime/team-brief.js');
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  WatchdogService,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');

function cmdLineArgs(argv) {
  const line = argv.at(-1).slice(1, -1).replace(/\^(.)/g, '$1');
  return [...line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)]
    .slice(1)
    .map((m) => (m[1] === undefined ? m[2] : m[1].replace(/\\(.)/g, '$1')));
}

async function runAdapter(t, Adapter, req, events) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  let args;
  let options;
  t.mock.method(safety, 'resolveSafeCliBinary', () => ({
    command: 'fake-cli',
    useShell: false,
  }));
  t.mock.method(safety, 'buildEnvWithGit', (env) => env);
  t.mock.method(require('node:child_process'), 'spawn', (_bin, argv, opts) => {
    args = opts.windowsVerbatimArguments ? cmdLineArgs(argv) : argv;
    options = opts;
    return child;
  });
  const pending = new Adapter().runTask(req, () => {});
  child.stdout.write(events.map((e) => JSON.stringify(e)).join('\n'));
  child.emit('close', 0);
  const result = await pending;
  const stdinText = child.stdin.read()?.toString() ?? '';
  return { args, options, stdinText, result };
}

test('RoomsService persists approvalPolicy and blocks ungranted full_access from checked-out room.json', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'office-policy-'));
  const folderPath = join(root, 'workspace');
  const dataA = join(root, 'data-a');
  const dataB = join(root, 'data-b');
  const storeA = new StateStoreService(dataA);
  const storeB = new StateStoreService(dataB);
  const sync = { syncRoom: async () => {} };
  t.after(async () => {
    storeA.onModuleDestroy();
    storeB.onModuleDestroy();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const roomsA = new RoomsService(sync, storeA);
  const created = await roomsA.createRoom({ name: 'PolicyLab', folderPath });
  assert.equal(created.approvalPolicy, undefined);

  const askRoom = await roomsA.updateRoom(created.id, {
    approvalPolicy: 'ask',
  });
  assert.equal(askRoom.approvalPolicy, 'ask');

  const fullRoom = await roomsA.updateRoom(created.id, {
    approvalPolicy: 'full_access',
  });
  assert.equal(fullRoom.approvalPolicy, 'full_access');

  // Restarting on the SAME machine (dataA) keeps full_access because local grant exists.
  const restartedA = new RoomsService(sync, storeA);
  await restartedA.onModuleInit();
  assert.equal(restartedA.getRoom(created.id).approvalPolicy, 'full_access');

  // Reopening the same checked-out folder on another machine (dataB) without a local grant
  // must downgrade full_access to safe default 'auto'.
  const roomsB = new RoomsService(sync, storeB);
  const reopenedB = await roomsB.createRoom({ name: 'PolicyLab', folderPath });
  assert.equal(reopenedB.approvalPolicy, 'auto');

  // Invalid policy values must be rejected.
  await assert.rejects(
    roomsA.updateRoom(created.id, { approvalPolicy: 'yolo' }),
    /权限批准策略|approvalPolicy/,
  );

  // Switching back to auto revokes the local full_access grant.
  const autoRoom = await roomsA.updateRoom(created.id, {
    approvalPolicy: 'auto',
  });
  assert.equal(autoRoom.approvalPolicy, 'auto');

  // Manually tampering room.json on disk to full_access after revocation is also downgraded.
  const roomFile = join(folderPath, '.agent-office', 'room.json');
  const raw = JSON.parse(await readFile(roomFile, 'utf8'));
  raw.approvalPolicy = 'full_access';
  await writeFile(roomFile, JSON.stringify(raw, null, 2), 'utf8');
  const reloadedA = new RoomsService(sync, storeA);
  await reloadedA.onModuleInit();
  assert.equal(reloadedA.getRoom(created.id).approvalPolicy, 'auto');
});

test('Codex, Antigravity, and Factory enforce ask / auto / full_access and keep readOnlyReview strictly sandboxed', async (t) => {
  const baseReq = (approvalPolicy, extra = {}) => ({
    agent: {
      id: 'worker-1',
      name: '前端工程师',
      roleType: 'worker',
      provider: 'codex',
      model: 'test-model',
      title: 'Frontend',
      instructions: 'Implement UI.',
    },
    room: { id: 'room-1', folderPath: 'E:/proj', approvalPolicy },
    workingDir: 'E:/proj',
    prompt: 'Update login form',
    ...extra,
  });

  // 1. Codex
  const codexAsk = await runAdapter(t, CodexAdapter, baseReq('ask'), [
    { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
    { type: 'turn.completed' },
  ]);
  assert.equal(
    codexAsk.args[codexAsk.args.indexOf('-s') + 1],
    'workspace-write',
  );
  assert.ok(!codexAsk.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(codexAsk.args.includes('approval_policy="never"'));
  if (process.platform === 'win32') {
    assert.ok(codexAsk.args.includes('windows.sandbox="unelevated"'));
  }
  assert.match(codexAsk.stdinText, /请求批准/);

  const codexAuto = await runAdapter(t, CodexAdapter, baseReq('auto'), [
    { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
    { type: 'turn.completed' },
  ]);
  assert.equal(
    codexAuto.args[codexAuto.args.indexOf('-s') + 1],
    'workspace-write',
  );
  assert.ok(!codexAuto.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(codexAuto.args.includes('approval_policy="never"'));
  if (process.platform === 'win32') {
    assert.ok(codexAuto.args.includes('windows.sandbox="unelevated"'));
  }

  const codexFull = await runAdapter(t, CodexAdapter, baseReq('full_access'), [
    { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
    { type: 'turn.completed' },
  ]);
  assert.ok(codexFull.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!codexFull.args.includes('workspace-write'));
  assert.ok(!codexFull.args.includes('windows.sandbox="unelevated"'));

  const codexReview = await runAdapter(
    t,
    CodexAdapter,
    baseReq('full_access', { readOnlyReview: true }),
    [
      { type: 'item.completed', item: { type: 'agent_message', text: 'PASS' } },
      { type: 'turn.completed' },
    ],
  );
  assert.equal(codexReview.args[codexReview.args.indexOf('-s') + 1], 'read-only');
  assert.ok(!codexReview.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(codexReview.args.includes('approval_policy="never"'));
  if (process.platform === 'win32') {
    assert.ok(codexReview.args.includes('windows.sandbox="unelevated"'));
  }

  // 2. Antigravity
  const agyEvent = [
    {
      event: 'result',
      result: { status: 'SUCCESS', response: 'done', conversation_id: 'c1' },
    },
  ];
  const agyAsk = await runAdapter(t, AntigravityAdapter, baseReq('ask'), agyEvent);
  assert.equal(agyAsk.args[agyAsk.args.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(agyAsk.args.includes('--sandbox'));
  assert.ok(!agyAsk.args.includes('--dangerously-skip-permissions'));
  assert.match(agyAsk.args.join(' '), /请求批准/);

  const agyAuto = await runAdapter(t, AntigravityAdapter, baseReq('auto'), agyEvent);
  assert.equal(agyAuto.args[agyAuto.args.indexOf('--mode') + 1], 'auto');
  assert.ok(!agyAuto.args.includes('--dangerously-skip-permissions'));

  const agyFull = await runAdapter(
    t,
    AntigravityAdapter,
    baseReq('full_access'),
    agyEvent,
  );
  assert.equal(agyFull.args[agyFull.args.indexOf('--mode') + 1], 'auto');
  assert.ok(agyFull.args.includes('--dangerously-skip-permissions'));

  const agyReview = await runAdapter(
    t,
    AntigravityAdapter,
    baseReq('full_access', { readOnlyReview: true }),
    agyEvent,
  );
  assert.equal(agyReview.args[agyReview.args.indexOf('--mode') + 1], 'plan');
  assert.ok(agyReview.args.includes('--sandbox'));
  assert.ok(!agyReview.args.includes('--dangerously-skip-permissions'));

  // 3. Factory
  const factoryEvent = [{ type: 'completion', finalText: 'done', session_id: 's1' }];
  const factoryAsk = await runAdapter(t, FactoryAdapter, baseReq('ask'), factoryEvent);
  assert.equal(factoryAsk.args[factoryAsk.args.indexOf('--auto') + 1], 'low');
  assert.match(factoryAsk.stdinText, /请求批准/);

  const factoryFull = await runAdapter(
    t,
    FactoryAdapter,
    baseReq('full_access'),
    factoryEvent,
  );
  assert.equal(factoryFull.args[factoryFull.args.indexOf('--auto') + 1], 'high');

  const factoryReview = await runAdapter(
    t,
    FactoryAdapter,
    baseReq('full_access', { readOnlyReview: true }),
    factoryEvent,
  );
  assert.ok(!factoryReview.args.includes('--auto'));
  assert.equal(
    factoryReview.args[factoryReview.args.indexOf('--only-tools') + 1],
    'Read,Grep,Glob,LS',
  );
});

test('Antigravity stream-json result extraction skips step_update & truncated fragments and parses tool steps', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'office-agy-parse-'));
  const store = new StateStoreService(join(root, 'data'));
  t.after(async () => {
    store.onModuleDestroy();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const streamLines = [
    JSON.stringify({ event: 'init', conversation_id: 'conv-1' }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        step_index: 1,
        tool_name: 'read_file',
        state: 'DONE',
        tool_info: { parameters: { Path: 'E:/proj/src/login.tsx' } },
      },
    }),
    ':{"Path":"E:/proj/src/login.tsx","StartLine":1}}',
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: '## 登录页排查完成\n已修复验证码倒计时换行问题。',
        usage: { input_tokens: 1200, output_tokens: 340 },
      },
    }),
  ].join('\n');

  assert.equal(
    extractFinalMessage(streamLines),
    '## 登录页排查完成\n已修复验证码倒计时换行问题。',
  );

  // Even without a final result line, truncated JSON fragments must not leak into summary.
  assert.equal(
    extractFinalMessage('{"event":"init"}\n:{"Path":"E:/proj/a.ts"}}'),
    '',
  );

  // Verify extractTaskDetail reconstructs full response, tool step, and usage from spill log.
  const task = {
    id: 'task-agy-1',
    roomId: 'room-1',
    agentId: 'worker-1',
    agentName: '前端工程师',
    provider: 'antigravity',
    routeMode: 'delegated',
    prompt: '检查登录页',
    status: 'completed',
    createdAt: new Date().toISOString(),
  };
  const logPath = await store.initTaskSpillLog(root, task, 'gemini');
  await store.appendTaskSpillLog(logPath, streamLines, 'stdout');
  const detail = await store.extractTaskDetail({ ...task, logPath });
  assert.match(detail.fullResponse, /已修复验证码倒计时换行问题/);
  assert.ok(detail.steps.some((s) => s.title.includes('read_file')));
  assert.equal(detail.usage?.inputTokens, 1200);
  assert.equal(detail.usage?.outputTokens, 340);
});

test('RuntimeService.resolveLatestRoom never escalates approvalPolicy to full_access from untrusted disk room.json', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'office-resolve-policy-'));
  const folderPath = join(root, 'workspace');
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const runtime = new RuntimeService(
    gateway,
    store,
    new WorktreeService({ syncRoomToDir: async () => {} }),
    new WatchdogService(store, gateway),
  );
  t.after(async () => {
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const configDir = join(folderPath, '.agent-office');
  await mkdir(configDir, { recursive: true });
  const baseRoom = {
    id: 'room-sec',
    name: 'SecRoom',
    folderPath,
    leadAgentId: 'lead',
    agents: [
      { id: 'lead', name: '主管', roleType: 'lead', provider: 'codex' },
      { id: 'dev', name: '开发', roleType: 'worker', provider: 'codex' },
    ],
  };

  // 1. Untrusted disk room.json claiming full_access cannot escalate an auto/undefined room.
  await writeFile(
    join(configDir, 'room.json'),
    JSON.stringify({ ...baseRoom, approvalPolicy: 'full_access' }),
    'utf8',
  );
  assert.equal(
    runtime.resolveLatestRoom({ ...baseRoom, approvalPolicy: 'auto' })
      .approvalPolicy,
    'auto',
  );
  assert.equal(
    runtime.resolveLatestRoom({ ...baseRoom }).approvalPolicy,
    'auto',
  );

  // 2. Untrusted disk room.json claiming full_access cannot even weaken an 'ask' room to 'auto'.
  assert.equal(
    runtime.resolveLatestRoom({ ...baseRoom, approvalPolicy: 'ask' })
      .approvalPolicy,
    'ask',
  );

  // 3. Locally granted full_access stays full_access, and tightening on disk to ask/auto is honored.
  assert.equal(
    runtime.resolveLatestRoom({ ...baseRoom, approvalPolicy: 'full_access' })
      .approvalPolicy,
    'full_access',
  );
  await writeFile(
    join(configDir, 'room.json'),
    JSON.stringify({ ...baseRoom, approvalPolicy: 'ask' }),
    'utf8',
  );
  assert.equal(
    runtime.resolveLatestRoom({ ...baseRoom, approvalPolicy: 'full_access' })
      .approvalPolicy,
    'ask',
  );

  // 4. Invalid policy value on disk falls back to live room's policy.
  await writeFile(
    join(configDir, 'room.json'),
    JSON.stringify({ ...baseRoom, approvalPolicy: 'yolo' }),
    'utf8',
  );
  assert.equal(
    runtime.resolveLatestRoom({ ...baseRoom, approvalPolicy: 'ask' })
      .approvalPolicy,
    'ask',
  );

  // 5. End-to-end Fan-In / dependent task dispatch sees downgraded policy, never disk full_access.
  await writeFile(
    join(configDir, 'room.json'),
    JSON.stringify({ ...baseRoom, approvalPolicy: 'full_access' }),
    'utf8',
  );
  const seenPolicies = [];
  runtime.setAdapter('codex', {
    async runTask(req) {
      seenPolicies.push(req.room.approvalPolicy);
      return { success: true, output: 'ok' };
    },
    async stopTask() {},
  });
  const liveRoom = { ...baseRoom, approvalPolicy: 'ask' };
  const up = await runtime.dispatchTask(liveRoom, liveRoom.agents[1], {
    prompt: 'step 1',
    routeMode: 'delegated',
    isolateWorktree: false,
    async: false,
  });
  await runtime.dispatchTask(liveRoom, liveRoom.agents[1], {
    prompt: 'step 2',
    routeMode: 'delegated',
    dependsOn: [up.task.id],
    isolateWorktree: false,
    async: false,
  });
  assert.deepEqual(seenPolicies, ['ask', 'ask']);
});

test('Factory, Codex, and Antigravity adapters backfill CLI-emitted model when agent.model is unset', async (t) => {
  const unsetReq = {
    agent: {
      id: 'w1',
      name: 'Backend',
      roleType: 'worker',
      title: 'Backend',
      instructions: 'Implement API.',
    },
    room: { id: 'room-1', folderPath: 'E:/proj', approvalPolicy: 'auto' },
    workingDir: 'E:/proj',
    prompt: 'Add endpoint',
  };

  const factoryRes = await runAdapter(t, FactoryAdapter, unsetReq, [
    {
      type: 'system',
      subtype: 'init',
      session_id: 'fac-sess-1',
      model: 'gemini-4-neon',
    },
    {
      type: 'tool_call',
      toolName: 'Read',
      model: 'should-be-ignored-tool-field',
    },
    { type: 'completion', finalText: 'done', session_id: 'fac-sess-1' },
  ]);
  assert.equal(factoryRes.result.success, true);
  assert.equal(factoryRes.result.model, 'gemini-4-neon');

  const codexRes = await runAdapter(t, CodexAdapter, unsetReq, [
    {
      type: 'thread.started',
      thread_id: 'codex-thread-1',
      thread: { model: 'gpt-6.2-sol' },
    },
    { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
    { type: 'turn.completed' },
  ]);
  assert.equal(codexRes.result.success, true);
  assert.equal(codexRes.result.model, 'gpt-6.2-sol');

  const agyRes = await runAdapter(t, AntigravityAdapter, unsetReq, [
    { event: 'init', init: { model: 'gemini-4-carbon-high' } },
    {
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'done',
        conversation_id: 'agy-conv-1',
      },
    },
  ]);
  assert.equal(agyRes.result.success, true);
  assert.equal(agyRes.result.model, 'gemini-4-carbon-high');
});
