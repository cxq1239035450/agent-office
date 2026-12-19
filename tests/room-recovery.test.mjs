import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoomsService } from '../apps/server/dist/rooms/rooms.service.js';
import { RoomRecoveryController } from '../apps/server/dist/rooms/room-recovery.controller.js';
import { StateStoreService } from '../apps/server/dist/store/state-store.service.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'office-recovery-'));
  const folderPath = join(root, 'site');
  const data = join(root, 'data');
  const file = join(folderPath, '.agent-office', 'room.json');
  const store = new StateStoreService(data);
  const sync = { syncRoom: async () => {} };
  const service = () => new RoomsService(sync, store);
  const rooms = service();
  const room = await rooms.createRoom({ name: 'Site', folderPath });
  t.after(async () => {
    store.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });
  return { root, folderPath, file, data, store, sync, service, rooms, room };
}

test('model and reasoning selections survive restart, validate against the catalog, and clear independently', async (t) => {
  const { rooms, room, root, service } = await fixture(t);
  const created = await rooms.createRoom({
    name: 'Other',
    folderPath: join(root, 'other'),
    leadProvider: 'codex',
    leadModel: 'gpt',
    leadReasoningEffort: 'ultra',
  });
  assert.equal(created.agents[0].reasoningEffort, 'ultra');
  const worker = await rooms.addAgent(room.id, {
    name: 'QA',
    title: 'Review',
    provider: 'factory',
    instructions: 'Inspect',
    model: 'custom:dev',
    reasoningEffort: 'off',
  });
  const restarted = service();
  await restarted.onModuleInit();
  assert.equal(
    restarted.getRoom(room.id).agents.find((a) => a.id === worker.id)
      .reasoningEffort,
    'off',
  );
  const update = (dto, catalogs) =>
    restarted.updateAgent(room.id, worker.id, dto, catalogs);
  await assert.rejects(update({ reasoningEffort: 'ultra' }), /思考程度/);
  await assert.rejects(
    update(
      { reasoningEffort: 'max' },
      {
        factory: { models: [{ id: 'custom:dev', reasoningEfforts: ['low'] }] },
      },
    ),
    /思考程度/,
  );
  await assert.rejects(update({ model: '--bad' }), /Invalid model/);
  assert.equal(
    (await update({ reasoningEffort: '' })).reasoningEffort,
    undefined,
  );
  const agy = await update(
    { provider: 'antigravity', model: 'neon-high', reasoningEffort: 'low' },
    {
      antigravity: {
        models: [{ id: 'neon-high', reasoningEfforts: ['low', 'high'] }],
      },
    },
  );
  assert.equal(agy.model, 'neon-low');
  assert.equal(
    (await update({ model: 'carbon-low' })).reasoningEffort,
    undefined,
  );
  await update({ reasoningEffort: 'low' });
  const switched = await update({ provider: 'codex' });
  assert.equal(switched.model, undefined);
  assert.equal(switched.reasoningEffort, undefined);
});

test('a broken workspace stays recoverable across restart and unrelated registry writes', async (t) => {
  const { root, folderPath, file, data, service, rooms, room } =
    await fixture(t);
  const broken = '{"id":"truncated"';
  await writeFile(file, broken);
  await assert.rejects(
    rooms.updateRoom(room.id, { name: 'overwrite' }),
    /配置已更改/,
  );
  assert.equal(rooms.getRoom(room.id).name, 'Site');
  await assert.rejects(
    rooms.createRoom({ name: 'overwrite', folderPath }),
    /JSON/,
  );
  const restarted = service();
  await restarted.onModuleInit();
  assert.equal(restarted.listRooms().length, 0);
  const api = new RoomRecoveryController(restarted);
  const [entry] = await api.list();
  assert.match(entry.issue, /JSON/);
  assert.equal(entry.backups.length, 1);
  await restarted.createRoom({
    name: 'Other',
    folderPath: join(root, 'other'),
  });
  assert.ok(
    JSON.parse(
      await readFile(join(data, 'rooms-registry.json'), 'utf8'),
    ).roomFolders.includes(folderPath),
  );
  await assert.rejects(
    api.restore(entry.key, { backupId: '../other' }),
    /有效/,
  );
  assert.equal(await readFile(file, 'utf8'), broken);
  const restored = await api.restore(entry.key, {
    backupId: entry.backups[0].id,
  });
  assert.equal(restored.id, room.id);
  assert.equal(restored.name, 'Site');
  const history = join(data, 'room-history', entry.key);
  const damaged = (await readdir(history)).find((name) =>
    name.endsWith('.damaged'),
  );
  assert.equal(await readFile(join(history, damaged), 'utf8'), broken);
  assert.equal(
    (await api.list()).find((item) => item.key === entry.key).issue,
    undefined,
  );
});

test('sync failures preserve the team, report the affected workspace and allow retry', async (t) => {
  const { root, folderPath, file, rooms, room, sync } = await fixture(t);
  await rooms.addAgent(room.id, {
    name: 'QA',
    title: 'Reviewer',
    provider: 'factory',
    instructions: '',
  });
  await rooms.createRoom({ name: 'Other', folderPath: join(root, 'other') });
  const before = await readFile(file, 'utf8');
  let otherSynced = false;
  sync.syncRoom = async (current) => {
    if (current.id === room.id) throw new Error('provider config unavailable');
    otherSynced = true;
  };
  const reopened = await rooms.createRoom({ name: 'replacement', folderPath });
  await rooms.refreshConfigSync();
  assert.equal(reopened.agents.length, 2);
  assert.equal(otherSynced, true);
  assert.equal(await readFile(file, 'utf8'), before);
  const [entry] = await rooms.listRoomRecovery();
  assert.match(entry.issue, /同步失败/);
  sync.syncRoom = async () => {};
  await rooms.retryRoom(entry.key);
  assert.equal((await rooms.listRoomRecovery())[0].issue, undefined);
});

test('independent presets never overwrite existing teams or reuse IDs', async (t) => {
  const { root, folderPath, file, rooms } = await fixture(t);
  const before = await readFile(file, 'utf8');
  await assert.rejects(
    rooms.createStandaloneSiteStudio({ folderPath }),
    /已有工作室/,
  );
  assert.equal(await readFile(file, 'utf8'), before);
  const create = async (name) => {
    const path = join(root, name);
    await mkdir(path);
    return rooms.createStandaloneSiteStudio({ name, folderPath: path });
  };
  const first = await create('first');
  const second = await create('second');
  assert.notEqual(first.id, second.id);
  assert.equal(first.agents.length, 6);
  assert.equal(rooms.listRooms().length, 3);
});

test('removed workspaces can rejoin after restart, without edits to memory or project files', async (t) => {
  const { folderPath, rooms, room, service } = await fixture(t);
  const memory = join(folderPath, '.agent-office', 'memory', 'shared.md');
  await writeFile(memory, 'keep this');
  const [entry] = await rooms.listRoomRecovery();
  await rooms.removeRoom(room.id);
  const restarted = service();
  await restarted.onModuleInit();
  assert.equal(restarted.listRooms().length, 0);
  assert.equal((await restarted.listRoomRecovery())[0].removed, true);
  assert.equal((await restarted.retryRoom(entry.key)).id, room.id);
  assert.equal((await restarted.listRoomRecovery())[0].backups.length, 1);
  assert.equal(await readFile(memory, 'utf8'), 'keep this');
});

test('missing room.json can be recovered, but a tampered backup cannot be installed', async (t) => {
  const { data, file, rooms, room, service } = await fixture(t);
  await rooms.updateRoom(room.id, { name: 'Revised' });
  await rm(file);
  const restarted = service();
  await restarted.onModuleInit();
  const [entry] = await restarted.listRoomRecovery();
  assert.match(entry.issue, /未找到/);
  const [latest, older] = entry.backups;
  await writeFile(
    join(data, 'room-history', entry.key, latest.id + '.json'),
    JSON.stringify(room),
  );
  await assert.rejects(restarted.restoreRoom(entry.key, latest.id), /校验失败/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal((await restarted.restoreRoom(entry.key, older.id)).name, 'Site');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).id, room.id);
});

test('serialized edits keep both changes; restore protects live tasks and retains the previous version', async (t) => {
  const { rooms, room, store } = await fixture(t);
  const [entry] = await rooms.listRoomRecovery();
  await Promise.all([
    rooms.updateRoom(room.id, {
      name: 'Updated',
      previewUrl: 'http://localhost:3002/',
    }),
    rooms.addAgent(room.id, {
      name: 'QA',
      title: 'QA',
      provider: 'factory',
      instructions: '',
    }),
  ]);
  assert.equal(rooms.getRoom(room.id).name, 'Updated');
  assert.equal(rooms.getRoom(room.id).agents.length, 2);
  const previous = (await rooms.listRoomRecovery())[0].backups[0].id;
  assert.equal(
    (await rooms.restoreRoom(entry.key, entry.backups[0].id)).agents.length,
    1,
  );
  assert.equal(rooms.getRoom(room.id).previewUrl, undefined);
  assert.equal((await rooms.restoreRoom(entry.key, previous)).agents.length, 2);
  store.createTask({
    id: 'running',
    roomId: room.id,
    agentId: 'lead',
    agentName: 'Lead',
    provider: 'codex',
    prompt: 'active',
    status: 'running',
    routeMode: 'router',
    createdAt: room.createdAt,
    heartbeatAt: room.createdAt,
  });
  await assert.rejects(
    rooms.restoreRoom(entry.key, entry.backups[0].id),
    /进行中/,
  );
  assert.equal(rooms.getRoom(room.id).name, 'Updated');
});

test('project scripts require a local opt-in and an imported room cannot grant it', async (t) => {
  const { file, service, room } = await fixture(t);
  await writeFile(file, JSON.stringify({ ...room, projectEnvironment: true }));
  const imported = service();
  await imported.onModuleInit();
  assert.equal(imported.getRoom(room.id).projectEnvironment, false);
  await imported.updateRoom(room.id, { projectEnvironment: true });
  const restarted = service();
  await restarted.onModuleInit();
  assert.equal(restarted.getRoom(room.id).projectEnvironment, true);
  await restarted.updateRoom(room.id, { projectEnvironment: false });
  assert.equal(restarted.getRoom(room.id).projectEnvironment, false);
});
