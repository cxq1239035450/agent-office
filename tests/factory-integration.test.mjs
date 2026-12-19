import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { RoomsService } from '../apps/server/dist/rooms/rooms.service.js';
import { RuntimeService } from '../apps/server/dist/runtime/runtime.service.js';
import { StateStoreService } from '../apps/server/dist/store/state-store.service.js';
import { WatchdogService } from '../apps/server/dist/runtime/watchdog.service.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'office-factory-integration-'));
  const store = new StateStoreService(join(root, 'data'));
  t.after(async () => {
    store.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });
  const worker = {
    id: 'worker',
    name: 'Worker',
    title: 'Developer',
    roleType: 'worker',
    provider: 'factory',
    skills: [],
    mcpServers: [],
    instructions: '',
    avatar: {},
  };
  const room = {
    id: 'room',
    name: 'Room',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [worker],
    skills: [],
    mcpServers: [],
    createdAt: '2026-12-03',
    updatedAt: '2026-12-03',
  };
  return { root, store, worker, room };
}

test('legacy Mastra seats migrate with backup and retain IDs, memory and historical tasks', async (t) => {
  const { root, store, worker, room } = await fixture(t);
  const service = new RoomsService({ syncRoom: async () => {} }, store, {
    ensureRoomMemoryInitialized: async () => {},
  });
  worker.provider = 'mastra';
  worker.model = 'reviewer';
  const raw = JSON.stringify(room);
  await mkdir(join(root, '.agent-office'));
  const path = join(root, '.agent-office', 'room.json');
  await writeFile(path, raw);
  store.upsertAgentSession({
    roomId: room.id,
    agentId: worker.id,
    sessionId: 'old-mastra-session',
    updatedAt: room.updatedAt,
  });
  store.createTask({
    id: 'old-task',
    roomId: room.id,
    agentId: worker.id,
    agentName: worker.name,
    provider: 'mastra',
    prompt: 'history',
    status: 'completed',
    routeMode: 'pass_through',
    createdAt: room.createdAt,
    heartbeatAt: room.createdAt,
  });
  const loaded = await service.loadRoomFromDisk(root);
  assert.equal(loaded.agents[0].id, worker.id);
  assert.equal(loaded.agents[0].provider, 'factory');
  assert.equal(loaded.agents[0].model, undefined);
  assert.equal(store.getAgentSession(room.id, worker.id), undefined);
  assert.equal(store.getTask('old-task').provider, 'mastra');
  assert.equal(await readFile(path + '.before-factory.json', 'utf8'), raw);
  store.upsertAgentSession({
    roomId: room.id,
    agentId: worker.id,
    sessionId: 'factory-session',
    updatedAt: room.updatedAt,
  });
  await service.loadRoomFromDisk(root);
  assert.equal(
    store.getAgentSession(room.id, worker.id).sessionId,
    'factory-session',
  );
  assert.equal(await readFile(path + '.before-factory.json', 'utf8'), raw);
  await assert.rejects(
    service.updateAgent(room.id, worker.id, { provider: 'mastra' }),
    /provider must/,
  );
});

test('Factory dispatch preserves raw output, worktree isolation, continuation and cancellation routing', async (t) => {
  const { root, store, worker, room } = await fixture(t);
  const gateway = { broadcast() {} };
  const watchdog = new WatchdogService(store, gateway);
  const calls = [];
  const workspaces = [];
  const stopped = [];
  const runtime = new RuntimeService(
    gateway,
    store,
    {
      prepareWorkerWorkspace: async (...args) => {
        workspaces.push(args);
        return {
          workingDir: root,
          isolated: true,
          worktreePath: root,
          worktreeBranch: 'factory-worker',
        };
      },
      summarizeWorktreeChanges: async () => undefined,
    },
    watchdog,
    {
      buildPromptContext: async () => ({}),
      extractAndPersistPostTaskReflection: async (_room, _agent, output) => ({
        cleanedOutput: output,
        notesAdded: 0,
      }),
    },
  );
  t.after(() => runtime.onModuleDestroy());
  runtime.setAdapter('factory', {
    provider: 'factory',
    checkAvailable: async () => ({ available: true }),
    runTask: async (req) => {
      calls.push(req);
      return {
        success: true,
        output: 'Factory full response',
        sessionId: 'factory-session',
      };
    },
    stopTask: async (...args) => {
      stopped.push(args);
    },
  });
  for (const prompt of ['first', 'second']) {
    const result = await runtime.dispatchTask(room, worker, {
      prompt,
      async: false,
    });
    assert.equal(result.task.status, 'completed');
    assert.equal(result.output, 'Factory full response');
    assert.equal(result.task.worktreeBranch, 'factory-worker');
  }
  assert.equal(workspaces.length, 2);
  assert.deepEqual(
    calls.map((c) => c.sessionId),
    [undefined, 'factory-session'],
  );
  assert.equal(calls[0].workingDir, root);
  await runtime.stopAgentTask('factory', room.id, worker.id);
  assert.equal(stopped.length, 1);
});

test('a migration backup failure does not hide a readable legacy workspace', async (t) => {
  const { root, store, worker, room } = await fixture(t);
  worker.provider = 'mastra';
  worker.model = 'reviewer';
  await mkdir(join(root, '.agent-office'));
  const path = join(root, '.agent-office', 'room.json');
  const raw = JSON.stringify(room);
  await writeFile(path, raw);
  const fsp = createRequire(import.meta.url)('node:fs/promises');
  const originalWrite = fsp.writeFile;
  const mock = t.mock.method(fsp, 'writeFile', (file, ...args) => {
    if (String(file).endsWith('.before-factory.json'))
      return Promise.reject(
        Object.assign(new Error('read-only fixture'), { code: 'EACCES' }),
      );
    return originalWrite(file, ...args);
  });
  const service = new RoomsService({ syncRoom: async () => {} }, store, {
    ensureRoomMemoryInitialized: async () => {},
  });
  const loaded = await service.loadRoomFromDisk(root);
  assert.equal(loaded.agents[0].provider, 'factory');
  assert.equal(loaded.agents[0].model, undefined);
  assert.equal(service.listRooms()[0].id, room.id);
  assert.equal(await readFile(path, 'utf8'), raw);
  mock.mock.restore();
});

test('task detail reads Factory completion text and command evidence without truncation', async (t) => {
  const { root, store, worker, room } = await fixture(t);
  const task = {
    id: 'detail',
    roomId: room.id,
    agentId: worker.id,
    agentName: worker.name,
    provider: 'factory',
    prompt: 'test',
    status: 'completed',
    routeMode: 'pass_through',
    createdAt: room.createdAt,
    heartbeatAt: room.createdAt,
  };
  task.logPath = await store.initTaskSpillLog(root, task);
  const report = 'Verified all scenarios. '.repeat(80);
  await store.appendTaskSpillLog(
    task.logPath,
    JSON.stringify({
      type: 'tool_call',
      id: 'call-1',
      toolName: 'Execute',
      parameters: { command: 'pnpm test' },
    }) + '\n',
    'stdout',
  );
  assert.equal(
    (await store.extractTaskDetail(task)).steps[0].status,
    'running',
  );
  await store.appendTaskSpillLog(
    task.logPath,
    JSON.stringify({
      type: 'tool_result',
      id: 'call-1',
      toolId: 'Execute',
      isError: false,
      value: 'tests passed',
    }) + '\n',
    'stdout',
  );
  await store.appendTaskSpillLog(
    task.logPath,
    JSON.stringify({
      type: 'completion',
      finalText: report,
      usage: { input_tokens: 20, output_tokens: 10 },
    }) + '\n',
    'stdout',
  );
  const detail = await store.extractTaskDetail(task);
  assert.equal(detail.fullResponse, report.trim());
  assert.equal(detail.steps.length, 1);
  assert.equal(detail.steps[0].title, 'pnpm test');
  assert.equal(detail.steps[0].kind, 'command');
  assert.equal(detail.steps[0].status, 'done');
  assert.equal(detail.usage.outputTokens, 10);
  await store.appendTaskSpillLog(
    task.logPath,
    JSON.stringify({
      type: 'tool_result',
      id: 'call-1',
      toolId: 'Execute',
      isError: true,
    }) + '\n',
    'stdout',
  );
  assert.equal((await store.extractTaskDetail(task)).steps[0].status, 'failed');
});
