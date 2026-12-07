import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../packages/orchestrator-mcp/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const fixture = new URL('./fixtures/workflow-mcp-api.mjs', import.meta.url);
const server = fileURLToPath(new URL('../packages/orchestrator-mcp/dist/index.js', import.meta.url));

async function connect(t, role, { token = 'workflow-test-token', taskId } = {}) {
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
  assert.ok(!tools.some((tool) => /(?:resume|approve).*workflow|workflow.*(?:resume|approve)/.test(tool.name)));

  const assignment = { prompt: 'Review the report', workerId: 'analyst' };
  for (const requireApproval of [undefined, false]) {
    const result = await client.callTool({
      name: 'start_workflow',
      arguments: { ...assignment, requireApproval },
    });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(JSON.parse(result.content[0].text), {
      ...assignment, parentTaskId: taskId, requireApproval: requireApproval ?? true,
    });
  }
  const read = await client.callTool({ name: 'check_workflow_status', arguments: { runId: 'run/7' } });
  assert.ok(!read.isError, read.content[0].text);
  assert.deepEqual(JSON.parse(read.content[0].text), { id: 'run/7', status: 'suspended' });

  const missing = await client.callTool({ name: 'check_workflow_status', arguments: { runId: 'elsewhere' } });
  assert.equal(missing.isError, true);
  assert.equal(JSON.parse(missing.content[0].text).message, 'Run not found in current room');
});

test('lead MCP without a current task can still start a standalone workflow', async (t) => {
  const client = await connect(t, 'lead');
  const assignment = { prompt: 'Review the report', workerId: 'analyst' };
  const result = await client.callTool({ name: 'start_workflow', arguments: assignment });
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text), { ...assignment, requireApproval: true });
});

test('MCP returns an API rejection to the lead when session authentication fails', async (t) => {
  const client = await connect(t, 'lead', { token: 'stale-token' });
  const result = await client.callTool({
    name: 'start_workflow', arguments: { prompt: 'Review the report', workerId: 'analyst' },
  });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).message, 'Invalid session');
});

test('worker MCP does not expose supervisor workflow tools', async (t) => {
  const client = await connect(t, 'worker');
  const { tools } = await client.listTools();
  assert.ok(!tools.some((tool) => tool.name === 'start_workflow'));
  assert.ok(!tools.some((tool) => tool.name === 'check_workflow_status'));
  const attempt = await client.callTool({
    name: 'start_workflow', arguments: { prompt: 'Reassign work', workerId: 'another' },
  });
  assert.equal(attempt.isError, true);
  assert.match(attempt.content[0].text, /start_workflow not found/);
});
