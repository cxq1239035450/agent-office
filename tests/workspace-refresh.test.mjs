import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const js = ts.transpileModule(
  readFileSync(
    new URL('../apps/web/src/api/loadOfficeState.ts', import.meta.url),
    'utf8',
  ),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  },
).outputText;
const { loadOfficeState } = await import(
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
);
const rooms = [{ id: 'existing-studio', name: 'Existing studio' }];
const snapshot = {
  serverId: 'server',
  revision: 1,
  rooms,
  tasks: [],
  approvals: [],
  agentStates: {},
};
test('refresh restores existing studios when new snapshot endpoint is absent', async () => {
  let restored;
  const result = await loadOfficeState(
    {
      listRooms: async () => rooms,
      getSnapshot: async () => {
        throw Error('404');
      },
    },
    new AbortController().signal,
    (r) => (restored = r),
  );
  assert.deepEqual(restored, rooms);
  assert.equal(result.snapshot, null);
  assert.ok(result.warning);
});
test('studios appear while snapshot request is still pending', async () => {
  let resolveSnapshot, restored;
  const pending = new Promise((resolve) => (resolveSnapshot = resolve));
  const result = loadOfficeState(
    { listRooms: async () => rooms, getSnapshot: () => pending },
    new AbortController().signal,
    (r) => (restored = r),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(restored, rooms);
  resolveSnapshot(snapshot);
  assert.deepEqual((await result).snapshot, snapshot);
});
test('both failed requests report a load failure without clearing existing state', async () => {
  let called = false;
  await assert.rejects(
    loadOfficeState(
      {
        listRooms: async () => {
          throw Error('offline');
        },
        getSnapshot: async () => {
          throw Error('offline');
        },
      },
      new AbortController().signal,
      () => (called = true),
    ),
    /原有数据未被删除/,
  );
  assert.equal(called, false);
});
test('late legacy rooms response cannot overwrite authoritative snapshot', async () => {
  let resolveRooms,
    called = false;
  const pending = new Promise((resolve) => (resolveRooms = resolve));
  const result = await loadOfficeState(
    { listRooms: () => pending, getSnapshot: async () => snapshot },
    new AbortController().signal,
    () => (called = true),
  );
  assert.equal(result.snapshot, snapshot);
  resolveRooms([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(called, false);
});
test('invalid snapshot uses workspace fallback instead of clearing studios', async () => {
  let restored;
  const result = await loadOfficeState(
    { listRooms: async () => rooms, getSnapshot: async () => ({}) },
    new AbortController().signal,
    (r) => (restored = r),
  );
  assert.deepEqual(restored, rooms);
  assert.equal(result.snapshot, null);
});
test('skipEagerRooms avoids duplicate listRooms call when snapshot succeeds but still falls back on error', async () => {
  let listCalls = 0;
  const okRes = await loadOfficeState(
    {
      listRooms: async () => {
        listCalls++;
        return rooms;
      },
      getSnapshot: async () => snapshot,
    },
    new AbortController().signal,
    () => {},
    { skipEagerRooms: true },
  );
  assert.equal(listCalls, 0);
  assert.equal(okRes.snapshot, snapshot);
  let fallbackRestored;
  const fbRes = await loadOfficeState(
    {
      listRooms: async () => {
        listCalls++;
        return rooms;
      },
      getSnapshot: async () => {
        throw Error('500');
      },
    },
    new AbortController().signal,
    (r) => (fallbackRestored = r),
    { skipEagerRooms: true },
  );
  assert.equal(listCalls, 1);
  assert.deepEqual(fallbackRestored, rooms);
  assert.equal(fbRes.snapshot, null);
});
