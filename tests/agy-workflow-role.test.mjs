import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const mcpRequire = createRequire(
  new URL('../packages/orchestrator-mcp/package.json', import.meta.url),
);
const { Client } = mcpRequire('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = mcpRequire(
  '@modelcontextprotocol/sdk/client/stdio.js',
);
const {
  AntigravityAdapter,
} = require('../apps/server/dist/runtime/antigravity.adapter.js');
const {
  ConfigSyncService,
} = require('../apps/server/dist/sync/config-sync.service.js');

test('agy members sharing a directory obtain MCP tools for the launching member', async (t) => {
  const folderPath = await mkdtemp(
    join(tmpdir(), 'agent-office-agy-identity-'),
  );
  t.after(() => rm(folderPath, { recursive: true, force: true }));
  const room = {
    id: 'test-room',
    name: 'Test',
    folderPath,
    leadAgentId: 'supervisor',
    agents: [
      {
        id: 'supervisor',
        title: 'Lead',
        roleType: 'lead',
        provider: 'antigravity',
        skills: [],
        mcpServers: [],
      },
      {
        id: 'specialist',
        title: 'Worker',
        roleType: 'worker',
        provider: 'antigravity',
        skills: [],
        mcpServers: [],
      },
    ],
    skills: [],
    mcpServers: [],
  };
  await new ConfigSyncService().syncRoom(room);
  const config = JSON.parse(
    await readFile(join(folderPath, '.agents/mcp_config.json'), 'utf8'),
  );
  const orchestrator = config.mcpServers['agent-office-orchestrator'];
  assert.equal(orchestrator.env.AGENT_OFFICE_ROLE, undefined);
  assert.equal(orchestrator.env.AGENT_OFFICE_AGENT_ID, undefined);

  let launch;
  const stopBeforeExternalCli = new Error('capture agy invocation');
  const adapter = new AntigravityAdapter();
  for (const agent of [...room.agents, undefined]) {
    let identity = {};
    if (agent) {
      const spy = t.mock.method(
        require('node:child_process'),
        'spawn',
        (_command, _args, options) => {
          launch = options;
          throw stopBeforeExternalCli;
        },
      );
      try {
        // The adapter reports a synchronous spawn failure as a failed run instead of rejecting.
        const result = await adapter.runTask(
          {
            room,
            agent,
            workingDir: folderPath,
            taskId: 'fixture-task',
            prompt: 'Fixture',
          },
          () => {},
        );
        assert.equal(result.success, false);
        assert.equal(result.error, stopBeforeExternalCli.message);
      } finally {
        spy.mock.restore();
      }
      assert.equal(launch.cwd, folderPath);
      assert.equal(launch.env.AGENT_OFFICE_AGENT_ID, agent.id);
      assert.equal(launch.env.AGENT_OFFICE_ROLE, agent.roleType);
      identity = {
        AGENT_OFFICE_AGENT_ID: launch.env.AGENT_OFFICE_AGENT_ID,
        AGENT_OFFICE_ROLE: launch.env.AGENT_OFFICE_ROLE,
      };
    }
    const transport = new StdioClientTransport({
      command: orchestrator.command,
      args: orchestrator.args,
      env: { ...identity, ...orchestrator.env },
    });
    const client = new Client({
      name: 'agy-identity-regression',
      version: '1',
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(
        tools.some((tool) => tool.name === 'start_workflow'),
        agent?.roleType === 'lead',
      );
    } finally {
      await client.close();
    }
  }
});
