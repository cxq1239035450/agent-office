import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const require = createRequire(import.meta.url);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const serverEntry = join(repoRoot, 'apps', 'server', 'dist', 'main.js');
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
  SnapshotService,
} = require('../apps/server/dist/gateway/snapshot.service.js');
const { RoomsService } = require('../apps/server/dist/rooms/rooms.service.js');
const {
  buildOrchestratorMcpOverrides,
} = require('../apps/server/dist/runtime/codex.adapter.js');
const {
  getServerSessionToken,
} = require('../apps/server/dist/common/local-auth.js');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate, message, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-regression-'));
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {}, invalidate() {} };
  const watchdog = new WatchdogService(store, gateway);
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async () => ({
      cleanedOutput: 'done',
      notesAdded: 0,
    }),
    recordApprovalFeedback: async () => {},
  };
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const runtime = new RuntimeService(
    gateway,
    store,
    worktree,
    watchdog,
    memory,
  );
  const agent = {
    id: 'worker',
    name: 'worker',
    provider: 'codex',
    roleType: 'worker',
  };
  const room = {
    id: 'room',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [agent],
    updatedAt: new Date().toISOString(),
  };
  t.after(() => {
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store, gateway, watchdog, runtime, worktree, room, agent };
}

test('a live CLI announces a durable checkpoint before its final frame', async (t) => {
  const { runtime, store, room, agent } = fixture(t);
  let proceed;
  const held = new Promise((resolve) => {
    proceed = resolve;
  });
  runtime.setAdapter('codex', {
    async runTask(req) {
      req.onSessionId('early-session');
      await held;
      return { success: true, output: 'done' };
    },
  });
  const { task } = await runtime.dispatchTask(room, agent, {
    async: true,
    isolateWorktree: false,
    prompt: 'stream session',
  });
  try {
    await waitFor(
      () => store.getTask(task.id).sessionId === 'early-session',
      'checkpoint was not written',
    );
    assert.equal(store.getTask(task.id).status, 'running');
  } finally {
    proceed();
  }
  await waitFor(
    () => store.getTask(task.id).status === 'completed',
    'task did not complete',
  );
  assert.equal(store.getTask(task.id).sessionId, 'early-session');
});

test('cleanup cannot remove an interrupted worktree using an older task sharing its checkout', async (t) => {
  const { runtime, store, room, agent, worktree, root } = fixture(t);
  let removed = false;
  worktree.removeWorktree = async () => {
    removed = true;
    return { removed: true };
  };
  const now = new Date().toISOString();
  const saved = {
    roomId: room.id,
    agentId: agent.id,
    agentName: agent.name,
    provider: agent.provider,
    routeMode: 'pass_through',
    worktreePath: join(root, 'tree'),
    prompt: 'preserve changes',
    createdAt: now,
    heartbeatAt: now,
  };
  store.createTask({ ...saved, id: 'previous', status: 'completed' });
  store.createTask({ ...saved, id: 'current', status: 'interrupted' });
  await assert.rejects(
    runtime.cleanupTaskWorktree(room, 'previous'),
    /中断任务/,
  );
  assert.equal(removed, false);
  runtime.dismissInterrupted(room, 'current');
  assert.equal(
    (await runtime.cleanupTaskWorktree(room, 'previous')).removed,
    true,
  );
});

test('simultaneous same-agent dispatches serialize and preserve session handoff', async (t) => {
  const { runtime, room, agent } = fixture(t);
  let active = 0,
    max = 0;
  const sessions = [];
  runtime.setAdapter('codex', {
    runTask: async (req) => {
      sessions.push(req.sessionId);
      active++;
      max = Math.max(max, active);
      await delay(25);
      active--;
      return { success: true, output: 'done', sessionId: 'session-one' };
    },
    stopTask: async () => {},
  });
  await Promise.all(
    ['first', 'second'].map((prompt) =>
      runtime.dispatchTask(room, agent, {
        prompt,
        isolateWorktree: false,
        async: false,
      }),
    ),
  );
  assert.equal(max, 1);
  assert.deepEqual(sessions, [undefined, 'session-one']);
});

test('setup failure releases reservation for subsequent tasks', async (t) => {
  const { runtime, room, agent, store } = fixture(t);
  const original = store.initTaskSpillLog.bind(store);
  let first = true;
  store.initTaskSpillLog = async (...args) => {
    if (first) {
      first = false;
      throw Error('disk failure');
    }
    return original(...args);
  };
  runtime.setAdapter('codex', {
    runTask: async () => ({ success: true, output: 'done' }),
    stopTask: async () => {},
  });
  await assert.rejects(
    runtime.dispatchTask(room, agent, {
      prompt: 'fail',
      isolateWorktree: false,
    }),
    /disk failure/,
  );
  const result = await runtime.dispatchTask(room, agent, {
    prompt: 'retry',
    isolateWorktree: false,
  });
  assert.equal(result.task.status, 'completed');
});

test('tool timeout persists stalled before CLI close and releases the employee queue', async (t) => {
  const { runtime, room, agent, watchdog } = fixture(t);
  let finish;
  let signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  runtime.setAdapter('codex', {
    runTask: (_request, _event, output) =>
      new Promise((resolve) => {
        finish = resolve;
        output(
          JSON.stringify({
            type: 'item.started',
            item: { id: 'command', type: 'command_execution' },
          }) + '\n',
          'stdout',
        );
        signalStarted();
      }),
    stopTask: async () =>
      finish({ success: false, output: '', error: 'process killed' }),
  });
  const pending = runtime.dispatchTask(room, agent, {
    prompt: 'long tool',
    isolateWorktree: false,
    async: false,
  });
  await started;
  await watchdog.scanOnce(Date.now() + watchdog.toolTimeoutMs + 1);
  const result = await pending;
  assert.equal(result.task.status, 'stalled');
  assert.match(result.task.error, /工具执行超过/);
  runtime.setAdapter('codex', {
    runTask: async () => ({ success: true, output: 'retry done' }),
    stopTask: async () => {},
  });
  const retry = await runtime.dispatchTask(room, agent, {
    prompt: 'retry',
    isolateWorktree: false,
    async: false,
  });
  assert.equal(retry.task.status, 'completed');
});

function waitingFixture(t) {
  const f = fixture(t);
  f.store.createTask({
    id: 'task',
    roomId: 'room',
    agentId: 'worker',
    agentName: 'worker',
    provider: 'codex',
    routeMode: 'pass_through',
    prompt: 'test',
    status: 'running',
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  });
  f.watchdog.register({
    taskId: 'task',
    roomId: 'room',
    agentId: 'worker',
    provider: 'codex',
    onStall: () => {},
  });
  return f;
}

test('nonblocking approval resolves task and unpauses watchdog; resolution is idempotent', async (t) => {
  const f = waitingFixture(t);
  const a = await f.runtime.requestApproval(f.room, f.agent, {
    question: 'continue?',
    taskId: 'task',
    wait: false,
  });
  f.runtime.resolveApproval(f.room, a.id, 'approved');
  assert.equal(f.store.getTask('task').status, 'running');
  assert.equal(f.watchdog.watched.get('task').pausedForApproval, false);
  assert.equal(
    f.runtime.resolveApproval(f.room, a.id, 'rejected').status,
    'approved',
  );
});

test('blocking approval timeout closes pending approval and resumes watchdog', async (t) => {
  const f = waitingFixture(t);
  const a = await f.runtime.requestApproval(f.room, f.agent, {
    question: 'continue?',
    taskId: 'task',
    timeoutMs: 1000,
  });
  assert.equal(a.status, 'expired');
  assert.equal(f.store.listRoomApprovals('room', true).length, 0);
  assert.equal(f.watchdog.watched.get('task').pausedForApproval, false);
});

function mergeFixture(t) {
  const f = fixture(t);
  const wt = join(f.root, '.agent-office', 'worktrees', 'worker');
  mkdirSync(wt, { recursive: true });
  writeFileSync(
    join(wt, '.agent-office-wt.json'),
    JSON.stringify({ baseCommit: 'baseline' }),
  );
  writeFileSync(join(wt, 'file.txt'), 'worker');
  f.worktree.listChangedFiles = async () => [{ status: 'M', path: 'file.txt' }];
  f.worktree.readGitBlobAtCommit = async () => Buffer.from('base');
  return { ...f, wt };
}

test('main deletion versus worker modification blocks merge without recreating file', async (t) => {
  const f = mergeFixture(t);
  const result = await f.worktree.applyWorktreeChangesToMain(
    f.root,
    f.wt,
    'task',
  );
  assert.equal(result.merged, false);
  assert.ok(result.conflicts.length);
  assert.equal(existsSync(join(f.root, 'file.txt')), false);
});

test('rollback refuses subsequent user edits and preserves backup for recovery', async (t) => {
  const f = mergeFixture(t);
  writeFileSync(join(f.root, 'file.txt'), 'base');
  assert.equal(
    (await f.worktree.applyWorktreeChangesToMain(f.root, f.wt, 'task')).merged,
    true,
  );
  writeFileSync(join(f.root, 'file.txt'), 'later user edit');
  const result = await f.worktree.rollbackWorktreeMerge(f.root, 'task');
  assert.equal(result.rolledBack, false);
  assert.equal(
    readFileSync(join(f.root, 'file.txt'), 'utf8'),
    'later user edit',
  );
  assert.ok(
    existsSync(
      join(
        f.root,
        '.agent-office',
        'backups',
        'merges',
        'task',
        'manifest.json',
      ),
    ),
  );
});

test('snapshot projects terminal states and pending approvals; terminal tasks cannot be revived', async (t) => {
  const f = waitingFixture(t);
  const snapshots = new SnapshotService(
    { listRooms: () => [f.room] },
    f.store,
    f.gateway,
  );
  const a = await f.runtime.requestApproval(f.room, f.agent, {
    question: 'continue?',
    taskId: 'task',
    wait: false,
  });
  let snap = snapshots.getSnapshot();
  assert.equal(snap.agentStates['room:worker'].status, 'waiting_approval');
  assert.equal(snap.approvals.length, 1);
  f.runtime.resolveApproval(f.room, a.id, 'approved');
  f.store.updateTask('task', { status: 'completed' });
  f.store.updateTask('task', { status: 'running' });
  snap = snapshots.getSnapshot();
  assert.equal(snap.agentStates['room:worker'].status, 'idle');
  assert.equal(snap.tasks[0].status, 'completed');
  assert.equal(snap.approvals.length, 0);
});

test('fresh and restarted ephemeral-port server refreshes persisted MCP URLs and enforces session token + loopback guards', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-port-regression-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 2; i++) {
    const env = { ...process.env, PORT: '0', AGENT_OFFICE_DATA_DIR: root };
    delete env.AGENT_OFFICE_SERVER_URL;
    delete env.AGENT_OFFICE_SESSION_TOKEN;
    const child = spawn(
      process.execPath,
      ['--require', './tests/fixtures/local-only.cjs', serverEntry],
      {
        cwd: repoRoot,
        env,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', (b) => (stderr += b));
    // A cold Nest boot can take well over 15s while the whole suite runs in parallel. The timer
    // only bounds startup; killing the child after readiness would surface as a bogus "fetch failed".
    let startupTimer;
    const startupTimeout = new Promise((_, reject) => {
      startupTimer = setTimeout(
        () => reject(Error('server not ready within 60s: ' + stderr)),
        60_000,
      );
    });
    try {
      const ready = await Promise.race([
        once(child, 'message').then(([m]) => m),
        exited.then(() => {
          throw Error('server exited: ' + stderr);
        }),
        startupTimeout,
      ]).finally(() => clearTimeout(startupTimer));
      const config = JSON.parse(
        readFileSync(
          join(root, 'workspaces', 'core-hub', '.agents', 'mcp_config.json'),
          'utf8',
        ),
      );
      const mcpEnv = config.mcpServers['agent-office-orchestrator'].env;
      assert.equal(mcpEnv.AGENT_OFFICE_SERVER_URL, ready.url);
      assert.notEqual(ready.port, 0);
      const health = await (
        await fetch(`${ready.url}/api/health?fast=1`)
      ).json();
      assert.ok(health.sessionToken && health.sessionToken.length >= 32);
      assert.equal(mcpEnv.AGENT_OFFICE_SESSION_TOKEN, health.sessionToken);
      const noTokenRes = await fetch(`${ready.url}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(noTokenRes.status, 401);
      const badOriginRes = await fetch(`${ready.url}/api/rooms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'X-Agent-Office-Token': health.sessionToken,
        },
        body: '{}',
      });
      assert.equal(badOriginRes.status, 403);
    } finally {
      if (child.connected) child.send({ type: 'agent-office:shutdown' });
      else child.kill();
      const forceKill = setTimeout(() => child.kill(), 15_000);
      await exited;
      clearTimeout(forceKill);
    }
  }
});

test('different agents execute concurrently while each retains its own queue', async (t) => {
  const f = fixture(t);
  let active = 0,
    max = 0;
  f.runtime.setAdapter('codex', {
    runTask: async () => {
      active++;
      max = Math.max(max, active);
      await delay(40);
      active--;
      return { success: true, output: 'done' };
    },
    stopTask: async () => {},
  });
  await Promise.all(
    [f.agent, { ...f.agent, id: 'other' }].map((agent) =>
      f.runtime.dispatchTask(f.room, agent, {
        prompt: 'parallel',
        isolateWorktree: false,
      }),
    ),
  );
  assert.equal(max, 2);
});

test('snapshot notifications observe committed state and retain old active tasks', (t) => {
  const f = waitingFixture(t);
  const snapshots = new SnapshotService(
    { listRooms: () => [f.room] },
    f.store,
    f.gateway,
  );
  let observed;
  f.gateway.invalidate = () => {
    observed = snapshots.getSnapshot();
  };
  snapshots.onModuleInit();
  t.after(() => snapshots.onModuleDestroy());
  const base = f.store.getTask('task');
  for (let i = 0; i < 55; i++) {
    f.store.createTask({
      ...base,
      id: 'done-' + i,
      status: 'completed',
      createdAt: new Date(Date.now() + i + 1).toISOString(),
    });
  }
  f.store.updateTask('task', { status: 'waiting_approval' });
  assert.ok(observed.tasks.some((tk) => tk.id === 'task'));
  assert.equal(observed.agentStates['room:worker'].status, 'waiting_approval');
  assert.equal(observed.revision, f.store.revision);
});

test('a busy studio preserves quiet members, review provenance, and the actual slot owner', (t) => {
  const f = waitingFixture(t);
  const base = f.store.getTask('task');
  f.room.agents.push(
    { ...f.agent, id: 'lead', roleType: 'lead' },
    { ...f.agent, id: 'qa' },
  );
  const snapshots = new SnapshotService(
    { listRooms: () => [f.room] },
    f.store,
    f.gateway,
  );
  const add = (id, order, patch = {}) =>
    f.store.createTask({
      ...base,
      status: 'completed',
      createdAt: new Date(Date.now() + order).toISOString(),
      ...patch,
      id,
    });
  add('parent', 1, { agentId: 'lead', routeMode: 'router', status: 'running' });
  add('original', 2, {
    parentTaskId: 'parent',
    routeMode: 'delegated',
    review: { status: 'superseded', reworkTaskId: 'fix' },
  });
  add('fix', 3, {
    reworkOf: 'original',
    review: { status: 'reviewing', reviewTaskId: 'report' },
  });
  add('report', 4, {
    agentId: 'qa',
    reviewOf: 'fix',
    parentTaskId: 'fix',
    routeMode: 'delegated',
  });
  for (let i = 0; i < 55; i++) add('new-' + i, i + 5);
  add('first-in-queue', 60, { status: 'queued' });
  add('second-in-queue', 61, { status: 'queued' });
  const snapshot = snapshots.getSnapshot();
  assert.equal(snapshot.agentStates['room:lead'].status, 'delegating');
  assert.equal(snapshot.agentStates['room:worker'].taskId, 'task');
  assert.equal(snapshot.agentStates['room:qa'].taskId, 'report');
  for (const id of ['original', 'fix', 'report', 'task'])
    assert.ok(snapshot.tasks.some((task) => task.id === id));
  assert.ok(!snapshot.tasks.some((task) => task.id === 'new-0'));
  f.store.updateTask('task', { status: 'completed' });
  assert.equal(
    snapshots.getSnapshot().agentStates['room:worker'].taskId,
    'first-in-queue',
  );
});

test('a supervisor cannot delegate to its own queue or wait on itself', async (t) => {
  const f = waitingFixture(t);
  const lead = { ...f.agent, id: 'lead', roleType: 'lead' };
  f.room.agents.push(lead);
  f.store.createTask({
    ...f.store.getTask('task'),
    id: 'router',
    agentId: lead.id,
    routeMode: 'router',
  });
  await assert.rejects(
    f.runtime.dispatchTask(f.room, lead, {
      prompt: 'loop',
      routeMode: 'delegated',
    }),
    /只能派单给专员/,
  );
  await assert.rejects(
    f.runtime.waitForTasks(f.room, {
      taskIds: ['router'],
      waiterTaskId: 'router',
    }),
    /不能等待当前任务自身/,
  );
  assert.equal(f.store.listActiveTasks().length, 2);
});

test('zero-change delegated worker task auto-reclaims ephemeral git worktree and branch', async (t) => {
  const f = fixture(t);
  const removed = [];
  f.worktree.prepareWorkerWorkspace = async () => ({
    workingDir: join(f.root, '.agent-office', 'worktrees', 'w1'),
    isolated: true,
    worktreePath: join(f.root, '.agent-office', 'worktrees', 'w1'),
    worktreeBranch: 'agent-office/worker/12345678',
  });
  f.worktree.verifiedChanges = async () => [];
  f.worktree.removeWorktree = async (folder, wtPath, branch) => {
    removed.push({ folder, wtPath, branch });
    return { removed: true };
  };
  f.runtime.setAdapter('codex', {
    runTask: async () => ({ success: true, output: 'readonly ok' }),
    stopTask: async () => {},
  });
  const { task } = await f.runtime.dispatchTask(f.room, f.agent, {
    prompt: 'audit',
    routeMode: 'delegated',
    isolateWorktree: true,
    async: false,
  });
  assert.equal(removed.length, 1);
  assert.equal(removed[0].branch, 'agent-office/worker/12345678');
  assert.equal(task.worktreePath, undefined);
  assert.equal(task.worktreeBranch, undefined);
});

test('fork-join barrier wakeup reads updated Lead model from disk room.json', async (t) => {
  const f = fixture(t);
  const lead = {
    id: 'lead',
    name: 'Lead',
    provider: 'codex',
    model: 'gpt-old',
    roleType: 'lead',
    instructions: 'lead',
    skills: [],
    mcpServers: [],
  };
  const roomWithLead = { ...f.room, agents: [lead, f.agent] };
  mkdirSync(join(f.root, '.agent-office'), { recursive: true });
  writeFileSync(
    join(f.root, '.agent-office', 'room.json'),
    JSON.stringify(roomWithLead),
  );
  const modelsSeen = [];
  let releaseWorker;
  const workerGate = new Promise((r) => {
    releaseWorker = r;
  });
  f.runtime.setAdapter('codex', {
    runTask: async (req) => {
      modelsSeen.push({ agentId: req.agent.id, model: req.agent.model });
      if (req.agent.id === 'worker') {
        await workerGate;
        return { success: true, output: 'worker done' };
      }
      return { success: true, output: 'lead done', sessionId: 'lead-sess' };
    },
    stopTask: async () => {},
  });
  const parentRes = await f.runtime.dispatchTask(roomWithLead, lead, {
    prompt: 'coordinate',
    routeMode: 'router',
    isolateWorktree: false,
    async: true,
  });
  await waitFor(
    () => f.store.getTask(parentRes.task.id)?.status === 'completed',
    'Lead parent task should complete before the child is dispatched',
  );
  const childPromise = f.runtime.dispatchTask(roomWithLead, f.agent, {
    prompt: 'subtask',
    routeMode: 'delegated',
    parentTaskId: parentRes.task.id,
    isolateWorktree: false,
    autoWakeLead: true,
    async: false,
  });
  await waitFor(
    () => modelsSeen.some((m) => m.agentId === 'worker'),
    'Worker should start before room.json changes',
  );
  writeFileSync(
    join(f.root, '.agent-office', 'room.json'),
    JSON.stringify({
      ...roomWithLead,
      agents: [{ ...lead, model: 'gpt-updated-live' }, f.agent],
    }),
  );
  releaseWorker();
  await childPromise;
  await waitFor(
    () => modelsSeen.filter((m) => m.agentId === 'lead').length >= 2,
    'Lead should be woken after the worker finishes',
  );
  await delay(20);
  const leadRuns = modelsSeen.filter((m) => m.agentId === 'lead');
  assert.equal(leadRuns.length, 2);
  assert.equal(leadRuns[0].model, 'gpt-old');
  assert.equal(leadRuns[1].model, 'gpt-updated-live');
});

test('codex MCP CLI overrides include AGENT_OFFICE_SESSION_TOKEN for isolated worktrees', (t) => {
  const f = fixture(t);
  const token = getServerSessionToken();
  const flags = buildOrchestratorMcpOverrides(
    { room: f.room, agent: f.agent, prompt: 'check', taskId: 'task-99' },
    join(f.root, '.agent-office', 'worktrees', 'worker-task99'),
  );
  const expectedFlag = `mcp_servers.agent-office-orchestrator.env.AGENT_OFFICE_SESSION_TOKEN=${JSON.stringify(token)}`;
  assert.ok(
    flags.includes(expectedFlag),
    'Expected Codex -c override to inject AGENT_OFFICE_SESSION_TOKEN',
  );
});

test('zero-change delegated run does not store reclaimed worktree in session and manual cleanup clears DB fields', async (t) => {
  const f = fixture(t);
  const ptWt = join(f.root, '.agent-office', 'worktrees', 'worker-pt');
  const delWt = join(f.root, '.agent-office', 'worktrees', 'worker-del');
  let callIdx = 0;
  f.worktree.prepareWorkerWorkspace = async () => {
    callIdx += 1;
    return callIdx === 1
      ? {
          workingDir: ptWt,
          isolated: true,
          worktreePath: ptWt,
          worktreeBranch: 'agent-office/worker/pt',
        }
      : {
          workingDir: delWt,
          isolated: true,
          worktreePath: delWt,
          worktreeBranch: 'agent-office/worker/del',
        };
  };
  f.worktree.verifiedChanges = async (_, wtPath) =>
    wtPath === ptWt ? [{ status: 'M', path: 'page.tsx' }] : [];
  f.worktree.removeWorktree = async () => ({ removed: true });
  let runIdx = 0;
  f.runtime.setAdapter('codex', {
    runTask: async () => {
      runIdx += 1;
      return { success: true, output: 'ok', sessionId: `sess-${runIdx}` };
    },
    stopTask: async () => {},
  });

  const ptRes = await f.runtime.dispatchTask(f.room, f.agent, {
    prompt: 'direct chat',
    routeMode: 'pass_through',
    isolateWorktree: true,
    async: false,
  });
  await f.runtime.dispatchTask(f.room, f.agent, {
    prompt: 'readonly audit',
    routeMode: 'delegated',
    isolateWorktree: true,
    async: false,
  });

  const sessAfterReadonly = f.store.getAgentSession(f.room.id, f.agent.id);
  assert.equal(sessAfterReadonly.worktreePath, ptWt);

  const cleaned = await f.runtime.cleanupTaskWorktree(f.room, ptRes.task.id);
  assert.equal(cleaned.removed, true);
  assert.equal(f.store.getTask(ptRes.task.id).worktreePath, undefined);
  assert.equal(f.store.getTask(ptRes.task.id).worktreeBranch, undefined);
  assert.equal(
    f.store.getAgentSession(f.room.id, f.agent.id).worktreePath,
    undefined,
  );
  assert.equal(
    f.store.getAgentSession(f.room.id, f.agent.id).worktreeBranch,
    undefined,
  );
});

test('stopping a waiting_approval task auto-closes pending approvals and unblocks waiter', async (t) => {
  const f = waitingFixture(t);
  f.runtime.setAdapter('codex', {
    runTask: async () => ({ success: true, output: '' }),
    stopTask: async () => {},
  });
  const waitPromise = f.runtime.requestApproval(f.room, f.agent, {
    question: 'deploy?',
    taskId: 'task',
    wait: true,
    timeoutMs: 30000,
  });
  await delay(15);
  assert.equal(f.store.listRoomApprovals('room', true).length, 1);

  await f.runtime.stopAgentTask('codex', 'room', 'worker', 'task');
  const resolved = await waitPromise;
  assert.equal(resolved.status, 'rejected');
  assert.equal(f.store.listRoomApprovals('room', true).length, 0);
  assert.equal(f.store.getTask('task').status, 'cancelled');
});

test('room and agent mutations increment state revision and trigger snapshot invalidation', async (t) => {
  const f = fixture(t);
  const invalidations = [];
  f.gateway.invalidate = (rev) => invalidations.push(rev);
  const roomsService = new RoomsService(
    { syncRoom: async () => {}, syncRoomToDir: async () => {} },
    f.store,
    {
      ensureRoomMemoryInitialized: async () => {},
      ensureAgentMemoryInitialized: async () => {},
    },
  );
  const snapshots = new SnapshotService(roomsService, f.store, f.gateway);
  snapshots.onModuleInit();
  t.after(() => snapshots.onModuleDestroy());

  const wsFolder = join(f.root, 'ws-one');
  mkdirSync(wsFolder, { recursive: true });
  const created = await roomsService.createRoom({
    name: 'WS One',
    folderPath: wsFolder,
    leadProvider: 'codex',
  });
  assert.ok(invalidations.length >= 1);
  assert.equal(snapshots.getSnapshot().rooms.length, 1);

  const prevRev = f.store.revision;
  await roomsService.addAgent(created.id, {
    name: 'QA',
    title: 'QA',
    provider: 'codex',
    instructions: 'test',
  });
  assert.ok(f.store.revision > prevRev);
  assert.equal(snapshots.getSnapshot().rooms[0].agents.length, 2);
});
