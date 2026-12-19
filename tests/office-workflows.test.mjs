import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkflowService } from '../apps/server/dist/workflows/workflow.service.js';
import { WorkflowIndex } from '../apps/server/dist/workflows/workflow-index.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'native-workflow-'));
  const room = {
    id: 'r',
    folderPath: dir,
    leadAgentId: 'lead',
    agents: [
      { id: 'lead', name: 'Lead', roleType: 'lead' },
      { id: 'worker', name: 'Worker', roleType: 'worker' },
    ],
  };
  const tasks = new Map();
  const calls = [];
  const state = {
    dbPath: join(dir, 'test.sqlite'),
    getTask: (id) => tasks.get(id),
  };
  const runtime = {
    async dispatchTask(room, agent, dto, id) {
      calls.push({ id, agentId: agent.id, dto });
      const task = {
        id,
        roomId: room.id,
        agentId: agent.id,
        status: 'completed',
        summary: 'Done',
      };
      tasks.set(id, task);
      return { task };
    },
  };
  const open = () =>
    new WorkflowService({ getRoom: () => room }, runtime, state);
  let service = open();
  t.after(async () => {
    await service.onModuleDestroy();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    get service() {
      return service;
    },
    state,
    tasks,
    calls,
    async restart() {
      await service.onModuleDestroy();
      service = open();
    },
    async dispatched(id) {
      for (let i = 0; i < 200 && !tasks.has(id); i++) await delay(10);
      assert.ok(tasks.has(id), 'task was not dispatched');
      return tasks.get(id);
    },
  };
}

test('approval survives restart and racing decisions claim the same task only once', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.service.availability('r')).available, true);
  const run = await f.service.start('r', {
    prompt: 'test',
    requireApproval: true,
    workerId: 'worker',
  });
  assert.equal(run.status, 'suspended');
  assert.equal(f.calls.length, 0);
  await f.restart();
  const decisions = await Promise.allSettled(
    [1, 2].map(() => f.service.resume('r', run.id, { approved: true })),
  );
  assert.equal(
    decisions.filter((result) => result.status === 'fulfilled').length,
    1,
  );
  await f.dispatched(run.id);
  assert.equal((await f.service.get('r', run.id)).status, 'completed');
  assert.equal(f.calls[0].id, run.id);
  assert.equal(f.calls[0].dto.routeMode, 'pass_through');
  await assert.rejects(() => f.service.resume('r', run.id, { approved: true }));
  const rejected = await f.service.start('r', {
    prompt: 'reject',
    requireApproval: true,
  });
  await f.service.resume('r', rejected.id, {
    approved: false,
    comment: 'stop',
  });
  await f.restart();
  const saved = await f.service.get('r', rejected.id);
  assert.equal(saved.status, 'rejected');
  assert.equal(saved.summary, 'stop');
  assert.equal(f.calls.length, 1);
});

test('a failed input insert rolls back the run; interrupted launches are reconciled without replay', async (t) => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.state.dbPath);
  try {
    db.exec(
      "CREATE TRIGGER stop_input BEFORE INSERT ON office_workflow_inputs BEGIN SELECT RAISE(ABORT, 'no space'); END",
    );
    await assert.rejects(
      () => f.service.start('r', { prompt: 'test', requireApproval: true }),
      /no space/,
    );
    assert.deepEqual(await f.service.list('r'), []);
    db.exec('DROP TRIGGER stop_input');
  } finally {
    db.close();
  }
  const index = new WorkflowIndex(f.state.dbPath);
  try {
    for (const id of ['unclaimed', 'lost', 'persisted']) {
      index.create(id, { roomId: 'r', prompt: 'restart' }, 'Lead');
      if (id !== 'unclaimed') assert.equal(index.claimTask('r', id), true);
    }
    f.tasks.set('persisted', {
      id: 'persisted',
      roomId: 'r',
      status: 'completed',
      summary: 'Recovered',
    });
  } finally {
    index.close();
  }
  await f.restart();
  const runs = await f.service.list('r');
  assert.equal(runs.find((run) => run.id === 'persisted').summary, 'Recovered');
  for (const id of ['unclaimed', 'lost']) {
    const run = await f.service.get('r', id);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /中断/);
  }
  assert.equal(f.calls.length, 0);
});

function review(status, round = 1) {
  return {
    status,
    round,
    checks: [],
    issues: [],
    evidence: [],
    reviewerName: 'QA',
    updatedAt: new Date().toISOString(),
  };
}

test('workflow tracks live child execution and independent acceptance, ignoring unrelated tasks and old rounds', async (t) => {
  const f = await fixture(t);
  const { id } = await f.service.start('r', { prompt: 'translate' });
  await f.dispatched(id);
  const worker = {
    id: 'translation',
    roomId: 'r',
    status: 'queued',
    parentTaskId: id,
  };
  f.tasks.set(worker.id, worker);
  f.state.listChildTasks = () => [
    { ...worker, id: 'qa', reviewOf: worker.id, status: 'failed' },
    { ...worker, id: 'foreign', roomId: 'other', status: 'failed' },
    worker,
  ];
  const get = () => f.service.get('r', id);
  for (const status of ['queued', 'running', 'waiting_approval']) {
    worker.status = status;
    assert.equal((await get()).status, 'running');
  }
  worker.status = 'completed';
  for (const [stage, expected] of Object.entries({
    pending: 'reviewing',
    reviewing: 'reviewing',
    blocked: 'blocked',
    stale: 'blocked',
    changes_requested: 'changes_requested',
    reworking: 'reviewing',
  })) {
    worker.review = review(stage);
    const result = await get();
    assert.equal(result.status, expected);
    assert.equal(result.taskId, worker.id);
    assert.equal(result.review.status, stage);
  }
  worker.review = { ...review('superseded'), reworkTaskId: 'fixed' };
  const fixed = {
    id: 'fixed',
    roomId: 'other',
    reworkOf: worker.id,
    status: 'completed',
    review: review('passed', 2),
  };
  f.tasks.set('fixed', fixed);
  assert.equal((await get()).status, 'blocked');
  fixed.roomId = 'r';
  await f.restart();
  const [run] = await f.service.list('r');
  assert.equal(run.id, id);
  assert.equal(run.status, 'completed');
  assert.equal(run.taskId, fixed.id);
  assert.equal(run.review.round, 2);
  fixed.review = review('stale', 2);
  assert.equal((await get()).status, 'blocked');
  assert.equal(f.calls.length, 1);
});

test('direct worker review follows the latest rework, even without listChildTasks', async (t) => {
  const f = await fixture(t);
  const { id } = await f.service.start('r', {
    prompt: 'update website',
    workerId: 'worker',
  });
  const task = await f.dispatched(id);
  task.review = { ...review('superseded'), reworkTaskId: 'replacement' };
  f.tasks.set('replacement', {
    id: 'replacement',
    roomId: 'r',
    reworkOf: id,
    summary: 'new revision',
    status: 'completed',
    review: review('changes_requested', 2),
  });
  const run = await f.service.get('r', id);
  assert.equal(run.status, 'changes_requested');
  assert.equal(run.taskId, 'replacement');
  assert.equal(run.summary, 'new revision');
});
