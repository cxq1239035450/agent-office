import './fixtures/local-only.cjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const {
  StateStoreService,
  SCHEMA_VERSION,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  WatchdogService,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');
const {
  saveDispatch,
  DispatchRestart,
} = require('../apps/server/dist/runtime/dispatch-restart.js');
const at = '2026-05-10T10:00:00.000Z';

async function until(predicate) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for ' + predicate);
    await delay(15);
  }
}

function schemaVersion(f) {
  const db = new DatabaseSync(join(f.data, 'agent-office.sqlite'));
  try {
    return db.prepare('PRAGMA user_version').get().user_version;
  } finally {
    db.close();
  }
}

async function fixture(t) {
  const folderPath = mkdtempSync(join(tmpdir(), 'agent-office-restart-'));
  const data = join(folderPath, 'data');
  const agent = {
    id: 'writer',
    name: 'Writer',
    roleType: 'worker',
    title: 'Engineer',
    provider: 'codex',
    model: 'model-a',
    mcpServers: ['engine'],
    skills: [],
    instructions: 'Implement the task',
  };
  const room = {
    id: 'demo',
    leadAgentId: 'lead',
    folderPath,
    agents: [agent],
    mcpServers: [
      {
        name: 'engine',
        transport: 'stdio',
        command: 'example',
        args: ['private-argument'],
        enabled: true,
      },
    ],
    skills: [],
  };
  const gateway = { broadcast() {}, invalidate() {} };
  const f = { room, agent, data };
  const worktrees = new WorktreeService({ syncRoomToDir: async () => {} });
  f.calls = [];
  f.open = async () => {
    const store = (f.store = new StateStoreService(data));
    await store.onModuleInit();
    const runtime = (f.runtime = new RuntimeService(
      gateway,
      store,
      worktrees,
      new WatchdogService(store, gateway),
      {
        buildPromptContext: async () => ({}),
        extractAndPersistPostTaskReflection: async () => ({
          cleanedOutput: 'ok',
          notesAdded: 0,
        }),
      },
    ));
    runtime.setAdapter('codex', {
      async runTask(req) {
        f.calls.push(req);
        req.onSessionId?.(req.sessionId ?? 'new-' + req.taskId);
        await delay(15);
        return { success: true, output: 'ok' };
      },
    });
  };
  f.close = async () => {
    await f.runtime.onModuleDestroy();
    f.store.onModuleDestroy();
  };
  f.insert = (id, status, extra = {}, legacy = false) => {
    const task = {
      id,
      prompt: 'do ' + id,
      status,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      provider: agent.provider,
      model: agent.model,
      routeMode: 'pass_through',
      createdAt: at,
      heartbeatAt: at,
      ...extra,
    };
    return f.store.createTask(
      task,
      legacy
        ? undefined
        : saveDispatch({
            room,
            agent,
            dto: { isolateWorktree: false, autoWakeLead: false },
            collaboration: task.collaboration,
          }),
    );
  };
  await f.open();
  t.after(async () => {
    await f.close();
    rmSync(folderPath, { recursive: true, force: true, maxRetries: 5 });
  });
  return f;
}

test('restart preserves original rows and FIFO order without reusing the interrupted thread', async (t) => {
  const f = await fixture(t);
  f.insert('before', 'running', { sessionId: 'live' });
  f.store.upsertAgentSession({
    roomId: f.room.id,
    agentId: f.agent.id,
    sessionId: 'live',
    updatedAt: at,
  });
  f.insert('z-first', 'queued');
  f.insert('a-second', 'queued');
  const old = f.store.getTask('z-first');
  assert.equal(old.dispatch, undefined);
  assert.ok(
    !JSON.stringify(f.store.dispatchSettings(old.id)).includes(
      'private-argument',
    ),
  );
  await f.close();
  await f.open();
  assert.equal(f.store.getTask('before').status, 'interrupted');
  await Promise.all([
    f.runtime.restoreQueuedTasks([f.room]),
    f.runtime.restoreQueuedTasks([f.room]),
  ]);
  await until(() => f.store.getTask('a-second').status === 'completed');
  assert.deepEqual(
    f.calls.map((req) => req.taskId),
    ['z-first', 'a-second'],
  );
  assert.equal(f.calls[0].sessionId, undefined);
  assert.equal(f.calls[1].sessionId, 'new-z-first');
  assert.equal(f.store.getTask('z-first').createdAt, old.createdAt);
  assert.equal(f.store.getTask('before').status, 'interrupted');
});

test('two clients cannot resume the same row, and early CLI session IDs survive completion', async (t) => {
  const f = await fixture(t);
  const row = f.insert('before', 'running', { sessionId: 'live' });
  f.store.recoverInterruptedTasks();
  assert.equal(
    f.store.updateTask(row.id, { status: 'completed' }).status,
    'interrupted',
  );
  assert.throws(() => f.runtime.resumeTask({ ...f.room, id: 'other' }, row.id));
  const attempts = await Promise.allSettled([
    f.runtime.resumeTask(f.room, row.id),
    f.runtime.resumeTask(f.room, row.id),
  ]);
  assert.deepEqual(
    attempts.map((r) => r.status),
    ['fulfilled', 'rejected'],
  );
  await until(() => f.store.getTask(row.id).status === 'completed');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].sessionId, 'live');
  assert.match(f.calls[0].prompt, /原审批已失效/);
  assert.equal(f.store.getTask(row.id).sessionId, 'live');
  await assert.rejects(f.runtime.resumeTask(f.room, row.id));
  assert.throws(() => f.runtime.dismissInterrupted(f.room, row.id));
});

test('pause unknown pre-upgrade settings, pending approval, review, rework and controller stages without replay', async (t) => {
  const f = await fixture(t);
  f.insert('legacy', 'queued', {}, true);
  f.insert('owner', 'completed', {
    review: { status: 'reviewing', updatedAt: at },
  });
  f.insert('review', 'queued', { reviewOf: 'owner' });
  f.insert('repair', 'running', { reworkOf: 'owner' });
  f.insert('stage', 'queued', {
    parentTaskId: 'other',
    collaboration: {
      mode: 'parallel',
      memberIds: ['writer'],
      step: { kind: 'work' },
    },
  });
  f.insert('approval', 'waiting_approval');
  f.store.createApproval({
    id: 'q1',
    roomId: f.room.id,
    agentId: 'writer',
    agentName: 'Writer',
    taskId: 'approval',
    question: 'Continue?',
    createdAt: at,
    status: 'pending',
    expiresAt: '2100-01-01T00:00:00Z',
  });
  await f.close();
  await f.open();
  await f.runtime.restoreQueuedTasks([f.room]);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.getTask('owner').review.status, 'blocked');
  for (const id of ['legacy', 'review', 'repair', 'stage', 'approval'])
    assert.equal(f.store.getTask(id).status, 'interrupted');
  for (const id of ['review', 'repair', 'stage'])
    await assert.rejects(f.runtime.resumeTask(f.room, id));
  assert.equal(
    f.store.listRoomApprovals(f.room.id, false)[0].status,
    'rejected',
  );
  f.runtime.dismissInterrupted(f.room, 'approval');
  assert.equal(f.store.getTask('approval').status, 'cancelled');
  assert.equal(f.store.recoverInterruptedTasks(), 0);
});

test('migration of a pre-release database is idempotent and never guesses missing permissions', async (t) => {
  const f = await fixture(t);
  f.insert('old', 'queued');
  await f.close();
  const db = new DatabaseSync(join(f.data, 'agent-office.sqlite'));
  try {
    // Files written before schema versioning carry version 0.
    db.exec(
      'ALTER TABLE tasks DROP COLUMN dispatch_json; ALTER TABLE tasks DROP COLUMN started_at; PRAGMA user_version = 0;',
    );
  } finally {
    db.close();
  }
  await f.open();
  assert.equal(f.store.getTask('old').status, 'interrupted');
  assert.match(f.store.getTask('old').error, /旧版/);
  assert.ok(f.store.claimInterrupted('old', f.room.id));
  assert.equal(f.store.claimInterrupted('old', f.room.id), false);
  await f.close();
  assert.equal(schemaVersion(f), SCHEMA_VERSION);
  await f.open();
  assert.equal(f.store.getTask('old').status, 'interrupted');
});

test('a new database is stamped with the schema version and a newer stamp is left alone', async (t) => {
  const f = await fixture(t);
  f.insert('kept', 'completed');
  await f.close();
  assert.ok(SCHEMA_VERSION >= 1);
  assert.equal(schemaVersion(f), SCHEMA_VERSION);
  const db = new DatabaseSync(join(f.data, 'agent-office.sqlite'));
  try {
    db.exec('PRAGMA user_version = 99');
  } finally {
    db.close();
  }
  await f.open();
  assert.equal(f.store.getTask('kept').status, 'completed');
  f.insert('later', 'completed');
  await f.close();
  assert.equal(schemaVersion(f), 99);
});

for (const [reason, mutate] of [
  ['a missing room', () => []],
  ['a removed agent', (f) => [{ ...f.room, agents: [] }]],
  [
    'a new model',
    (f) => [{ ...f.room, agents: [{ ...f.agent, model: 'model-b' }] }],
  ],
  [
    'changed tool credentials',
    (f) => [
      {
        ...f.room,
        mcpServers: [{ ...f.room.mcpServers[0], args: ['new-value'] }],
      },
    ],
  ],
  [
    'an expanded permission policy',
    (f) => [{ ...f.room, approvalPolicy: 'full_access' }],
  ],
  [
    'a new execution directory',
    (f) => [{ ...f.room, folderPath: join(f.room.folderPath, 'other') }],
  ],
]) {
  test('cold start holds the queue after ' + reason, async (t) => {
    const f = await fixture(t);
    f.insert('queued', 'queued');
    await f.runtime.restoreQueuedTasks(mutate(f));
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.getTask('queued').status, 'interrupted');
    await f.runtime.resumeTask(f.room, 'queued');
    await until(() => f.store.getTask('queued').status === 'completed');
    assert.equal(f.calls.length, 1);
  });
}

test('a deferred assignment never runs until its interrupted upstream is accepted', async (t) => {
  const f = await fixture(t);
  f.insert('upstream', 'running');
  f.insert('dependent', 'queued', {
    routeMode: 'delegated',
    dependsOn: ['upstream'],
  });
  await f.close();
  await f.open();
  await f.runtime.restoreQueuedTasks([f.room]);
  assert.equal(f.store.getTask('dependent').status, 'queued');
  assert.equal(f.calls.length, 0);
  await f.runtime.resumeTask(f.room, 'upstream');
  await until(() => f.store.getTask('dependent').status === 'completed');
  assert.deepEqual(
    f.calls.map((r) => r.taskId),
    ['upstream', 'dependent'],
  );
});

test('dismissing an interrupted upstream ends dependency waits without calling the model', async (t) => {
  const f = await fixture(t);
  f.insert('upstream', 'running');
  f.insert('dependent', 'queued', {
    routeMode: 'delegated',
    dependsOn: ['upstream'],
  });
  await f.close();
  await f.open();
  await f.runtime.restoreQueuedTasks([f.room]);
  f.runtime.dismissInterrupted(f.room, 'upstream');
  await until(() => f.store.getTask('dependent').status === 'failed');
  assert.equal(f.calls.length, 0);
});

test('controller recovery uses one new trace and rejects a competing continuation or dismissal', async (t) => {
  const f = await fixture(t);
  const lead = { ...f.agent, id: 'lead', roleType: 'lead' };
  f.room.agents.push(lead);
  const options = { mode: 'pipeline', memberIds: ['writer', 'second'] };
  const trace = { ...options, pipeline: options };
  const task = {
    ...f.insert('template', 'completed'),
    id: 'goal',
    agentId: 'lead',
    routeMode: 'router',
    status: 'interrupted',
    collaboration: trace,
  };
  f.store.createTask(
    task,
    saveDispatch({
      room: f.room,
      agent: lead,
      dto: { collaboration: options },
      collaboration: trace,
    }),
  );
  let unlock;
  const held = new Promise((resolve) => {
    unlock = resolve;
  });
  const restart = new DispatchRestart(
    f.store,
    async (_room, _agent, dto, existing) => {
      assert.equal(existing, undefined);
      assert.equal(dto.collaboration.resumeFrom, task.id);
      await held;
      return { task: { ...task, id: 'new-trace' } };
    },
  );
  const pending = restart.resume(f.room, task);
  try {
    await assert.rejects(restart.resume(f.room, task));
    assert.throws(() => restart.assertPaused(f.store.getTask(task.id)));
  } finally {
    unlock();
  }
  assert.equal((await pending).task.id, 'new-trace');
  assert.equal(f.store.getTask(task.id).status, 'cancelled');
});
