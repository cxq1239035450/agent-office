import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  createOfficeClient,
  defineDevelopmentTestingWorkflow,
  parseTestReport,
  selectPair,
} from '../integrations/mastra-runtime/src/mastra/development-testing.mjs';

const { z } = createRequire(
  new URL('../packages/orchestrator-mcp/package.json', import.meta.url),
)('zod');
const developer = {
  id: 'dev',
  name: 'Dev',
  roleType: 'worker',
  provider: 'codex',
  model: 'model-a',
};
const tester = {
  id: 'qa',
  name: 'QA',
  roleType: 'worker',
  provider: 'antigravity',
  model: 'model-b',
};
const room = { agents: [developer, tester], folderPath: 'D:/project' };
const providers = {
  codex: { available: true },
  antigravity: { available: true },
};
const passed = {
  verdict: 'passed',
  checks: [{ command: 'pnpm test', exitCode: 0, evidence: '12 tests passed' }],
  issues: [],
};
const encode = (report) =>
  `<test-report>${JSON.stringify(report)}</test-report>`;

test('selects an existing different model, including a different model on the same engine', () => {
  assert.equal(selectPair(room, 'dev', undefined, providers).tester.id, 'qa');
  assert.equal(
    selectPair(
      { ...room, agents: [developer, { ...tester, provider: 'codex' }] },
      'dev',
      undefined,
      providers,
    ).tester.id,
    'qa',
  );
  assert.equal(
    selectPair(
      { ...room, agents: [developer, { ...tester, provider: 'factory' }] },
      'dev',
      undefined,
      { ...providers, factory: { available: true } },
    ).tester.id,
    'qa',
  );
});

test('rejects same member/model, unavailable providers, unset models and opaque Mastra IDs', () => {
  assert.throws(() => selectPair(room, 'dev', 'dev', providers));
  assert.throws(() => selectPair(room, 'dev', 'missing', providers));
  for (const replacement of [
    { ...tester, model: 'openai/MODEL-A' },
    { ...tester, model: '' },
    { ...tester, provider: 'mastra' },
    { ...tester, roleType: 'lead' },
  ])
    assert.throws(() =>
      selectPair(
        { ...room, agents: [developer, replacement] },
        'dev',
        undefined,
        providers,
      ),
    );
  assert.throws(() =>
    selectPair(room, 'dev', undefined, { codex: { available: true } }),
  );
  assert.throws(() => selectPair(room, 'missing', undefined, providers));
  for (const model of ['custom:Opus-0', 'anthropic-latest-best']) {
    assert.throws(() =>
      selectPair(
        {
          ...room,
          agents: [developer, { ...tester, provider: 'factory', model }],
        },
        'dev',
        undefined,
        { ...providers, factory: { available: true } },
      ),
    );
  }
  assert.throws(() =>
    selectPair(
      {
        ...room,
        agents: [
          { ...developer, provider: 'factory', model: 'claude-opus-5-5' },
          { ...tester, provider: 'antigravity', model: 'claude-opus-5-5-high' },
        ],
      },
      'dev',
      undefined,
      { ...providers, factory: { available: true } },
    ),
  );
});

test('acceptance requires nonempty evidence and rejects contradictory pass claims', () => {
  assert.deepEqual(parseTestReport(encode(passed)), passed);
  for (const report of [
    { ...passed, checks: [] },
    { ...passed, issues: ['broken'] },
    { ...passed, checks: [{ ...passed.checks[0], exitCode: 1 }] },
    { ...passed, checks: [{ ...passed.checks[0], exitCode: '0' }] },
    { ...passed, checks: [{ ...passed.checks[0], evidence: '' }] },
  ])
    assert.throws(() => parseTestReport(encode(report)));
  assert.throws(() => parseTestReport('looks good'));
  assert.throws(() => parseTestReport('<test-report>{</test-report>'));
  assert.throws(() => parseTestReport(encode(passed) + encode(passed)));
});

// Execute the registered step functions against their schemas. This is a contract
// test, not a substitute for installing/running the real Mastra SDK in Studio.
function harness({
  report = passed,
  failDevelopment = false,
  mutateRoom = false,
  client,
} = {}) {
  const calls = [];
  const steps = [];
  const office = {
    room: async () =>
      mutateRoom && calls.length ? { ...room, folderPath: 'D:/other' } : room,
    health: async () => ({ providers }),
    run: async (roomId, agent, prompt) => {
      calls.push({ roomId, agent, prompt });
      if (agent.id === 'dev' && failDevelopment)
        throw new Error('development failed');
      return {
        taskId: agent.id + '-task',
        output: agent.id === 'qa' ? encode(report) : 'changed files',
      };
    },
  };
  const sdk = {
    z,
    createStep: (s) => s,
    createWorkflow: (options) => {
      const chain = {
        then(step) {
          steps.push(step);
          return chain;
        },
        commit() {
          return { options, steps };
        },
      };
      return chain;
    },
  };
  const workflow = defineDevelopmentTestingWorkflow(sdk, client ?? office);
  return {
    calls,
    workflow,
    async run(overrides = {}) {
      let data = workflow.options.inputSchema.parse({
        roomId: 'room',
        developerId: 'dev',
        goal: 'Implement feature',
        ...overrides,
      });
      for (const step of steps)
        data = step.outputSchema.parse(
          await step.execute({ inputData: step.inputSchema.parse(data) }),
        );
      return data;
    },
  };
}

test('development is followed by independent testing before acceptance', async () => {
  const h = harness();
  const result = await h.run();
  assert.deepEqual(
    h.calls.map((c) => c.agent.id),
    ['dev', 'qa'],
  );
  assert.equal(result.developmentTaskId, 'dev-task');
  assert.equal(result.testTaskId, 'qa-task');
  assert.equal(result.report.verdict, 'passed');
  assert.ok(h.workflow.steps.every((s) => s.retries === 0));
  assert.equal(h.workflow.options.options.autoRestartActiveRuns, false);
});

test('testOnly skips development but still selects and runs the independent tester', async () => {
  const h = harness();
  await h.run({ testOnly: true });
  assert.deepEqual(
    h.calls.map((c) => c.agent.id),
    ['qa'],
  );
});

test('failed development never reaches testing or acceptance', async () => {
  const h = harness({ failDevelopment: true });
  await assert.rejects(h.run(), /development failed/);
  assert.equal(h.calls.length, 1);
});

test('failed and blocked reports fail the gate', async () => {
  for (const verdict of ['failed', 'blocked']) {
    const h = harness({
      report: {
        ...passed,
        verdict,
        issues: ['Reproduction or missing environment'],
      },
    });
    await assert.rejects(h.run(), /testOnly=true/);
  }
});

test('changed workspace stops the workflow before testing the wrong files', async () => {
  const h = harness({ mutateRoom: true });
  await assert.rejects(h.run(), /工作目录或模型配置已改变/);
  assert.equal(h.calls.length, 1);
});

test('Office dispatch uses local auth, fresh sessions and the shared working directory', async () => {
  const requests = [];
  const office = createOfficeClient({
    send: async (url, init) => {
      requests.push({ url, init });
      return new Response(
        JSON.stringify(
          url.endsWith('/api/health?fast=1')
            ? { sessionToken: 'test-token' }
            : {
                task: { id: 'task', status: 'completed' },
                output: 'full report',
              },
        ),
        { headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.deepEqual(await office.run('room', tester, 'test'), {
    taskId: 'task',
    task: { id: 'task', status: 'completed' },
    output: 'full report',
  });
  const dispatch = requests[1];
  assert.equal(dispatch.init.headers['X-Agent-Office-Token'], 'test-token');
  assert.deepEqual(JSON.parse(dispatch.init.body), {
    prompt: 'test',
    async: false,
    routeMode: 'delegated',
    isolateWorktree: false,
    autoWakeLead: false,
  });
  assert.equal(dispatch.init.redirect, 'error');
});

// No sockets or external programs: exercise the actual API client and both output schemas.
function officeFixture() {
  const requests = [];
  const initial = {
    id: 'dev-task',
    roomId: 'room',
    agentId: 'dev',
    model: developer.model,
    status: 'completed',
    worktreePath: 'D:/checkout',
    review: { status: 'reviewing', reviewTaskId: 'qa-task' },
  };
  const qa = { id: 'qa-task', status: 'completed' };
  const review = {
    status: 'passed',
    reviewerId: 'qa',
    reviewerModel: tester.model,
    reviewTaskId: 'qa-task',
    fingerprint: 'a'.repeat(64),
    issues: [],
    evidence: ['Checked desktop and mobile navigation'],
    checks: [
      { name: 'Git', status: 'passed', evidence: 'No whitespace issues' },
    ],
  };
  const task = {
    id: initial.id,
    effectiveTaskId: initial.id,
    agentId: 'dev',
    status: 'completed',
    review,
  };
  const wait = { allCompleted: true, timedOut: false, tasks: [task] };
  const client = createOfficeClient({
    baseUrl: 'http://127.0.0.1:3001',
    send: async (url, init) => {
      const path = new URL(url).pathname;
      if (init.method === 'POST') {
        assert.equal(init.headers['X-Agent-Office-Token'], 'token');
        requests.push({ path, body: JSON.parse(init.body) });
      }
      switch (path) {
        case '/api/health':
          return Response.json({ providers, sessionToken: 'token' });
        case '/api/rooms/room':
          return Response.json(room);
        case '/api/rooms/room/agents/dev/dispatch':
          return Response.json({ task: initial, output: 'updated' });
        case '/api/rooms/room/agents/qa/dispatch':
          return Response.json({ task: qa, output: encode(passed) });
        case '/api/rooms/room/tasks/wait':
          return Response.json(wait);
        default:
          throw new Error('unexpected request ' + url);
      }
    },
  });
  return { ...harness({ client }), requests, initial, qa, task, review, wait };
}

test('Office review waits for the original task, follows rework and reports evidence without a second QA dispatch', async () => {
  for (const repaired of [false, true]) {
    const f = officeFixture();
    if (repaired) {
      f.task.effectiveTaskId = 'rework';
      f.review.reviewTaskId = 'qa-after-rework';
    }
    const result = await f.run();
    assert.deepEqual(
      f.requests.map((r) => r.path),
      ['/api/rooms/room/agents/dev/dispatch', '/api/rooms/room/tasks/wait'],
    );
    assert.deepEqual(f.requests[1].body.taskIds, ['dev-task']);
    assert.equal(result.developmentTaskId, 'dev-task');
    assert.equal(result.effectiveTaskId, f.task.effectiveTaskId);
    assert.equal(result.testTaskId, f.review.reviewTaskId);
    assert.equal(result.report.source, 'office-review');
    assert.equal(result.report.fingerprint, f.review.fingerprint);
    assert.deepEqual(result.report.evidence, f.review.evidence);
    assert.deepEqual(result.report.checks, f.review.checks);
  }
});

test('ambiguous, failed or stale Office review cannot pass or trigger fallback testing', async () => {
  for (const mutate of [
    (f) => {
      f.wait.timedOut = true;
    },
    (f) => {
      f.wait.tasks.push(f.task);
    },
    (f) => {
      f.task.id = 'other';
    },
    (f) => {
      delete f.task.effectiveTaskId;
    },
    (f) => {
      f.task.agentId = 'other';
    },
    (f) => {
      f.task.status = 'failed';
    },
    (f) => {
      f.review.reviewTaskId = 'dev-task';
    },
    (f) => {
      delete f.review.reviewTaskId;
    },
    (f) => {
      f.review.reviewerId = 'another';
    },
    (f) => {
      f.review.reviewerModel = developer.model;
    },
    (f) => {
      delete f.review.reviewerModel;
    },
    (f) => {
      delete f.review.fingerprint;
    },
    (f) => {
      f.initial.review.fingerprint = 'b'.repeat(64);
    },
    (f) => {
      f.review.status = 'stale';
    },
    (f) => {
      f.review.status = 'changes_requested';
    },
    (f) => {
      f.review.issues = ['unresolved'];
    },
    (f) => {
      f.review.checks = [];
    },
    (f) => {
      f.review.checks[0].status = 'skipped';
    },
    (f) => {
      f.review.checks.push({
        name: 'translation',
        status: 'failed',
        evidence: 'wrong unit',
      });
    },
    (f) => {
      f.review.evidence = [' '];
    },
    (f) => {
      f.task.effectiveTaskId = 'rework-with-old-qa';
    },
  ]) {
    const f = officeFixture();
    mutate(f);
    await assert.rejects(f.run(), /复查|任务/);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests.at(-1).path, '/api/rooms/room/tasks/wait');
  }
});

test('legacy shared-directory testing remains available but never accepts a separate or reclaimed checkout', async () => {
  const legacy = officeFixture();
  delete legacy.initial.model;
  delete legacy.initial.worktreePath;
  delete legacy.initial.review;
  assert.deepEqual((await legacy.run()).report, passed);
  const isolated = officeFixture();
  delete isolated.initial.review;
  await assert.rejects(isolated.run(), /工作目录/);
  assert.equal(isolated.requests.length, 1);
  for (const field of [
    { worktreePath: 'D:/tester' },
    { worktreeBranch: 'qa-branch' },
    { model: tester.model },
  ]) {
    const f = officeFixture();
    Object.assign(f.qa, field);
    await assert.rejects(f.run({ testOnly: true }), /工作目录/);
    assert.equal(f.requests.length, 1);
  }
});

test('Office rejects remote origins, failed tasks, malformed responses and HTTP errors', async () => {
  for (const baseUrl of [
    'https://example.com',
    'http://localhost@evil.test',
    'http://localhost/api',
    'http://localhost?x=1',
  ]) {
    assert.throws(() => createOfficeClient({ baseUrl }));
  }
  for (const result of [
    { task: { status: 'failed' } },
    { task: { status: 'completed' } },
  ]) {
    const office = createOfficeClient({
      send: async (url) =>
        new Response(
          JSON.stringify(
            url.endsWith('fast=1') ? { sessionToken: 'test-token' } : result,
          ),
        ),
    });
    await assert.rejects(office.run('room', tester, 'test'));
  }
  const office = createOfficeClient({
    send: async () => new Response('{}', { status: 401 }),
  });
  await assert.rejects(office.run('room', tester, 'test'), /HTTP 401/);
});
