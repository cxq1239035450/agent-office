import test from 'node:test';
import assert from 'node:assert/strict';
import { WatchdogService } from '../apps/server/dist/runtime/watchdog.service.js';

const envNames = [
  'AGENT_OFFICE_WATCHDOG_INTERVAL_MS',
  'AGENT_OFFICE_WATCHDOG_TIMEOUT_MS',
  'AGENT_OFFICE_WATCHDOG_STARTUP_TIMEOUT_MS',
  'AGENT_OFFICE_WATCHDOG_TOOL_IDLE_TIMEOUT_MS',
  'AGENT_OFFICE_WATCHDOG_TOOL_TIMEOUT_MS',
];

function fixture(t, env = {}) {
  const saved = envNames.map((key) => [key, process.env[key]]);
  for (const key of envNames) delete process.env[key];
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const task = { status: 'running' };
  const events = [];
  let killed = 0;
  const store = {
    getTask: () => task,
    touchTaskHeartbeat() {},
    cancelPendingApprovalsForTask() {},
    updateTask: (_id, patch) => Object.assign(task, patch),
  };
  const watchdog = new WatchdogService(store, {
    broadcast: (e) => events.push(e),
  });
  watchdog.register({
    taskId: 'task',
    roomId: 'room',
    agentId: 'worker',
    provider: 'codex',
    onStall: () => {
      killed++;
      assert.equal(task.status, 'stalled', 'persist before killing');
    },
  });
  const now = Date.now();
  watchdog.heartbeat('task', now);
  const emit = (event, time = now) =>
    watchdog.observeOutput(
      'task',
      JSON.stringify(event) + '\n',
      'stdout',
      time,
    );
  return { watchdog, task, now, emit, events, killed: () => killed };
}

test('startup and thinking survive two minutes but remain bounded independently', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 121_000), []);
  f.emit({ type: 'turn.started' }, f.now + 150_000);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 700_000), []);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 750_001), ['task']);
  assert.match(f.task.error, /模型响应阶段超过 600s/);
  assert.equal(f.killed(), 1);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 900_000), []);
});

test('split tool events get a longer idle budget and completed tools return to thinking', async (t) => {
  const f = fixture(t);
  const line =
    JSON.stringify({
      type: 'item.started',
      item: { id: 'cmd', type: 'command_execution' },
    }) + '\n';
  f.watchdog.observeOutput('task', line.slice(0, 23), 'stdout', f.now);
  f.watchdog.observeOutput('task', line.slice(23), 'stdout', f.now);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 700_000), []);
  f.emit(
    { type: 'item.completed', item: { id: 'cmd', type: 'command_execution' } },
    f.now + 700_000,
  );
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 1_300_001), ['task']);
  assert.match(f.task.error, /模型响应/);
});

test('continuously noisy hung tools still hit their hard cap; concurrent tool IDs stay separate', async (t) => {
  const f = fixture(t);
  f.emit({ type: 'tool_call', id: 'one', toolName: 'Script' });
  f.emit({ type: 'tool_call', id: 'two', toolName: 'Read' }, f.now + 10_000);
  f.emit({ type: 'tool_result', id: 'two' }, f.now + 20_000);
  f.watchdog.observeOutput(
    'task',
    'still running\n',
    'stderr',
    f.now + 1_800_000,
  );
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 1_800_001), ['task']);
  assert.match(f.task.error, /工具执行超过 1800s 上限/);
});

test('agy step updates retain tool start time across deltas and clear it on DONE', async (t) => {
  const f = fixture(t);
  f.emit({
    event: 'step_update',
    step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE' },
  });
  f.emit(
    {
      event: 'step_update',
      step_update: {
        step_index: 2,
        step_type: 'tool',
        state: 'ACTIVE',
        text_delta: 'progress',
      },
    },
    f.now + 700_000,
  );
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 1_400_000), []);
  f.emit(
    {
      event: 'step_update',
      step_update: { step_index: 2, step_type: 'tool', state: 'DONE' },
    },
    f.now + 1_500_000,
  );
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 1_800_001), []);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 2_100_001), ['task']);
  assert.match(f.task.error, /模型响应/);
});

test('overlapping approval and child waits exclude paused time from tool hard caps', async (t) => {
  const f = fixture(t);
  f.emit({ type: 'item.started', item: { id: 'wait', type: 'mcp_tool_call' } });
  f.watchdog.setApprovalPause('task', true, f.now + 1000);
  f.watchdog.setChildrenWaitPause('task', true, f.now + 2000);
  f.watchdog.setChildrenWaitPause('task', true, f.now + 3000);
  f.watchdog.setApprovalPause('task', false, f.now + 4_000_000);
  f.watchdog.setChildrenWaitPause('task', false, f.now + 4_000_001);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 4_000_002), []);
  f.watchdog.setChildrenWaitPause('task', false, f.now + 4_000_003);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 4_000_004), []);
  f.watchdog.heartbeat('task', f.now + 5_800_000);
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 5_800_004), ['task']);
  assert.match(f.task.error, /上限/);
});

test('invalid environment values cannot disable timeout or create a tight interval', (t) => {
  const f = fixture(
    t,
    Object.fromEntries(
      envNames.map((key, index) => [
        key,
        ['NaN', '0', '-1', 'Infinity', '999999999999'][index],
      ]),
    ),
  );
  assert.equal(f.watchdog.checkIntervalMs, 15_000);
  assert.equal(f.watchdog.stallTimeoutMs, 600_000);
  assert.equal(f.watchdog.startupTimeoutMs, 300_000);
  assert.equal(f.watchdog.toolIdleTimeoutMs, 900_000);
  assert.equal(f.watchdog.toolTimeoutMs, 1_800_000);
});

test('explicit legacy timeout remains effective and completed tasks are never overwritten', async (t) => {
  const f = fixture(t, { AGENT_OFFICE_WATCHDOG_TIMEOUT_MS: '5000' });
  assert.equal(f.watchdog.startupTimeoutMs, 5000);
  assert.equal(f.watchdog.toolIdleTimeoutMs, 5000);
  f.task.status = 'completed';
  assert.deepEqual(await f.watchdog.scanOnce(f.now + 6000), []);
  assert.equal(f.task.status, 'completed');
  assert.equal(f.killed(), 0);
});
