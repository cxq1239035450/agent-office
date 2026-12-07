import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createOfficeClient, defineDevelopmentTestingWorkflow, parseTestReport, selectPair } from '../integrations/mastra-runtime/src/mastra/development-testing.mjs';

const { z } = createRequire(new URL('../packages/orchestrator-mcp/package.json', import.meta.url))('zod');
const developer = { id: 'dev', name: 'Dev', roleType: 'worker', provider: 'codex', model: 'model-a' };
const tester = { id: 'qa', name: 'QA', roleType: 'worker', provider: 'antigravity', model: 'model-b' };
const room = { agents: [developer, tester], folderPath: 'D:/project' };
const providers = { codex: { available: true }, antigravity: { available: true } };
const passed = { verdict: 'passed', checks: [{ command: 'pnpm test', exitCode: 0, evidence: '12 tests passed' }], issues: [] };
const encode = report => `<test-report>${JSON.stringify(report)}</test-report>`;

test('selects an existing different model, including a different model on the same engine', () => {
  assert.equal(selectPair(room, 'dev', undefined, providers).tester.id, 'qa');
  assert.equal(selectPair({ ...room, agents: [developer, { ...tester, provider: 'codex' }] }, 'dev', undefined, providers).tester.id, 'qa');
  assert.equal(selectPair({ ...room, agents: [developer, { ...tester, provider: 'factory' }] }, 'dev', undefined, { ...providers, factory: { available: true } }).tester.id, 'qa');
});

test('rejects same member/model, unavailable providers, unset models and opaque Mastra IDs', () => {
  assert.throws(() => selectPair(room, 'dev', 'dev', providers));
  assert.throws(() => selectPair(room, 'dev', 'missing', providers));
  for (const replacement of [
    { ...tester, model: 'openai/MODEL-A' }, { ...tester, model: '' },
    { ...tester, provider: 'mastra' }, { ...tester, roleType: 'lead' },
  ]) assert.throws(() => selectPair({ ...room, agents: [developer, replacement] }, 'dev', undefined, providers));
  assert.throws(() => selectPair(room, 'dev', undefined, { codex: { available: true } }));
  assert.throws(() => selectPair(room, 'missing', undefined, providers));
  for (const model of ['custom:Opus-0', 'anthropic-latest-best']) {
    assert.throws(() => selectPair({ ...room, agents: [developer, { ...tester, provider: 'factory', model }] }, 'dev', undefined, { ...providers, factory: { available: true } }));
  }
  assert.throws(() => selectPair({ ...room, agents: [
    { ...developer, provider: 'factory', model: 'claude-opus-5-5' },
    { ...tester, provider: 'antigravity', model: 'claude-opus-5-5-high' },
  ] }, 'dev', undefined, { ...providers, factory: { available: true } }));
});

test('acceptance requires nonempty evidence and rejects contradictory pass claims', () => {
  assert.deepEqual(parseTestReport(encode(passed)), passed);
  for (const report of [
    { ...passed, checks: [] }, { ...passed, issues: ['broken'] },
    { ...passed, checks: [{ ...passed.checks[0], exitCode: 1 }] },
    { ...passed, checks: [{ ...passed.checks[0], exitCode: '0' }] },
    { ...passed, checks: [{ ...passed.checks[0], evidence: '' }] },
  ]) assert.throws(() => parseTestReport(encode(report)));
  assert.throws(() => parseTestReport('looks good'));
  assert.throws(() => parseTestReport('<test-report>{</test-report>'));
  assert.throws(() => parseTestReport(encode(passed) + encode(passed)));
});

// Execute the registered step functions against their schemas. This is a contract
// test, not a substitute for installing/running the real Mastra SDK in Studio.
function harness({ report = passed, failDevelopment = false, mutateRoom = false } = {}) {
  const calls = [];
  const steps = [];
  const office = {
    room: async () => mutateRoom && calls.length ? { ...room, folderPath: 'D:/other' } : room,
    health: async () => ({ providers }),
    run: async (roomId, agent, prompt) => {
      calls.push({ roomId, agent, prompt });
      if (agent.id === 'dev' && failDevelopment) throw new Error('development failed');
      return { taskId: agent.id + '-task', output: agent.id === 'qa' ? encode(report) : 'changed files' };
    },
  };
  const sdk = { z, createStep: s => s, createWorkflow: options => {
    const chain = { then(step) { steps.push(step); return chain; }, commit() { return { options, steps }; } };
    return chain;
  } };
  const workflow = defineDevelopmentTestingWorkflow(sdk, office);
  return { calls, workflow, async run(overrides = {}) {
    let data = workflow.options.inputSchema.parse({ roomId: 'room', developerId: 'dev', goal: 'Implement feature', ...overrides });
    for (const step of steps) data = step.outputSchema.parse(await step.execute({ inputData: step.inputSchema.parse(data) }));
    return data;
  } };
}

test('development is followed by independent testing before acceptance', async () => {
  const h = harness();
  const result = await h.run();
  assert.deepEqual(h.calls.map(c => c.agent.id), ['dev', 'qa']);
  assert.equal(result.developmentTaskId, 'dev-task');
  assert.equal(result.testTaskId, 'qa-task');
  assert.equal(result.report.verdict, 'passed');
  assert.ok(h.workflow.steps.every(s => s.retries === 0));
  assert.equal(h.workflow.options.options.autoRestartActiveRuns, false);
});

test('testOnly skips development but still selects and runs the independent tester', async () => {
  const h = harness();
  await h.run({ testOnly: true });
  assert.deepEqual(h.calls.map(c => c.agent.id), ['qa']);
});

test('failed development never reaches testing or acceptance', async () => {
  const h = harness({ failDevelopment: true });
  await assert.rejects(h.run(), /development failed/);
  assert.equal(h.calls.length, 1);
});

test('failed and blocked reports fail the gate', async () => {
  for (const verdict of ['failed', 'blocked']) {
    const h = harness({ report: { ...passed, verdict, issues: ['Reproduction or missing environment'] } });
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
  const office = createOfficeClient({ send: async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify(url.endsWith('/api/health?fast=1') ? { sessionToken: 'test-token' } :
      { task: { id: 'task', status: 'completed' }, output: 'full report' }), { headers: { 'content-type': 'application/json' } });
  } });
  assert.deepEqual(await office.run('room', tester, 'test'), { taskId: 'task', output: 'full report' });
  const dispatch = requests[1];
  assert.equal(dispatch.init.headers['X-Agent-Office-Token'], 'test-token');
  assert.deepEqual(JSON.parse(dispatch.init.body), {
    prompt: 'test', async: false, routeMode: 'delegated', isolateWorktree: false, autoWakeLead: false,
  });
  assert.equal(dispatch.init.redirect, 'error');
});

test('Office rejects remote origins, failed tasks, malformed responses and HTTP errors', async () => {
  for (const baseUrl of ['https://example.com', 'http://localhost@evil.test', 'http://localhost/api', 'http://localhost?x=1']) {
    assert.throws(() => createOfficeClient({ baseUrl }));
  }
  for (const result of [{ task: { status: 'failed' } }, { task: { status: 'completed' } }]) {
    const office = createOfficeClient({ send: async url => new Response(JSON.stringify(
      url.endsWith('fast=1') ? { sessionToken: 'test-token' } : result)) });
    await assert.rejects(office.run('room', tester, 'test'));
  }
  const office = createOfficeClient({ send: async () => new Response('{}', { status: 401 }) });
  await assert.rejects(office.run('room', tester, 'test'), /HTTP 401/);
});
