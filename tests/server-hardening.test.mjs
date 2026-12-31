import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const serverRequire = createRequire(resolve('apps/server/package.json'));
const {
  isAllowedLocalOrigin,
} = require('../apps/server/dist/gateway/origin-policy.js');
const {
  OfficeGateway,
} = require('../apps/server/dist/gateway/office.gateway.js');
const {
  SnapshotService,
} = require('../apps/server/dist/gateway/snapshot.service.js');
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  MemoryService,
} = require('../apps/server/dist/memory/memory.service.js');
const {
  ConfigSyncService,
  tomlString,
} = require('../apps/server/dist/sync/config-sync.service.js');
const { RoomsService } = require('../apps/server/dist/rooms/rooms.service.js');
const {
  RoomsController,
} = require('../apps/server/dist/rooms/rooms.controller.js');
const dto = require('../apps/server/dist/rooms/dto/index.js');
const { parseIntQuery } = require('../apps/server/dist/rooms/query-params.js');
const { validate } = serverRequire('class-validator');
const { plainToInstance } = serverRequire('class-transformer');
const { ValidationPipe } = serverRequire('@nestjs/common');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const closers = new WeakMap();
/** Registers a resource to close before the test's temp dirs are removed (SQLite locks on Windows). */
function closeBeforeCleanup(t, fn) {
  closers.get(t)?.push(fn);
}

function tempDir(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `agent-office-hardening-${label}-`));
  if (!closers.has(t)) closers.set(t, []);
  t.after(() => {
    for (const close of closers.get(t).splice(0)) close();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function roomsFixture(t, { runtime, configSync } = {}) {
  const root = tempDir(t, 'rooms');
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  // Skip seeding the default starter workspaces; these tests create their own rooms.
  writeFileSync(join(dataDir, '.initialized-v1'), 'test');
  const store = new StateStoreService(dataDir);
  closeBeforeCleanup(t, () => store.onModuleDestroy());
  const memory = new MemoryService();
  const sync = configSync ?? new ConfigSyncService();
  const rooms = new RoomsService(sync, store, memory, runtime);
  await rooms.onModuleInit();
  const folder = join(root, 'project');
  mkdirSync(folder, { recursive: true });
  const room = await rooms.createRoom({
    name: 'Hardening',
    folderPath: folder,
  });
  return { root, dataDir, store, memory, rooms, room, folder };
}

test('WebSocket/CORS origin policy allows loopback and missing origins only', () => {
  for (const origin of [
    undefined,
    null,
    '',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3001',
    'http://localhost:5173',
    'https://localhost',
    'http://[::1]:8080',
  ]) {
    assert.equal(
      isAllowedLocalOrigin(origin),
      true,
      `expected allowed: ${origin}`,
    );
  }
  for (const origin of [
    'http://evil.example',
    'http://127.0.0.1.evil.example',
    'http://localhost.evil.example:5173',
    'null',
    'file://',
    'ws://127.0.0.1:3001',
  ]) {
    assert.equal(
      isAllowedLocalOrigin(origin),
      false,
      `expected rejected: ${origin}`,
    );
  }
});

test('gateway coalesces snapshot invalidations and always sends the newest revision', async () => {
  const gateway = new OfficeGateway();
  gateway.invalidateCoalesceMs = 30;
  const frames = [];
  const client = {
    OPEN: 1,
    readyState: 1,
    send: (p) => frames.push(JSON.parse(p)),
  };
  gateway.server = { clients: new Set([client]) };
  for (const rev of [1, 2, 7, 3]) gateway.invalidate(rev);
  assert.equal(frames.length, 0, 'no frame before the window closes');
  await delay(80);
  assert.deepEqual(frames, [{ type: 'snapshot-invalidated', revision: 7 }]);
  gateway.invalidate(8);
  gateway.invalidate(9);
  await delay(80);
  assert.deepEqual(
    frames.map((f) => f.revision),
    [7, 9],
  );
  gateway.invalidate(10);
  gateway.onModuleDestroy();
  await delay(60);
  assert.equal(frames.length, 2, 'pending invalidation is dropped on shutdown');
});

test('snapshot is cached per store revision and room roster', (t) => {
  const root = tempDir(t, 'snapshot');
  const store = new StateStoreService(join(root, 'data'));
  closeBeforeCleanup(t, () => store.onModuleDestroy());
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
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  let queries = 0;
  const original = store.snapshotTasks.bind(store);
  store.snapshotTasks = () => {
    queries += 1;
    return original();
  };
  const snapshots = new SnapshotService({ listRooms: () => [room] }, store, {
    invalidate() {},
  });
  const first = snapshots.getSnapshot();
  assert.equal(snapshots.getSnapshot(), first);
  assert.equal(queries, 1);
  const now = new Date().toISOString();
  store.createTask({
    id: 't1',
    roomId: 'room',
    agentId: 'worker',
    agentName: 'worker',
    provider: 'codex',
    routeMode: 'pass_through',
    prompt: 'p',
    status: 'running',
    createdAt: now,
    heartbeatAt: now,
  });
  const second = snapshots.getSnapshot();
  assert.notEqual(second, first);
  assert.equal(second.agentStates['room:worker'].status, 'thinking');
  assert.equal(queries, 2);
  room.updatedAt = '2026-01-02T00:00:00.000Z';
  assert.notEqual(
    snapshots.getSnapshot(),
    second,
    'room mutation invalidates the cache',
  );
  room.agents.push({ ...agent, id: 'other' });
  room.updatedAt = '2026-01-02T00:00:00.000Z';
  const fourth = snapshots.getSnapshot();
  assert.ok(
    fourth.agentStates['room:other'],
    'new agents appear without a store change',
  );
  store.createTask({
    ...store.getTask('t1'),
    id: 'queued',
    agentId: 'other',
    status: 'queued',
    summary: '等待其他专员释放主目录',
  });
  const waiting = snapshots.getSnapshot().agentStates['room:other'];
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.bubbleText, '等待其他专员释放主目录');
  store.updateTask('queued', { status: 'running', summary: undefined });
  assert.equal(
    snapshots.getSnapshot().agentStates['room:other'].status,
    'thinking',
  );
});

test('snapshot reports pending approvals from a single cross-room query', (t) => {
  const root = tempDir(t, 'approvals');
  const store = new StateStoreService(join(root, 'data'));
  closeBeforeCleanup(t, () => store.onModuleDestroy());
  const mk = (id) => ({
    id,
    folderPath: root,
    leadAgentId: 'lead',
    agents: [{ id: 'lead' }],
    updatedAt: 'x',
  });
  const rooms = [mk('a'), mk('b')];
  const now = new Date().toISOString();
  for (const [id, roomId] of [
    ['ap1', 'a'],
    ['ap2', 'b'],
    ['ap3', 'ghost'],
  ]) {
    store.createApproval({
      id,
      roomId,
      agentId: 'lead',
      agentName: 'lead',
      question: 'q',
      status: 'pending',
      createdAt: now,
    });
  }
  store.listRoomApprovals = () => {
    throw new Error('per-room approval query should not be used');
  };
  const snap = new SnapshotService({ listRooms: () => rooms }, store, {
    invalidate() {},
  }).getSnapshot();
  assert.deepEqual(snap.approvals.map((a) => a.id).sort(), ['ap1', 'ap2']);
  assert.equal(snap.agentStates['a:lead'].approvalId, 'ap1');
});

test('skill ids cannot traverse outside .agents/skills', async (t) => {
  const f = await roomsFixture(t);
  const victim = join(f.root, 'victim');
  mkdirSync(victim, { recursive: true });
  writeFileSync(join(victim, 'keep.txt'), 'keep');

  await assert.rejects(
    f.rooms.removeSkill(f.room.id, '../../../victim'),
    /Invalid skill id/,
  );
  f.room.skills.push({ id: '../../../victim', path: victim, enabled: true });
  await assert.rejects(
    f.rooms.removeSkill(f.room.id, '../../../victim'),
    /Invalid skill id/,
  );
  assert.ok(existsSync(join(victim, 'keep.txt')), 'victim folder must survive');
  f.room.skills.pop();

  const skill = await f.rooms.upsertSkill(f.room.id, {
    id: '../../evil',
    content: 'body',
  });
  assert.equal(skill.id, 'evil');
  // The server canonicalises folders, so compare against the real path (Windows temp dirs can be 8.3 short names).
  const rel = relative(
    join(realpathSync.native(f.folder), '.agents', 'skills'),
    skill.path,
  );
  assert.ok(!rel.startsWith('..'), `skill path escaped: ${skill.path}`);
  await assert.rejects(
    f.rooms.upsertSkill(f.room.id, { id: '../..', content: 'x' }),
    /Valid skill id/,
  );

  const roomJsonPath = join(f.folder, '.agent-office', 'room.json');
  const onDisk = JSON.parse(readFileSync(roomJsonPath, 'utf8'));
  onDisk.skills.push(
    { id: '../../../victim', path: victim, enabled: true },
    { id: 'a/b', path: 'x', enabled: true },
  );
  onDisk.agents[0].skills = ['evil', '..\\..\\victim'];
  writeFileSync(roomJsonPath, JSON.stringify(onDisk));
  const loaded = await f.rooms.loadRoomFromDisk(f.folder);
  assert.deepEqual(
    loaded.skills.map((s) => s.id),
    ['evil'],
  );
  assert.deepEqual(loaded.agents[0].skills, ['evil']);

  await f.rooms.removeSkill(f.room.id, 'evil');
  assert.equal(existsSync(join(f.folder, '.agents', 'skills', 'evil')), false);
  assert.ok(existsSync(join(victim, 'keep.txt')));
});

test('MCP server names and env keys are validated and TOML values escaped', async (t) => {
  const f = await roomsFixture(t);
  const base = { transport: 'stdio', command: 'node', enabled: true };
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, {
      ...base,
      name: 'srv',
      env: { 'BAD-KEY': 'x' },
    }),
    /Invalid env variable name/,
  );
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, {
      ...base,
      name: 'srv',
      env: { 'A = 1\n[x]': 'x' },
    }),
    /Invalid env variable name/,
  );
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, {
      ...base,
      name: 'srv',
      env: { OK: 5 },
    }),
    /must be a string/,
  );
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, { ...base, name: 'bad name]' }),
    /MCP server name may only contain/,
  );
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, {
      ...base,
      name: 'agent-office-orchestrator',
    }),
    /reserved/,
  );
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, {
      ...base,
      name: 'srv',
      transport: 'telnet',
    }),
    /transport must be one of/,
  );
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, {
      name: 'remote',
      transport: 'http',
      enabled: true,
    }),
    /http\(s\) url/,
  );
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, {
      ...base,
      name: 'srv',
      args: ['ok', 3],
    }),
    /args must be an array of strings/,
  );

  const tricky = 'quote" back\\ nl\n del\u007f';
  await f.rooms.upsertMcpServer(f.room.id, {
    ...base,
    name: 'my.server',
    args: ['--x', tricky],
    env: { API_TOKEN: tricky },
  });
  await assert.rejects(
    f.rooms.upsertMcpServer(f.room.id, { ...base, name: 'my_server' }),
    /conflicts with existing server "my.server"/,
  );
  const updated = await f.rooms.upsertMcpServer(f.room.id, {
    ...base,
    name: 'my.server',
    env: { API_TOKEN: 'v2' },
  });
  assert.equal(
    updated.env.API_TOKEN,
    'v2',
    'same-name upsert is an update, not a collision',
  );

  const toml = readFileSync(join(f.folder, '.codex', 'config.toml'), 'utf8');
  assert.match(toml, /\[mcp_servers\.my_server\.env\]\nAPI_TOKEN = "v2"/);
  assert.equal(tomlString(tricky), '"quote\\" back\\\\ nl\\n del\\u007F"');
  assert.equal(tomlString('\ud800x'), '"\\uFFFDx"');
});

test('config sync skips a server whose TOML section key collides (hand-edited room.json)', async (t) => {
  const dir = tempDir(t, 'toml');
  const room = {
    id: 'r',
    name: 'r',
    folderPath: dir,
    leadAgentId: 'lead',
    agents: [],
    skills: [],
    mcpServers: [
      {
        name: 'a.b',
        transport: 'stdio',
        command: 'one',
        enabled: true,
        env: { 'weird key': 'v' },
      },
      { name: 'a_b', transport: 'stdio', command: 'two', enabled: true },
    ],
  };
  await new ConfigSyncService().syncRoom(room);
  const toml = readFileSync(join(dir, '.codex', 'config.toml'), 'utf8');
  assert.equal(toml.match(/^\[mcp_servers\.a_b\]$/gm).length, 1);
  assert.match(toml, /command = "one"/);
  assert.doesNotMatch(toml, /command = "two"/);
  assert.match(
    toml,
    /^"weird key" = "v"$/m,
    'non-bare env keys written from disk are quoted',
  );
});

test('request DTOs reject missing names and unknown providers; whitelist strips extras', async () => {
  const createErrors = await validate(plainToInstance(dto.CreateRoomDto, {}));
  assert.deepEqual(createErrors.map((e) => e.property).sort(), [
    'folderPath',
    'name',
  ]);
  const agentErrors = await validate(
    plainToInstance(dto.AddAgentDto, { name: 'x', provider: 'gpt' }),
  );
  assert.deepEqual(
    agentErrors.map((e) => e.property),
    ['provider'],
  );
  assert.equal(
    (
      await validate(
        plainToInstance(dto.AddAgentDto, {
          name: 'x',
          provider: 'codex',
          skills: ['../x'],
        }),
      )
    ).length,
    1,
  );
  assert.equal(
    (
      await validate(
        plainToInstance(dto.AddAgentDto, {
          name: 'x',
          title: 'T',
          provider: 'antigravity',
          instructions: 'i',
          skills: ['seo'],
          mcpServers: ['m'],
          model: 'gpt-5',
          sprite: 'dev',
        }),
      )
    ).length,
    0,
  );
  assert.equal(
    (await validate(plainToInstance(dto.UpdateAgentDto, { provider: 'other' })))
      .length,
    1,
  );
  assert.equal(
    (
      await validate(
        plainToInstance(dto.CreateRoomDto, {
          name: 'n',
          folderPath: 'f',
          quickPrompts: [{ id: 'a', label: 'b', prompt: 'c', target: 'lead' }],
          leadProvider: 'codex',
          theme: 'studio',
        }),
      )
    ).length,
    0,
  );
  assert.equal(
    (
      await validate(
        plainToInstance(dto.CreateRoomDto, {
          name: 'n',
          folderPath: 'f',
          quickPrompts: [{ id: 1 }],
        }),
      )
    ).length,
    1,
  );
  assert.equal(
    (
      await validate(
        plainToInstance(dto.McpServerDto, { name: 'm', transport: 'ftp' }),
      )
    ).length,
    1,
  );
  assert.equal(
    (await validate(plainToInstance(dto.ToggleEnabledDto, { enabled: 'yes' })))
      .length,
    1,
  );
  assert.equal(
    (
      await validate(
        plainToInstance(dto.ResolveApprovalDto, { decision: 'maybe' }),
      )
    ).length,
    1,
  );
  assert.equal(
    (
      await validate(
        plainToInstance(dto.RecordMemoryDto, { content: 'c', scope: 'world' }),
      )
    ).length,
    1,
  );

  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const mcpBody = {
    prompt: 'go',
    hive: false,
    routeMode: 'delegated',
    parentTaskId: 'p',
    mandate: 'm',
    async: true,
    isolateWorktree: true,
    autoWakeLead: false,
    sessionId: 's',
    dependsOn: ['upstream-task'],
    expectedFiles: ['apps/server/src/app.ts'],
    verifyCommand: 'pnpm test',
    handoffNotes: 'Preserve API contract',
    injected: 'drop me',
  };
  const out = await pipe.transform(mcpBody, {
    type: 'body',
    metatype: dto.DispatchTaskDto,
  });
  const { injected: _injected, ...expected } = mcpBody;
  assert.deepEqual(
    { ...out },
    {
      ...expected,
      collaboration: undefined,
      goalId: undefined,
      newGoal: undefined,
    },
    'every orchestrator-MCP field survives the whitelist',
  );
  const router = { type: 'body', metatype: dto.DispatchTaskDto };
  const reply = await pipe.transform(
    { prompt: 'continue', goalId: 'goal-one' },
    router,
  );
  assert.equal(reply.goalId, 'goal-one');
  assert.equal(
    (await pipe.transform({ prompt: 'start', newGoal: true }, router)).newGoal,
    true,
  );
  await assert.rejects(
    pipe.transform({ prompt: 'bad', newGoal: 'true' }, router),
  );
  await assert.rejects(
    pipe.transform({ prompt: 'bad', goalId: ['a'] }, router),
  );
  await assert.rejects(
    pipe.transform({ prompt: 'bad', goalId: 'a'.repeat(129) }, router),
  );
  const hive = await pipe.transform(
    { prompt: 'go', routeMode: 'router', hive: true },
    router,
  );
  assert.equal(hive.hive, true);
  const collaboration = {
    mode: 'pipeline',
    memberIds: ['a', 'b'],
    stages: [{ agentId: 'a', instruction: 'first' }],
  };
  const routed = await pipe.transform(
    { prompt: 'work', routeMode: 'router', collaboration },
    router,
  );
  assert.deepEqual(routed.collaboration, collaboration);
  await assert.rejects(
    pipe.transform({ prompt: 'work', collaboration: 'auto' }, router),
    (err) => err.getStatus?.() === 400,
  );
  await assert.rejects(
    pipe.transform({ prompt: 'go', hive: 'true' }, router),
    (err) => err.getStatus?.() === 400,
  );
  await assert.rejects(
    pipe.transform({}, { type: 'body', metatype: dto.CreateRoomDto }),
    (err) => err.getStatus?.() === 400,
  );
});

test('service-level guards turn bad input into 400s, not TypeErrors', async (t) => {
  const f = await roomsFixture(t);
  await assert.rejects(
    f.rooms.createRoom({}),
    /name and folderPath are required/,
  );
  await assert.rejects(
    f.rooms.createRoom({
      name: 'x',
      folderPath: f.folder,
      leadProvider: 'gpt',
    }),
    /leadProvider must be one of/,
  );
  await assert.rejects(
    f.rooms.addAgent(f.room.id, { provider: 'codex' }),
    /Agent name is required/,
  );
  await assert.rejects(
    f.rooms.addAgent(f.room.id, { name: 'w', provider: 'nope' }),
    /provider must be one of/,
  );
  await assert.rejects(
    f.rooms.addAgent(f.room.id, {
      name: 'w',
      provider: 'codex',
      model: '--yolo',
    }),
    /Invalid model format/,
  );
  const agent = await f.rooms.addAgent(f.room.id, {
    name: 'w',
    provider: 'codex',
    model: 'gpt-5',
  });
  assert.equal(agent.title, 'Worker');
  await assert.rejects(
    f.rooms.updateAgent(f.room.id, agent.id, { model: 'a b' }),
    /Invalid model format/,
  );
  assert.equal(
    agent.model,
    'gpt-5',
    'rejected update leaves the agent unchanged',
  );
  await assert.rejects(
    f.rooms.createStandaloneSiteStudio({}),
    /folderPath is required/,
  );
  assert.equal(parseIntQuery('abc', 20, { min: 1, max: 100 }), 20);
  assert.equal(parseIntQuery('500', 20, { min: 1, max: 100 }), 100);
  assert.equal(parseIntQuery(undefined, 7), 7);

  const controller = new RoomsController(f.rooms, {}, {});
  assert.throws(
    () => controller.requestApproval(f.room.id, undefined),
    /question is required/,
  );
});

test('recallLessons reads only the tail of a large lessons.jsonl', async (t) => {
  const f = await roomsFixture(t);
  const lessonsPath = f.memory.getAgentPaths(f.folder, 'lead').lessonsPath;
  const lines = [];
  const total = 60000;
  for (let i = 0; i < total; i += 1) {
    const ts = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
    lines.push(
      JSON.stringify({
        timestamp: ts,
        agentId: 'lead',
        kind: i === 59000 ? 'pitfall' : 'insight',
        summary: `第${i}条经验 lesson-${i} ${'填充'.repeat(20)}`,
      }),
    );
  }
  writeFileSync(lessonsPath, `${lines.join('\n')}\n`);
  assert.ok(
    readFileSync(lessonsPath).length > 4 * 1024 * 1024,
    'fixture is several MB',
  );

  const recent = await f.memory.recallLessons(f.room, 'lead', { limit: 5 });
  assert.deepEqual(
    recent.map((l) => l.summary.split(' ')[1]),
    [59999, 59998, 59997, 59996, 59995].map((i) => `lesson-${i}`),
  );
  const hundred = await f.memory.recallLessons(f.room, 'lead', { limit: 100 });
  assert.equal(hundred.length, 100);
  assert.equal(hundred.at(-1).summary.split(' ')[1], 'lesson-59900');
  const pitfall = await f.memory.recallLessons(f.room, 'lead', {
    keyword: 'pitfall',
    limit: 3,
  });
  assert.deepEqual(
    pitfall.map((l) => l.summary.split(' ')[1]),
    ['lesson-59000'],
  );
  const nanLimit = await f.memory.recallLessons(f.room, 'lead', {
    limit: Number('abc'),
  });
  assert.equal(
    nanLimit.length,
    20,
    'non-numeric limit falls back to the default',
  );

  const realRead = require('node:fs/promises').readFile;
  let wholeReads = 0;
  const fsp = require('node:fs/promises');
  fsp.readFile = async (p, ...rest) => {
    if (String(p).endsWith('lessons.jsonl')) wholeReads += 1;
    return realRead(p, ...rest);
  };
  t.after(() => {
    fsp.readFile = realRead;
  });
  await f.memory.getAgentMemorySnapshot(f.room, 'lead');
  assert.equal(
    wholeReads,
    0,
    'memory snapshot must not load the whole lessons file',
  );
});

test('memory init is memoized but recreated when files go missing before a write', async (t) => {
  const f = await roomsFixture(t);
  const paths = f.memory.getAgentPaths(f.folder, 'lead');
  rmSync(paths.memoryPath);
  await f.memory.recordMemory(f.room, 'lead', {
    scope: 'self',
    content: '新事实',
  });
  const memory = readFileSync(paths.memoryPath, 'utf8');
  assert.match(
    memory,
    /个人长期记忆/,
    'default template restored before appending',
  );
  assert.match(memory, /新事实/);

  rmSync(join(f.folder, '.agent-office', 'memory'), {
    recursive: true,
    force: true,
  });
  rmSync(join(f.folder, '.agent-office', 'agents'), {
    recursive: true,
    force: true,
  });
  await f.memory.buildPromptContext(f.room, f.room.agents[0]);
  assert.ok(
    existsSync(paths.sharedMemoryPath) && existsSync(paths.playbookPath),
    'deleted memory folder is re-initialized',
  );

  const added = await f.rooms.addAgent(f.room.id, {
    name: 'new',
    provider: 'codex',
  });
  assert.ok(
    existsSync(f.memory.getAgentPaths(f.folder, added.id).playbookPath),
    'new agents are initialized',
  );
});

test('persistRoom re-syncs provider configs only when synced fields change', async (t) => {
  const inner = new ConfigSyncService();
  let syncs = 0;
  const configSync = {
    syncRoom: async (room) => {
      syncs += 1;
      return inner.syncRoom(room);
    },
    syncRoomToDir: (...a) => inner.syncRoomToDir(...a),
  };
  const f = await roomsFixture(t, { configSync });
  const afterCreate = syncs;
  await f.rooms.updateRoom(f.room.id, { theme: 'retro' });
  await f.rooms.updateRoom(f.room.id, {
    quickPrompts: [{ id: 'q', label: 'q', prompt: 'q' }],
  });
  assert.equal(syncs, afterCreate, 'cosmetic edits skip config sync');
  await f.rooms.updateRoom(f.room.id, { description: 'new description' });
  assert.equal(syncs, afterCreate + 1);
  await f.rooms.upsertMcpServer(f.room.id, {
    name: 'tool',
    transport: 'stdio',
    command: 'node',
    enabled: true,
  });
  await f.rooms.toggleMcpServer(f.room.id, 'tool', false);
  assert.equal(syncs, afterCreate + 3);
  const toml = readFileSync(join(f.folder, '.codex', 'config.toml'), 'utf8');
  assert.doesNotMatch(
    toml,
    /mcp_servers\.tool\]/,
    'disabled server removed by the re-sync',
  );
});

test('removeRoom and reset stop running room tasks before unregistering', async (t) => {
  const calls = [];
  const runtime = {
    rooms: undefined,
    async stopRoomTasks(roomId) {
      calls.push([roomId, this.rooms.listRooms().some((r) => r.id === roomId)]);
    },
  };
  const f = await roomsFixture(t, { runtime });
  runtime.rooms = f.rooms;
  await f.rooms.removeRoom(f.room.id);
  assert.deepEqual(
    calls,
    [[f.room.id, true]],
    'stop runs while the room is still registered',
  );
  assert.equal(f.rooms.listRooms().length, 0);
  await assert.rejects(f.rooms.removeRoom(f.room.id), /not found/);
  assert.equal(calls.length, 1);

  const second = await f.rooms.createRoom({
    name: 'Again',
    folderPath: join(f.root, 'again'),
  });
  runtime.stopRoomTasks = async (roomId) => {
    calls.push([roomId, 'reset']);
    throw new Error('stop failed');
  };
  await assert.rejects(f.rooms.resetToDefaultWorkspaces(), /stop failed/);
  assert.ok(
    f.rooms.listRooms().some((r) => r.id === second.id),
    'reset aborts when tasks cannot be stopped',
  );
});
