import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(
  new URL('../packages/orchestrator-mcp/package.json', import.meta.url),
);
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StdioClientTransport,
} = require('@modelcontextprotocol/sdk/client/stdio.js');
const fixture = new URL('./fixtures/workflow-mcp-api.mjs', import.meta.url);
const server = fileURLToPath(
  new URL('../packages/orchestrator-mcp/dist/index.js', import.meta.url),
);

async function connect(
  t,
  role,
  { token = 'workflow-test-token', taskId } = {},
) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', fixture.href, server],
    env: {
      AGENT_OFFICE_ROLE: role,
      AGENT_OFFICE_ROOM_ID: 'room/blue',
      AGENT_OFFICE_SESSION_TOKEN: token,
      AGENT_OFFICE_SERVER_URL: 'http://office.invalid',
      ...(taskId === undefined ? {} : { AGENT_OFFICE_TASK_ID: taskId }),
    },
  });
  const client = new Client({ name: 'office-regression', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

test('lead MCP dispatch uses room credentials, defaults to human approval and reads the scoped run', async (t) => {
  const taskId = 'supervisor-task-123';
  const client = await connect(t, 'lead', { taskId });
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'start_workflow'));
  assert.ok(tools.some((tool) => tool.name === 'check_workflow_status'));
  assert.ok(
    !tools.some((tool) =>
      /(?:resume|approve).*workflow|workflow.*(?:resume|approve)/.test(
        tool.name,
      ),
    ),
  );

  const assignment = { prompt: 'Review the report', workerId: 'analyst' };
  for (const requireApproval of [undefined, false]) {
    const result = await client.callTool({
      name: 'start_workflow',
      arguments: { ...assignment, requireApproval },
    });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(JSON.parse(result.content[0].text), {
      ...assignment,
      parentTaskId: taskId,
      requireApproval: requireApproval ?? true,
    });
  }
  const read = await client.callTool({
    name: 'check_workflow_status',
    arguments: { runId: 'run/7' },
  });
  assert.ok(!read.isError, read.content[0].text);
  assert.deepEqual(JSON.parse(read.content[0].text), {
    id: 'run/7',
    status: 'suspended',
  });

  const missing = await client.callTool({
    name: 'check_workflow_status',
    arguments: { runId: 'elsewhere' },
  });
  assert.equal(missing.isError, true);
  assert.equal(
    JSON.parse(missing.content[0].text).message,
    'Run not found in current room',
  );
});

test('lead MCP preserves review state separately from CLI completion through one rework', async (t) => {
  const client = await connect(t, 'lead', { taskId: 'lead-task' });
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  // delegate_task with wait:true now dispatches async and waits on the barrier, so read the
  // dispatch-time record directly to observe review state at CLI completion.
  const task = await call('delegate_task', {
    agentId: 'translator',
    instruction: 'Update fr.json',
  });
  assert.equal(task.status, 'completed');
  assert.equal(task.review.status, 'reviewing');
  const original = await call('check_task_status', { taskId: task.id });
  assert.equal(original.review.status, 'superseded');
  const result = await call('wait_for_tasks', { taskIds: [task.id] });
  assert.equal(result.allCompleted, true);
  const [final] = result.tasks;
  assert.equal(final.id, task.id);
  assert.equal(final.effectiveTaskId, original.review.reworkTaskId);
  assert.equal(final.summary, 'Updated page');
  assert.equal(final.review.status, 'changes_requested');
  assert.deepEqual(final.review.issues, ['Missing placeholder']);
  assert.deepEqual(final.review.evidence, ['fr.json']);
});

test('lead MCP without a current task can still start a standalone workflow', async (t) => {
  const client = await connect(t, 'lead');
  const assignment = { prompt: 'Review the report', workerId: 'analyst' };
  const result = await client.callTool({
    name: 'start_workflow',
    arguments: assignment,
  });
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    ...assignment,
    requireApproval: true,
  });
});

test('MCP returns an API rejection to the lead when session authentication fails', async (t) => {
  const client = await connect(t, 'lead', { token: 'stale-token' });
  const result = await client.callTool({
    name: 'start_workflow',
    arguments: { prompt: 'Review the report', workerId: 'analyst' },
  });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).message, 'Invalid session');
});

test('room roster keeps task links and short previews while individual lookups retain full reports', async (t) => {
  const client = await connect(t, 'worker');
  const roster = await client.callTool({
    name: 'list_room_agents',
    arguments: {},
  });
  assert.ok(!roster.isError, roster.content[0].text);
  const text = roster.content[0].text;
  assert.doesNotMatch(text, /internal-|private-|office-review/);
  const {
    agents,
    recentTasks: [fix, check, original, callback],
  } = JSON.parse(text);
  assert.equal(agents[0].id, 'translator');
  assert.equal(original.agentName, '翻译员');
  assert.equal(original.status, 'completed');
  assert.match(original.prompt, /^Update fr\.json .*…$/);
  assert.ok(original.prompt.length <= 160 && original.summary.length <= 160);
  assert.match(original.summary, /^French /);
  assert.deepEqual(original.review, {
    status: 'reworking',
    round: 1,
    reviewerId: check.agentId,
    reviewTaskId: check.id,
    reworkTaskId: fix.id,
  });
  assert.equal(fix.parentTaskId, original.id);
  assert.equal(fix.reworkOf, original.id);
  assert.equal(check.reviewOf, original.id);
  assert.equal(callback.parentTaskId, 'lead-task');
  const detail = await client.callTool({
    name: 'check_task_status',
    arguments: { taskId: check.id },
  });
  assert.ok(!detail.isError);
  assert.match(JSON.parse(detail.content[0].text).summary, /<office-review>/);
});

test('worker MCP does not expose supervisor dispatch, wait or workflow tools', async (t) => {
  const client = await connect(t, 'worker');
  const { tools } = await client.listTools();
  for (const name of [
    'delegate_task',
    'wait_for_tasks',
    'start_workflow',
    'check_workflow_status',
  ]) {
    assert.ok(!tools.some((tool) => tool.name === name));
    const attempt = await client.callTool({ name, arguments: {} });
    assert.equal(attempt.isError, true);
    assert.ok(attempt.content[0].text.includes(name + ' not found'));
  }
});
