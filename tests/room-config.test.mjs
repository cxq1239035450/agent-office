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
import { StateStoreService } from '../apps/server/dist/store/state-store.service.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'office-config-'));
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

test('invalid configs are preserved across edits, restarts and unrelated registry writes', async (t) => {
  const { root, folderPath, file, data, service, rooms, room } =
    await fixture(t);
  const valid = await readFile(file, 'utf8');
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
  await restarted.createRoom({
    name: 'Other',
    folderPath: join(root, 'other'),
  });
  assert.ok(
    JSON.parse(
      await readFile(join(data, 'rooms-registry.json'), 'utf8'),
    ).roomFolders.includes(folderPath),
  );
  assert.equal(await readFile(file, 'utf8'), broken);
  await writeFile(file, valid);
  const reopened = await restarted.createRoom({ name: 'Other', folderPath });
  assert.equal(reopened.id, room.id);
  assert.equal(reopened.name, 'Site');
});

test('CLI sync failures preserve teams and reopening the folder retries sync', async (t) => {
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
  const retries = [];
  sync.syncRoom = async (current) => retries.push(current.id);
  await rooms.createRoom({ name: 'replacement', folderPath });
  assert.deepEqual(retries, [room.id]);
  assert.equal(await readFile(file, 'utf8'), before);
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

test('removing the last workspace forgets its path and keeps its local files for explicit reopening', async (t) => {
  const { folderPath, file, data, rooms, room, store, service } =
    await fixture(t);
  const memory = join(folderPath, '.agent-office', 'memory', 'shared.md');
  const config = await readFile(file, 'utf8');
  await writeFile(memory, 'keep this');
  await rooms.removeRoom(room.id);
  assert.deepEqual(store.listRegisteredFolders(), []);
  const registry = join(data, 'rooms-registry.json');
  assert.deepEqual(JSON.parse(await readFile(registry, 'utf8')), {
    roomFolders: [],
  });
  const restarted = service();
  await restarted.onModuleInit();
  assert.equal(restarted.listRooms().length, 0);
  assert.equal(await readFile(file, 'utf8'), config);
  const opened = await restarted.createRoom({ name: 'Ignored', folderPath });
  assert.equal(opened.id, room.id);
  assert.equal(opened.name, 'Site');
  assert.equal(await readFile(memory, 'utf8'), 'keep this');
  assert.deepEqual(store.listRegisteredFolders(), [folderPath]);
});

test('legacy registrations only load active folders, even if the last workspace was removed', async (t) => {
  const { folderPath, data, rooms, room, service, root } = await fixture(t);
  await rooms.removeRoom(room.id);
  const registry = join(data, 'rooms-registry.json');
  await writeFile(
    registry,
    JSON.stringify({
      roomFolders: [],
      removedFolders: [folderPath],
    }),
  );
  const restarted = service();
  await restarted.onModuleInit();
  assert.deepEqual(restarted.listRooms(), []);
  const other = join(root, 'other');
  await restarted.createRoom({ name: 'Other', folderPath: other });
  assert.deepEqual(JSON.parse(await readFile(registry, 'utf8')), {
    roomFolders: [other],
  });
});

test('a missing registered config is never silently replaced', async (t) => {
  const { folderPath, file, rooms, room, service } = await fixture(t);
  const saved = await readFile(file, 'utf8');
  await rm(file);
  await assert.rejects(
    rooms.updateRoom(room.id, { name: 'Changed' }),
    /配置已更改/,
  );
  const restarted = service();
  await restarted.onModuleInit();
  assert.deepEqual(restarted.listRooms(), []);
  await assert.rejects(
    restarted.createRoom({ name: 'New', folderPath }),
    /未找到 .*room\.json/,
  );
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await writeFile(file, saved);
  assert.equal(
    (await restarted.createRoom({ name: 'New', folderPath })).id,
    room.id,
  );
});

test('serialized edits persist and reopening protects active tasks', async (t) => {
  const { rooms, room, store, folderPath, file } = await fixture(t);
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
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.previewUrl, 'http://localhost:3002/');
  assert.equal(saved.agents.length, 2);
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
    rooms.createRoom({ name: 'replacement', folderPath }),
    /进行中/,
  );
  assert.equal(rooms.getRoom(room.id).name, 'Updated');
});

test('only an explicit default reset saves a copy before overwriting configuration', async (t) => {
  const { rooms, data } = await fixture(t);
  const [first] = await rooms.resetToDefaultWorkspaces();
  const original = join(first.folderPath, '.agent-office', 'room.json');
  await rooms.updateRoom(first.id, { name: 'Custom team' });
  const edited = await readFile(original, 'utf8');
  const copies = join(data, 'before-reset');
  await assert.rejects(readdir(copies), { code: 'ENOENT' });
  await rooms.resetToDefaultWorkspaces();
  const files = await readdir(copies);
  const contents = await Promise.all(
    files.map((name) => readFile(join(copies, name), 'utf8')),
  );
  assert.ok(contents.includes(edited));
  assert.notEqual(await readFile(original, 'utf8'), edited);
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
