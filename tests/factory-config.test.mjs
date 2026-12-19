import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
  ConfigSyncService,
} = require('../apps/server/dist/sync/config-sync.service.js');
const mcpRequire = createRequire(
  new URL('../packages/orchestrator-mcp/package.json', import.meta.url),
);
const { Client } = mcpRequire('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = mcpRequire(
  '@modelcontextprotocol/sdk/client/stdio.js',
);

function room(folderPath) {
  return {
    id: 'factory-room',
    name: 'Factory room',
    folderPath,
    leadAgentId: 'lead',
    agents: [
      {
        id: 'lead',
        name: 'Lead',
        title: 'Lead',
        roleType: 'lead',
        provider: 'factory',
        skills: [],
        mcpServers: [],
      },
      {
        id: 'worker',
        name: 'Worker',
        title: 'Tester',
        roleType: 'worker',
        provider: 'factory',
        skills: [],
        mcpServers: [],
      },
    ],
    skills: [],
    mcpServers: [],
  };
}

test('Factory sync preserves user servers, backs up the original and never stores launcher credentials', async (t) => {
  const folderPath = await mkdtemp(join(tmpdir(), 'office-factory-config-'));
  t.after(() => rm(folderPath, { recursive: true, force: true }));
  const configPath = join(folderPath, '.factory', 'mcp.json');
  await mkdir(join(folderPath, '.factory'));
  const original = JSON.stringify({
    customFlag: true,
    mcpServers: { user: { type: 'http', url: 'http://localhost:7777/mcp' } },
  });
  await writeFile(configPath, original);
  const service = new ConfigSyncService();
  const configRoom = room(folderPath);
  configRoom.mcpServers = [
    {
      name: 'temporary',
      transport: 'sse',
      url: 'http://localhost:8888/sse',
      enabled: true,
    },
  ];
  await service.syncRoom(configRoom);
  let parsed = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(
    parsed.mcpServers.user,
    JSON.parse(original).mcpServers.user,
  );
  assert.equal(parsed.customFlag, true);
  assert.equal(parsed.mcpServers.temporary.type, 'sse');
  const orchestrator = parsed.mcpServers['agent-office-orchestrator'];
  assert.equal(orchestrator.type, 'stdio');
  assert.equal(orchestrator.disabled, false);
  assert.equal(
    orchestrator.env.AGENT_OFFICE_SESSION_TOKEN,
    '${AGENT_OFFICE_SESSION_TOKEN}',
  );
  assert.equal(
    orchestrator.env.AGENT_OFFICE_AGENT_ID,
    '${AGENT_OFFICE_AGENT_ID}',
  );
  assert.equal(orchestrator.env.AGENT_OFFICE_ROLE, '${AGENT_OFFICE_ROLE}');
  assert.equal(orchestrator.env.AGENT_OFFICE_CONFIG_ROLE, 'worker');
  assert.equal(
    await readFile(
      join(
        folderPath,
        '.agent-office/backups/original-configs/.factory__mcp.json.bak',
      ),
      'utf8',
    ),
    original,
  );
  configRoom.mcpServers = [];
  await service.syncRoom(configRoom);
  parsed = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(parsed.mcpServers.temporary, undefined);
  assert.ok(parsed.mcpServers.user);
  assert.equal(
    await readFile(
      join(
        folderPath,
        '.agent-office/backups/original-configs/.factory__mcp.json.bak',
      ),
      'utf8',
    ),
    original,
  );
});

test('Factory sync refuses malformed user config instead of resetting it', async (t) => {
  const folderPath = await mkdtemp(join(tmpdir(), 'office-factory-invalid-'));
  t.after(() => rm(folderPath, { recursive: true, force: true }));
  const configPath = join(folderPath, '.factory', 'mcp.json');
  await mkdir(join(folderPath, '.factory'));
  const invalid = '{ "mcpServers": ';
  await writeFile(configPath, invalid);
  await assert.rejects(new ConfigSyncService().syncRoom(room(folderPath)));
  assert.equal(await readFile(configPath, 'utf8'), invalid);
});

test('provider sync waits for sibling writes before rejecting a failed configuration', async (t) => {
  const service = new ConfigSyncService();
  const completed = [];
  t.mock.method(service, 'syncFactoryConfig', async () => {
    throw new Error('invalid factory config');
  });
  t.mock.method(service, 'syncAntigravityConfig', async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    completed.push('agy');
  });
  t.mock.method(service, 'syncCodexConfig', async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    completed.push('codex');
  });
  await assert.rejects(
    service.syncRoom(room('unused')),
    /invalid factory config/,
  );
  assert.deepEqual(completed, ['agy', 'codex']);
});

test('Factory shared config uses the launching member identity for lead-only tools', async (t) => {
  const folderPath = await mkdtemp(join(tmpdir(), 'office-factory-identity-'));
  t.after(() => rm(folderPath, { recursive: true, force: true }));
  const configRoom = room(folderPath);
  await new ConfigSyncService().syncRoom(configRoom);
  const config = JSON.parse(
    await readFile(join(folderPath, '.factory/mcp.json'), 'utf8'),
  );
  const orchestrator = config.mcpServers['agent-office-orchestrator'];
  for (const member of [...configRoom.agents, undefined]) {
    const launch = {
      AGENT_OFFICE_ROLE: member?.roleType ?? '',
      AGENT_OFFICE_AGENT_ID: member?.id ?? '',
      AGENT_OFFICE_ROOM_ID: configRoom.id,
      AGENT_OFFICE_TASK_ID: 'task',
      AGENT_OFFICE_SERVER_URL: 'http://127.0.0.1:3001',
      AGENT_OFFICE_SESSION_TOKEN: 'fixture-token',
    };
    // Factory's documented substitution occurs before it spawns an MCP process.
    const env = Object.fromEntries(
      Object.entries(orchestrator.env).map(([key, value]) => [
        key,
        value.replace(/\$\{([^}]+)\}/g, (_match, name) => launch[name] ?? ''),
      ]),
    );
    const transport = new StdioClientTransport({
      command: orchestrator.command,
      args: orchestrator.args,
      env,
    });
    const client = new Client({ name: 'factory-identity-test', version: '1' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(
        tools.some((tool) => tool.name === 'start_workflow'),
        member?.roleType === 'lead',
      );
    } finally {
      await client.close();
    }
  }
});

test('Factory native resolver honors an explicit executable override without shell parsing', async (t) => {
  const folderPath = await mkdtemp(join(tmpdir(), 'office-factory-bin-'));
  t.after(() => rm(folderPath, { recursive: true, force: true }));
  const binary = join(folderPath, 'droid.exe');
  await writeFile(binary, 'fixture');
  const original = process.env.AGENT_OFFICE_FACTORY_BIN;
  process.env.AGENT_OFFICE_FACTORY_BIN = binary;
  const modulePath = require.resolve('../apps/server/dist/common/fs-safety.js');
  delete require.cache[modulePath];
  try {
    assert.deepEqual(require(modulePath).resolveSafeCliBinary('droid'), {
      command: binary,
      useShell: false,
    });
  } finally {
    if (original === undefined) delete process.env.AGENT_OFFICE_FACTORY_BIN;
    else process.env.AGENT_OFFICE_FACTORY_BIN = original;
    delete require.cache[modulePath];
  }
});

test(
  'Factory Windows resolver finds the newest desktop native binary when PATH contains only wrappers',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const folderPath = await mkdtemp(join(tmpdir(), 'office-factory-desktop-'));
    t.after(() => rm(folderPath, { recursive: true, force: true }));
    for (const version of ['1.9.0', '1.24.0']) {
      const binDir = join(
        folderPath,
        'Factory',
        'app-' + version,
        'resources',
        'bin',
      );
      await mkdir(binDir, { recursive: true });
      await writeFile(join(binDir, 'droid.exe'), 'fixture');
    }
    const variables = [
      'LOCALAPPDATA',
      'USERPROFILE',
      'APPDATA',
      'AGENT_OFFICE_FACTORY_BIN',
      'AGENT_OFFICE_CLI_ROOT',
    ];
    const before = Object.fromEntries(
      variables.map((key) => [key, process.env[key]]),
    );
    for (const key of variables) process.env[key] = folderPath;
    delete process.env.AGENT_OFFICE_FACTORY_BIN;
    const spy = t.mock.method(
      require('node:child_process'),
      'execFileSync',
      () => 'C:\\npm\\droid.cmd\r\n',
    );
    const modulePath =
      require.resolve('../apps/server/dist/common/fs-safety.js');
    delete require.cache[modulePath];
    try {
      assert.deepEqual(require(modulePath).resolveSafeCliBinary('droid'), {
        command: join(folderPath, 'Factory/app-1.24.0/resources/bin/droid.exe'),
        useShell: false,
      });
    } finally {
      spy.mock.restore();
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      delete require.cache[modulePath];
    }
  },
);

test(
  'Factory Desktop discovery falls back to the user profile under virtualized LOCALAPPDATA',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const folderPath = await mkdtemp(join(tmpdir(), 'office-factory-profile-'));
    t.after(() => rm(folderPath, { recursive: true, force: true }));
    const binDir = join(
      folderPath,
      'AppData/Local/Factory/app-1.24.0/resources/bin',
    );
    await mkdir(binDir, { recursive: true });
    await writeFile(join(binDir, 'droid.exe'), 'fixture');
    const variables = [
      'LOCALAPPDATA',
      'USERPROFILE',
      'APPDATA',
      'AGENT_OFFICE_FACTORY_BIN',
      'AGENT_OFFICE_CLI_ROOT',
    ];
    const before = Object.fromEntries(
      variables.map((key) => [key, process.env[key]]),
    );
    for (const key of variables)
      process.env[key] = join(folderPath, 'virtualized');
    process.env.USERPROFILE = folderPath;
    delete process.env.AGENT_OFFICE_FACTORY_BIN;
    const spy = t.mock.method(
      require('node:child_process'),
      'execFileSync',
      () => {
        throw new Error('not in PATH');
      },
    );
    const modulePath =
      require.resolve('../apps/server/dist/common/fs-safety.js');
    delete require.cache[modulePath];
    try {
      assert.deepEqual(require(modulePath).resolveSafeCliBinary('droid'), {
        command: join(binDir, 'droid.exe'),
        useShell: false,
      });
    } finally {
      spy.mock.restore();
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      delete require.cache[modulePath];
    }
  },
);
