import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');
const {
  WatchdogService,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');

const pass =
  '<office-review>{"verdict":"passed","issues":[],"evidence":["checked page.tsx against the requirement"]}</office-review>';
const fail =
  '<office-review>{"verdict":"changes_requested","issues":["page.tsx: missing product name"],"evidence":["heading missing"]}</office-review>';

function setup(t, outcomes, model = 'gpt-6.2-sol') {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-acceptance-'));
  const dir = join(root, 'repo');
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'page.tsx'), 'first\n');
  execFileSync('git', ['add', 'page.tsx'], { cwd: dir });
  execFileSync(
    'git',
    [
      '-c',
      'user.email=a@test.example',
      '-c',
      'user.name=Test',
      'commit',
      '-qm',
      'first',
    ],
    { cwd: dir },
  );
  const store = new StateStoreService(join(root, 'data'));
  const events = [];
  const gateway = {
    broadcast(event) {
      events.push(event);
    },
  };
  const git = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async () => ({
      cleanedOutput: 'done',
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(
    gateway,
    store,
    git,
    new WatchdogService(store, gateway),
    memory,
  );
  const writer = {
    id: 'site',
    name: '维护',
    title: '网站维护',
    provider: 'codex',
    roleType: 'worker',
    model: 'gpt-6.2-astra',
  };
  const reviewer = {
    ...writer,
    id: 'inspect',
    name: '独立复查',
    title: '质量复查员',
    model,
  };
  const room = {
    id: 'dqsv-test',
    leadAgentId: 'lead',
    folderPath: dir,
    agents: [writer, reviewer],
  };
  const calls = [];
  runtime.setAdapter('codex', {
    async runTask(req) {
      calls.push(req);
      if (req.readOnlyReview)
        return { success: true, output: outcomes.shift() ?? 'unexpected' };
      writeFileSync(
        join(req.workingDir, 'page.tsx'),
        'candidate ' + calls.length + '\n',
      );
      return { success: true, output: 'done' };
    },
  });
  const run = async (options = {}) =>
    (
      await runtime.dispatchTask(room, writer, {
        prompt: 'Add product to page.tsx',
        routeMode: 'delegated',
        async: false,
        isolateWorktree: false,
        ...options,
      })
    ).task;
  const wait = async (task) => {
    const result = await runtime.waitForTasks(room, {
      taskIds: [task.id],
      timeoutMs: 30000,
    });
    assert.equal(result.timedOut, false);
    return result.tasks[0];
  };
  t.after(() => {
    runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { run, wait, runtime, room, store, calls, git, events };
}

test('independent review waits for rework; only the corrected reviewed version can merge', async (t) => {
  const f = setup(t, [fail, pass]);
  f.room.agents[0].reasoningEffort = 'medium';
  f.room.agents[1].reasoningEffort = 'xhigh';
  const first = await f.run();
  assert.equal(first.status, 'completed');
  assert.equal(first.review.status, 'reviewing');
  assert.throws(() => f.runtime.reviewTask(f.room, first.id), /不可复查/);
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, first.id)).merged,
    false,
  );
  const final = await f.wait(first);
  assert.equal(final.review.status, 'passed', JSON.stringify(final.review));
  assert.equal(final.review.round, 2);
  assert.equal(f.store.getTask(first.id).review.status, 'superseded');
  assert.deepEqual(
    f.calls.map((q) => q.agent.id),
    ['site', 'inspect', 'site', 'inspect'],
  );
  assert.deepEqual(
    f.calls.map((q) => q.agent.reasoningEffort),
    ['medium', 'xhigh', 'medium', 'xhigh'],
  );
  assert.equal(f.store.getTask(first.id).reasoningEffort, 'medium');
  assert.equal(final.review.reviewerReasoningEffort, 'xhigh');
  assert.equal(
    f.store.getTask(final.review.reviewTaskId).reasoningEffort,
    'xhigh',
  );
  assert.ok(
    f.calls.every(
      (q) =>
        q.workingDir === first.worktreePath &&
        q.workingDir !== f.room.folderPath,
    ),
  );
  assert.match(f.calls[2].prompt, /missing product name/);
  assert.match(f.calls[2].prompt, /heading missing/);
  assert.match(f.calls[3].prompt, /missing product name/);
  assert.doesNotMatch(f.calls[1].prompt, /服务端在本工作树执行/);
  assert.match(f.calls[1].prompt, /EPERM/);
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, first.id)).merged,
    false,
  );
  const merged = await f.runtime.mergeTaskWorktree(
    f.room,
    final.effectiveTaskId,
  );
  assert.ok(merged.merged, merged.message);
  assert.match(
    readFileSync(join(f.room.folderPath, 'page.tsx'), 'utf8'),
    /candidate 3/,
  );
});

function addSupervisor(f) {
  const lead = {
    id: 'lead',
    name: '主管',
    roleType: 'lead',
    provider: 'codex',
  };
  const now = new Date().toISOString();
  f.room.agents.push(lead);
  f.store.createTask({
    id: 'parent',
    agentId: lead.id,
    agentName: lead.name,
    provider: lead.provider,
    roomId: f.room.id,
    prompt: 'Build page',
    status: 'running',
    routeMode: 'router',
    createdAt: now,
    heartbeatAt: now,
  });
}

test('delegated defects return directly once and escalate to the waiting lead on a second rejection', async (t) => {
  const f = setup(t, [fail, fail]);
  addSupervisor(f);
  const first = await f.run({
    parentTaskId: 'parent',
    mandate: 'Only page.tsx',
  });
  const final = await f.wait(first);
  assert.equal(final.review.status, 'changes_requested');
  assert.equal(final.review.decisionBy, 'lead');
  assert.deepEqual(
    f.calls.map((q) => q.agent.id),
    ['site', 'inspect', 'site', 'inspect'],
  );
  assert.equal(f.calls[2].mandate, 'Only page.tsx');
  assert.deepEqual(
    f.events
      .filter((event) => event.targetAgentId)
      .map((event) => [event.agentId, event.taskId, event.targetAgentId]),
    [['lead', 'parent', 'site']],
  );
  assert.ok(
    f.events.some(
      (event) => event.agentId === 'site' && /反馈修复/.test(event.bubbleText),
    ),
  );
});

test('ambiguous findings stop at the lead and never authorize an automatic or manual repair', async (t) => {
  const f = setup(t, [fail.replace('changes_requested', 'blocked')]);
  addSupervisor(f);
  const result = await f.wait(await f.run({ parentTaskId: 'parent' }));
  assert.equal(result.review.status, 'blocked');
  assert.equal(result.review.decisionBy, 'lead');
  assert.equal(f.calls.length, 2);
  assert.throws(
    () => f.runtime.reworkTask(f.room, result.id),
    /仅明确要求返工/,
  );
});

test('a user retry after the lead has finished stays with the user', async (t) => {
  const f = setup(t, [pass, fail]);
  addSupervisor(f);
  const first = await f.run({ parentTaskId: 'parent' });
  assert.equal((await f.wait(first)).review.status, 'passed');
  f.store.updateTask('parent', { status: 'completed' });
  const retry = await f.wait(f.runtime.reviewTask(f.room, first.id));
  assert.equal(retry.review.status, 'changes_requested');
  assert.equal(retry.review.decisionBy, 'user');
  assert.deepEqual(
    f.calls.map((q) => q.agent.id),
    ['site', 'inspect', 'inspect'],
  );
});

test('a repair that removes the entire patch keeps the original issue and its lead', async (t) => {
  const f = setup(t, []);
  addSupervisor(f);
  let writes = 0;
  f.runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.readOnlyReview) return { success: true, output: fail };
      writeFileSync(
        join(req.workingDir, 'page.tsx'),
        ++writes === 1 ? 'candidate\n' : 'first\n',
      );
      return { success: true, output: 'done' };
    },
  });
  const final = await f.wait(await f.run({ parentTaskId: 'parent' }));
  assert.equal(final.review.status, 'blocked');
  assert.equal(final.review.decisionBy, 'lead');
  assert.match(
    final.review.issues.join(' '),
    /没有可供复查的改动.*missing product name/,
  );
  assert.equal(writes, 2);
});

test('unchanged direct repair stops before another reviewer call, retains findings and allows explicit recheck', async (t) => {
  const f = setup(t, []);
  let reviewers = 0;
  f.runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.readOnlyReview)
        return { success: true, output: ++reviewers === 1 ? fail : pass };
      writeFileSync(join(req.workingDir, 'page.tsx'), 'identical candidate\n');
      return { success: true, output: 'done' };
    },
  });
  const first = await f.run({ routeMode: 'pass_through' });
  const result = await f.wait(first);
  assert.equal(reviewers, 1);
  assert.equal(result.review.status, 'blocked');
  assert.equal(result.review.decisionBy, 'user');
  assert.match(
    result.review.issues.join(' '),
    /版本相同.*missing product name/,
  );
  assert.equal(result.review.reviewTaskId, undefined);
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, result.effectiveTaskId)).merged,
    false,
  );
  const retry = f.runtime.reviewTask(f.room, result.effectiveTaskId);
  assert.equal((await f.wait(retry)).review.status, 'passed');
  assert.equal(reviewers, 2);
});

test('an incomplete automatic check cannot spend a reviewer call or launch a repair', async (t) => {
  const f = setup(t, [pass]);
  const candidate = f.git.reviewCandidate.bind(f.git);
  f.git.reviewCandidate = async (...args) => ({
    ...(await candidate(...args)),
    paths: ['../outside'],
  });
  const result = await f.wait(await f.run());
  assert.equal(result.review.status, 'blocked');
  assert.equal(result.review.checks[0].inconclusive, true);
  assert.equal(result.review.reviewTaskId, undefined);
  assert.equal(f.calls.length, 1);
});

test('changing the writer model during inspection prevents automatic edits', async (t) => {
  const f = setup(t, []);
  let writes = 0;
  f.runtime.setAdapter('codex', {
    async runTask(req) {
      if (req.readOnlyReview) {
        const agents = f.room.agents.map((agent) =>
          agent.id === 'site' ? { ...agent, model: 'new-model' } : agent,
        );
        const dir = join(f.room.folderPath, '.agent-office');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'room.json'),
          JSON.stringify({ ...f.room, agents }),
        );
        return { success: true, output: fail };
      }
      writes++;
      writeFileSync(join(req.workingDir, 'page.tsx'), 'candidate\n');
      return { success: true, output: 'done' };
    },
  });
  const result = await f.wait(await f.run());
  assert.equal(result.review.status, 'blocked');
  assert.match(
    result.review.issues.join(' '),
    /模型配置已变化.*missing product name/,
  );
  assert.equal(writes, 1);
});

test('second rejection stops; user can request a new review and changed bytes revoke acceptance', async (t) => {
  const f = setup(t, [fail, fail, pass]);
  const final = await f.wait(await f.run());
  assert.equal(
    final.review.status,
    'changes_requested',
    JSON.stringify(final.review),
  );
  assert.equal(f.calls.length, 4);
  const current = f.runtime.reviewTask(f.room, final.effectiveTaskId);
  assert.equal((await f.wait(current)).review.status, 'passed');
  writeFileSync(join(current.worktreePath, 'page.tsx'), 'unreviewed');
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, current.id)).merged,
    false,
  );
  assert.equal(f.store.getTask(current.id).review.status, 'stale');
  assert.match(
    readFileSync(join(f.room.folderPath, 'page.tsx'), 'utf8'),
    /first/,
  );
});

test('same-model aliases, invalid reports and interruption never grant acceptance or trigger writes', async (t) => {
  const f = setup(t, ['已完成，需返工'], 'openai/gpt-6.2-astra-high');
  const first = await f.run();
  assert.equal(first.review.status, 'blocked');
  assert.deepEqual(first.review.modelSetup, {
    role: 'reviewer',
    agentId: 'inspect',
  });
  assert.equal(f.calls.length, 1);
  f.room.agents[1].model = 'gpt-6.2-sol';
  const retry = f.runtime.reviewTask(f.room, first.id);
  assert.equal((await f.wait(retry)).review.status, 'blocked');
  assert.equal(f.calls.length, 2);
  f.store.updateTask(first.id, {
    review: { ...retry.review, status: 'reworking' },
  });
  f.store.recoverInterruptedTasks();
  assert.equal(f.store.getTask(first.id).review.status, 'blocked');
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, first.id)).merged,
    false,
  );
});

test('Git inspection failure never reclaims a candidate as an empty branch', async (t) => {
  const f = setup(t, []);
  addSupervisor(f);
  f.git.verifiedChanges = async () => {
    throw new Error('cannot inspect');
  };
  const task = await f.run({ parentTaskId: 'parent' });
  assert.equal(task.review.status, 'blocked');
  assert.equal(task.review.decisionBy, 'lead');
  assert.match(
    readFileSync(join(task.worktreePath, 'page.tsx'), 'utf8'),
    /candidate/,
  );
  assert.equal(f.calls.length, 1);
});

test('review-enabled rooms refuse to write in the main folder if isolation failed', async (t) => {
  const f = setup(t, []);
  f.git.prepareWorkerWorkspace = async () => ({
    workingDir: f.room.folderPath,
    isolated: false,
  });
  await assert.rejects(f.run(), /Git 工作树/);
  assert.equal(f.calls.length, 0);
  assert.match(
    readFileSync(join(f.room.folderPath, 'page.tsx'), 'utf8'),
    /first/,
  );
});

test('a reviewer cannot approve its own edits, even with a valid report', async (t) => {
  const f = setup(t, []);
  f.runtime.setAdapter('codex', {
    async runTask(req) {
      writeFileSync(
        join(req.workingDir, 'page.tsx'),
        req.readOnlyReview ? 'tampered' : 'candidate',
      );
      return { success: true, output: req.readOnlyReview ? pass : 'done' };
    },
  });
  const final = await f.wait(await f.run());
  assert.equal(final.review.status, 'stale');
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, final.id)).merged,
    false,
  );
});

function withEnvironment(f, code) {
  const dir = f.room.folderPath;
  f.room.projectEnvironment = true;
  const pkg = {
    name: 'fixture',
    version: '1.0.0',
    scripts: { test: 'node -e "process.exit(' + code + ')"' },
  };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({ lockfileVersion: 3, packages: { '': pkg } }),
  );
  execFileSync('git', ['add', 'package.json', 'package-lock.json'], {
    cwd: dir,
  });
  execFileSync(
    'git',
    [
      '-c',
      'user.email=a@test.example',
      '-c',
      'user.name=Test',
      'commit',
      '-qm',
      'environment',
    ],
    { cwd: dir },
  );
}

test('project setup and checks guard independent acceptance in the actual checkout', async (t) => {
  const f = setup(t, [pass]);
  withEnvironment(f, 0);
  writeFileSync(join(f.room.folderPath, 'dirty.txt'), 'main only');
  const task = await f.run();
  assert.equal(task.status, 'completed', task.error);
  const final = await f.wait(task);
  assert.equal(final.review.status, 'passed', JSON.stringify(final.review));
  assert.ok(
    final.review.checks.some(
      (c) => c.name === 'npm run test' && c.status === 'passed',
    ),
  );
  assert.match(f.calls[0].prompt, /未提交/);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].prompt, /服务端在本工作树执行/);
  assert.match(f.calls[1].prompt, /EPERM[^\n]*不能单独作为 blocked/);
});

test('failed scripts prevent reviewer approval and bound automatic repair', async (t) => {
  const f = setup(t, [pass]);
  withEnvironment(f, 1);
  const task = await f.run();
  const final = await f.wait(task);
  assert.equal(
    final.review.status,
    'changes_requested',
    JSON.stringify(final.review),
  );
  assert.ok(
    final.review.checks.some(
      (c) => c.name === 'npm run test' && c.status === 'failed',
    ),
  );
  assert.deepEqual(
    f.calls.map((c) => c.agent.id),
    ['site', 'site'],
  );
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, task.id)).merged,
    false,
  );
});

test('setup failure does not launch the CLI or silently use main', async (t) => {
  const f = setup(t, [pass]);
  f.room.projectEnvironment = true;
  const task = await f.run();
  assert.equal(task.status, 'failed');
  assert.match(task.error, /环境准备失败/);
  assert.equal(f.calls.length, 0);
});

test('untrusted disk settings cannot override the local grant or redirect the checkout', async (t) => {
  const f = setup(t, [pass]);
  const config = join(f.room.folderPath, '.agent-office');
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'room.json'),
    JSON.stringify({
      ...f.room,
      folderPath: 'foreign',
      projectEnvironment: true,
    }),
  );
  const actual = f.runtime.resolveLatestRoom(f.room);
  assert.equal(actual.folderPath, f.room.folderPath);
  assert.equal(actual.projectEnvironment, false);
});

test('enabling checks requires fresh evidence even for previously passed changes', async (t) => {
  const f = setup(t, [pass]);
  const first = await f.run();
  assert.equal((await f.wait(first)).review.status, 'passed');
  f.room.projectEnvironment = true;
  const result = await f.runtime.mergeTaskWorktree(f.room, first.id);
  assert.equal(result.merged, false);
  assert.match(result.message, /重新复查/);
});

test('stopping a project check blocks acceptance without launching another agent', async (t) => {
  const f = setup(t, [pass]);
  withEnvironment(f, 0);
  const dir = f.room.folderPath;
  const file = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.scripts.test = 'node -e "setTimeout(()=>{},30000)"';
  writeFileSync(file, JSON.stringify(pkg));
  execFileSync(
    'git',
    [
      '-c',
      'user.email=a@test.example',
      '-c',
      'user.name=Test',
      'commit',
      '-qam',
      'slow',
    ],
    { cwd: dir },
  );
  const task = await f.run();
  const deadline = Date.now() + 15000;
  while (
    !f.store.getTask(task.id)?.review?.projectChecking &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(f.store.getTask(task.id).review.projectChecking, true);
  await f.runtime.stopAgentTask('codex', f.room.id, task.agentId, task.id);
  const final = await f.wait(task);
  assert.equal(final.review.status, 'blocked');
  assert.match(final.review.issues[0], /停止/);
  assert.equal(f.calls.length, 1);
});

test('runtime backfills CLI-emitted model when agent.model is unset so review and auto-rework succeed', async (t) => {
  const f = setup(t, [fail, pass], 'claude-opus-5-5');
  // Simulate an out-of-the-box worker with no explicit model configured.
  f.room.agents[0].model = undefined;
  let workerRuns = 0;
  f.runtime.setAdapter('codex', {
    async runTask(req) {
      f.calls.push(req);
      if (req.readOnlyReview) {
        return {
          success: true,
          model: req.agent.model,
          output: workerRuns === 1 ? fail : pass,
        };
      }
      workerRuns += 1;
      writeFileSync(
        join(req.workingDir, 'page.tsx'),
        `backfilled candidate ${workerRuns}\n`,
      );
      return {
        success: true,
        model: 'gemini-4-neon',
        output: 'done',
      };
    },
  });

  const first = await f.run();
  assert.equal(first.status, 'completed');
  assert.equal(f.store.getTask(first.id).model, 'gemini-4-neon');

  const final = await f.wait(first);
  assert.equal(final.review.status, 'passed', JSON.stringify(final.review));
  assert.equal(final.review.round, 2);
  // Rework must stay pinned to the backfilled model from Round 1.
  assert.equal(f.calls[2].agent.model, 'gemini-4-neon');
  assert.equal(f.store.getTask(final.effectiveTaskId).model, 'gemini-4-neon');

  const merged = await f.runtime.mergeTaskWorktree(f.room, final.effectiveTaskId);
  assert.equal(merged.merged, true, merged.message);
  assert.match(
    readFileSync(join(f.room.folderPath, 'page.tsx'), 'utf8'),
    /backfilled candidate 2/,
  );
});

test('3-person team QA self-edit falls back to a distinct-model non-author worker and blocks accurately when unavailable', async (t) => {
  const f = setup(t, [pass], 'claude-opus-5-5');
  addSupervisor(f);
  // 3-specialist team: devA (sonnet), devB (sonnet), inspect/QA (opus, the ONLY hasReviewRole worker).
  f.room.agents[0].model = 'claude-sonnet-4-6';
  f.room.agents.push({
    id: 'fe',
    name: '林前端',
    title: '前端工程师',
    provider: 'codex',
    roleType: 'worker',
    model: 'claude-sonnet-4-6',
  });
  const qaAgent = f.room.agents[1];

  const qaTask = (
    await f.runtime.dispatchTask(f.room, qaAgent, {
      prompt: 'Write tests/app.test.mjs',
      routeMode: 'delegated',
      parentTaskId: 'parent',
      async: false,
    })
  ).task;
  const settled = await f.wait(qaTask);
  assert.equal(settled.review.status, 'passed', JSON.stringify(settled.review));
  assert.equal(settled.review.reviewerId, 'site');
  assert.equal(settled.review.reviewerModel, 'claude-sonnet-4-6');
  assert.equal(f.calls[1].readOnlyReview, true);
  assert.equal(f.calls[1].agent.id, 'site');

  const merged = await f.runtime.mergeTaskWorktree(f.room, settled.effectiveTaskId);
  assert.equal(merged.merged, true, merged.message);

  // When no non-author worker has a distinct model, block with an accurate non-misleading message.
  f.room.agents[0].model = 'claude-opus-5-5';
  const feAgent = f.room.agents.find((a) => a.id === 'fe');
  feAgent.model = undefined;
  const blockedTask = (
    await f.runtime.dispatchTask(f.room, qaAgent, {
      prompt: 'Edit tests again',
      routeMode: 'delegated',
      parentTaskId: 'parent',
      async: false,
    })
  ).task;
  const blocked = await f.wait(blockedTask);
  assert.equal(blocked.review.status, 'blocked');
  assert.equal(blocked.review.modelSetup?.role, 'reviewer');
  assert.equal(blocked.review.modelSetup?.agentId, 'site');
  assert.match(
    blocked.review.issues[0],
    /当前没有其他复查角色，且其余专员与执行人模型相同或未指定模型/,
  );
});

test('notes the user leaves on a diff become one repair that names the file and line', async (t) => {
  const f = setup(t, [pass, pass]);
  const first = await f.wait(await f.run());
  assert.equal(first.review.status, 'passed');
  assert.equal(f.calls.length, 2);

  await assert.rejects(
    f.runtime.reworkTask(f.room, first.id, [{ path: 'page.tsx', text: '  ' }]),
    /至少写一条批注/,
  );
  // Without notes only a reviewer's findings can be sent back.
  assert.throws(() => f.runtime.reworkTask(f.room, first.id, []), /仅明确要求返工/);

  const marked = await f.runtime.reworkTask(f.room, first.id, [
    { path: 'page.tsx', line: 1, text: '标题要带产品名' },
    { path: 'page.tsx', text: '补一个空状态' },
  ]);
  assert.equal(marked.review.status, 'reworking');
  assert.deepEqual(marked.review.issues, [
    '用户批注（page.tsx 第 1 行）：标题要带产品名',
    '用户批注（page.tsx）：补一个空状态',
  ]);
  await assert.rejects(
    f.runtime.reworkTask(f.room, first.id, [{ path: 'page.tsx', text: '再改' }]),
    /不可复查或返工/,
  );

  const final = await f.wait(first);
  assert.deepEqual(
    f.calls.map((q) => q.agent.id),
    ['site', 'inspect', 'site', 'inspect'],
  );
  assert.match(f.calls[2].prompt, /用户批注（page\.tsx 第 1 行）：标题要带产品名/);
  assert.match(f.calls[2].prompt, /用户批注（page\.tsx）：补一个空状态/);
  assert.equal(final.review.status, 'passed');
  assert.equal(f.store.getTask(first.id).review.status, 'superseded');
  const repair = f.store.getTask(f.store.getTask(first.id).review.reworkTaskId);
  assert.equal(repair.reworkOf, first.id);
  assert.equal(repair.review.status, 'passed');
});

test('notes are added to the findings a reviewer already asked to fix', async (t) => {
  const f = setup(t, [fail, fail, pass]);
  const first = await f.wait(await f.run());
  assert.equal(first.review.status, 'changes_requested');
  // The first rejection is repaired automatically, so the findings sit on that repair.
  const latest = f.store.getTask(first.id).review.reworkTaskId;
  const marked = await f.runtime.reworkTask(f.room, latest, [
    { path: 'page.tsx', line: 3, text: '同时修正页脚' },
  ]);
  assert.deepEqual(marked.review.issues, [
    '用户批注（page.tsx 第 3 行）：同时修正页脚',
    'page.tsx: missing product name',
  ]);
  assert.equal((await f.wait(first)).review.status, 'passed');
  assert.match(f.calls.at(-2).prompt, /同时修正页脚/);
  assert.match(f.calls.at(-2).prompt, /missing product name/);
});
