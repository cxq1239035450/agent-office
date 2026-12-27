import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const fsSafety = require('../apps/server/dist/common/fs-safety.js');
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  WatchdogService,
  parseWatchdogMs,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');
const {
  BaseCliAdapter,
  NdjsonLineBuffer,
} = require('../apps/server/dist/runtime/base-cli.adapter.js');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-hardening-'));
  const store = new StateStoreService(join(root, 'data'));
  const events = [];
  const gateway = {
    broadcast(e) {
      events.push(e);
    },
    invalidate() {},
  };
  const watchdog = new WatchdogService(store, gateway);
  const feedback = [];
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async (_r, _a, _t, out) => ({
      cleanedOutput: out,
      notesAdded: 0,
    }),
    recordApprovalFeedback: async (...args) => {
      feedback.push(args);
    },
  };
  const worktree = new WorktreeService({ syncRoomToDir: async () => {} });
  const runtime = new RuntimeService(
    gateway,
    store,
    worktree,
    watchdog,
    memory,
  );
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
    updatedAt: new Date().toISOString(),
  };
  t.after(async () => {
    await runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    events,
    gateway,
    watchdog,
    runtime,
    worktree,
    room,
    agent,
    feedback,
  };
}
function makeTask(store, id, extra = {}) {
  const now = new Date().toISOString();
  return store.createTask({
    id,
    roomId: 'room',
    agentId: 'worker',
    agentName: 'worker',
    provider: 'codex',
    routeMode: 'pass_through',
    prompt: 'test',
    status: 'running',
    createdAt: now,
    heartbeatAt: now,
    ...extra,
  });
}
function hangingAdapter() {
  const calls = { run: 0, stop: [] };
  let release;
  return {
    calls,
    adapter: {
      provider: 'codex',
      checkAvailable: async () => ({ available: true }),
      runTask: () => {
        calls.run++;
        return new Promise((r) => {
          release = () => r({ success: false, output: '', error: 'killed' });
        });
      },
      stopTask: async (...args) => {
        calls.stop.push(args);
        release?.();
      },
    },
  };
}

test('cmd.exe argument escaping quotes and caret-escapes metacharacters', () => {
  assert.equal(fsSafety.escapeCmdArgument('a&b'), '^"a^&b^"');
  assert.equal(fsSafety.escapeCmdArgument('a&b', true), '^^^"a^^^&b^^^"');
  assert.equal(fsSafety.escapeCmdArgument('say "hi"'), '^"say^ \\^"hi\\^"^"');
  assert.equal(fsSafety.escapeCmdArgument('C:\\dir\\'), '^"C:\\dir\\\\^"');
  assert.equal(fsSafety.escapeCmdArgument('%PATH%'), '^"^%PATH^%^"');
  assert.equal(
    fsSafety.escapeCmdCommand('C:\\Program Files (x86)\\codex.cmd'),
    'C:\\Program^ Files^ ^(x86^)\\codex.cmd',
  );
  assert.throws(() => fsSafety.escapeCmdArgument('line\nbreak'), /line break/);
  const native = fsSafety.prepareCliSpawn(
    { command: 'codex.exe', useShell: false },
    ['a&b'],
  );
  assert.deepEqual(native, {
    command: 'codex.exe',
    args: ['a&b'],
    windowsVerbatimArguments: false,
  });
});

test(
  'cmd wrapper receives hostile arguments verbatim',
  { skip: process.platform !== 'win32' },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agent-office-cmd-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'shim dir & (x)');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'echo.js'),
      'process.stdout.write(JSON.stringify(process.argv.slice(2)))',
    );
    writeFileSync(
      join(dir, 'echo-args.cmd'),
      `@"${process.execPath}" "%~dp0echo.js" %*\r\n`,
    );
    const args = [
      'a&b',
      'x="C:\\Program Files\\node.exe"',
      '100%',
      '%PATH%',
      '(paren)',
      'with space',
      '^caret',
      '!bang',
      'pipe|redirect>out',
      'trailing\\',
      '',
      'semi;comma,',
      'quote"inside',
    ];
    const plan = fsSafety.prepareCliSpawn(
      { command: join(dir, 'echo-args.cmd'), useShell: true },
      args,
    );
    assert.equal(plan.windowsVerbatimArguments, true);
    const res = spawnSync(plan.command, plan.args, {
      cwd: root,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), args);
    assert.equal(existsSync(join(root, 'out')), false);
  },
);

test('CLI binary resolution is cached (including misses) with a TTL', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-bin-'));
  const previous = process.env.AGENT_OFFICE_AGY_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_OFFICE_AGY_BIN;
    else process.env.AGENT_OFFICE_AGY_BIN = previous;
    fsSafety.clearCliBinaryCache();
    rmSync(root, { recursive: true, force: true });
  });
  const fake = join(root, 'agy.exe');
  writeFileSync(fake, '');
  fsSafety.clearCliBinaryCache();
  process.env.AGENT_OFFICE_AGY_BIN = fake;
  const start = fsSafety.getCliBinaryResolutionCount();
  assert.equal(fsSafety.resolveSafeCliBinary('agy').command, fake);
  fsSafety.resolveSafeCliBinary('agy');
  assert.equal(fsSafety.getCliBinaryResolutionCount(), start + 1);
  process.env.AGENT_OFFICE_AGY_BIN = join(root, 'missing.exe');
  const miss = fsSafety.resolveSafeCliBinary('agy');
  fsSafety.resolveSafeCliBinary('agy');
  fsSafety.resolveSafeCliBinary('agy');
  assert.equal(
    fsSafety.getCliBinaryResolutionCount(),
    start + 2,
    'env change re-resolves once, then the result (even a miss) is cached',
  );
  assert.notEqual(miss.command, fake);
  fsSafety.resolveSafeCliBinary('agy', Date.now() + 61_000);
  assert.equal(
    fsSafety.getCliBinaryResolutionCount(),
    start + 3,
    'expired entries are resolved again',
  );
});

test('expired CLI entries are served stale while an async refresh runs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-bin-'));
  const previous = process.env.AGENT_OFFICE_AGY_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_OFFICE_AGY_BIN;
    else process.env.AGENT_OFFICE_AGY_BIN = previous;
    fsSafety.clearCliBinaryCache();
    rmSync(root, { recursive: true, force: true });
  });
  const fake = join(root, 'agy.exe');
  writeFileSync(fake, '');
  fsSafety.clearCliBinaryCache();
  process.env.AGENT_OFFICE_AGY_BIN = fake;
  assert.equal(fsSafety.resolveSafeCliBinary('agy').command, fake);
  rmSync(fake);
  const start = fsSafety.getCliBinaryResolutionCount();
  assert.equal(
    fsSafety.resolveSafeCliBinary('agy', Date.now() + 61_000).command,
    fake,
    'stale value is returned without a blocking lookup',
  );
  fsSafety.resolveSafeCliBinary('agy', Date.now() + 61_000);
  assert.equal(
    fsSafety.getCliBinaryResolutionCount(),
    start + 1,
    'concurrent expired reads share one refresh',
  );
  await fsSafety.warmCliBinaryCache();
  assert.notEqual(
    fsSafety.resolveSafeCliBinary('agy').command,
    fake,
    'refresh replaced the stale entry',
  );
  assert.equal(
    fsSafety.getCliBinaryResolutionCount(),
    start + 4,
    'warm-up resolves codex, claude and droid once each and reuses the pending agy refresh',
  );
});

test('approval timeout closes as expired without recording human feedback', async (t) => {
  const f = fixture(t);
  makeTask(f.store, 'task');
  f.watchdog.register({
    taskId: 'task',
    roomId: 'room',
    agentId: 'worker',
    provider: 'codex',
    onStall: () => {},
  });
  const timedOut = await f.runtime.requestApproval(f.room, f.agent, {
    question: 'continue?',
    taskId: 'task',
    timeoutMs: 1000,
  });
  assert.equal(timedOut.status, 'expired');
  assert.match(timedOut.responseText, /不是拒绝/);
  await delay(20);
  assert.equal(f.feedback.length, 0);
  const human = await f.runtime.requestApproval(f.room, f.agent, {
    question: 'again?',
    wait: false,
  });
  f.runtime.resolveApproval(f.room, human.id, 'rejected', 'no');
  await delay(20);
  assert.equal(f.feedback.length, 1);
});

test('stopAgentTask rejects pending approvals and releases blocking waiter', async (t) => {
  const f = fixture(t);
  const { adapter } = hangingAdapter();
  f.runtime.setAdapter('codex', adapter);
  makeTask(f.store, 'task');
  const started = Date.now();
  const pending = f.runtime.requestApproval(f.room, f.agent, {
    question: 'deploy?',
    taskId: 'task',
    timeoutMs: 60_000,
  });
  await delay(20);
  assert.equal(f.store.getTask('task').status, 'waiting_approval');
  await f.runtime.stopAgentTask('codex', 'room', 'worker', 'task');
  const result = await pending;
  assert.equal(result.status, 'rejected');
  assert.ok(Date.now() - started < 5000);
  assert.equal(f.store.listRoomApprovals('room', true).length, 0);
  assert.equal(f.store.getTask('task').status, 'cancelled');
  assert.equal(f.feedback.length, 0);
});

// The independent-review gate in RuntimeService.mergeTaskWorktree is covered by quality-review and
// review-worktree tests; these exercise the merge facade's lifecycle and backup handling beneath it.
function mergeFixture(t) {
  const f = fixture(t);
  const wt = join(f.root, '.agent-office', 'worktrees', 'worker');
  mkdirSync(wt, { recursive: true });
  writeFileSync(
    join(wt, '.agent-office-wt.json'),
    JSON.stringify({ baseCommit: 'baseline' }),
  );
  let base = 'base';
  f.worktree.listChangedFiles = async () => [{ status: 'M', path: 'file.txt' }];
  f.worktree.readGitBlobAtCommit = async () => Buffer.from(base);
  const merge = () => f.runtime.merges.merge(f.room, f.store.getTask('task'));
  return {
    ...f,
    wt,
    merge,
    setBase: (v) => {
      base = v;
    },
  };
}
test('merge is refused while the task is still active', async (t) => {
  const f = mergeFixture(t);
  makeTask(f.store, 'task', { worktreePath: f.wt });
  writeFileSync(join(f.wt, 'file.txt'), 'worker');
  writeFileSync(join(f.root, 'file.txt'), 'base');
  let applied = 0;
  const orig = f.worktree.applyWorktreeChangesToMain.bind(f.worktree);
  f.worktree.applyWorktreeChangesToMain = (...a) => {
    applied++;
    return orig(...a);
  };
  assert.equal(
    (await f.runtime.mergeTaskWorktree(f.room, 'task')).merged,
    false,
  );
  const res = await f.merge();
  assert.equal(res.merged, false);
  assert.equal(applied, 0);
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'base');
  f.store.updateTask('task', { status: 'completed' });
  assert.equal((await f.merge()).merged, true);
  assert.equal(applied, 1);
});
test('repeated merges keep separate backups and rollback unwinds them in order', async (t) => {
  const f = mergeFixture(t);
  makeTask(f.store, 'task', { worktreePath: f.wt, status: 'completed' });
  const target = join(f.root, 'file.txt');
  const backups = join(f.root, '.agent-office', 'backups', 'merges', 'task');
  writeFileSync(target, 'base');
  writeFileSync(join(f.wt, 'file.txt'), 'v1');
  assert.equal((await f.merge()).merged, true);
  f.setBase('v1');
  writeFileSync(join(f.wt, 'file.txt'), 'v2');
  assert.equal((await f.merge()).merged, true);
  assert.equal(readFileSync(target, 'utf8'), 'v2');
  assert.ok(existsSync(join(backups, 'manifest.json')));
  assert.equal(readdirSync(join(backups, 'history')).length, 1);
  assert.equal(
    (await f.runtime.rollbackTaskWorktree(f.room, 'task')).rolledBack,
    true,
  );
  assert.equal(readFileSync(target, 'utf8'), 'v1');
  assert.equal(
    (await f.runtime.rollbackTaskWorktree(f.room, 'task')).rolledBack,
    true,
  );
  assert.equal(readFileSync(target, 'utf8'), 'base');
  assert.equal(existsSync(backups), false);
});

test('store resolveApproval only resolves pending approvals', (t) => {
  const f = fixture(t);
  const now = new Date().toISOString();
  f.store.createApproval({
    id: 'ap',
    roomId: 'room',
    agentId: 'worker',
    agentName: 'worker',
    question: 'q',
    status: 'pending',
    createdAt: now,
  });
  assert.equal(
    f.store.resolveApproval('ap', 'approved', 'ok').status,
    'approved',
  );
  const revision = f.store.revision;
  const again = f.store.resolveApproval('ap', 'rejected', 'late');
  assert.equal(again.status, 'approved');
  assert.equal(again.responseText, 'ok');
  assert.equal(f.store.revision, revision);
});

test('getTasksByIds batches lookups and preserves request order', (t) => {
  const f = fixture(t);
  for (const id of ['a', 'b', 'c']) makeTask(f.store, id);
  assert.deepEqual(
    f.store.getTasksByIds(['c', 'missing', 'a', 'c']).map((x) => x.id),
    ['c', 'a'],
  );
  assert.deepEqual(f.store.getTasksByIds([]), []);
});

test('watchdog falls back to defaults for invalid interval env values', (t) => {
  const keys = [
    'AGENT_OFFICE_WATCHDOG_INTERVAL_MS',
    'AGENT_OFFICE_WATCHDOG_TIMEOUT_MS',
  ];
  const saved = keys.map((k) => process.env[k]);
  t.after(() =>
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    }),
  );
  const store = { touchTaskHeartbeat() {}, updateTask() {} };
  const gateway = { broadcast() {} };
  process.env.AGENT_OFFICE_WATCHDOG_INTERVAL_MS = 'abc';
  process.env.AGENT_OFFICE_WATCHDOG_TIMEOUT_MS = 'NaN';
  let w = new WatchdogService(store, gateway);
  assert.equal(w.checkIntervalMs, 15000);
  assert.equal(w.stallTimeoutMs, 600000);
  process.env.AGENT_OFFICE_WATCHDOG_INTERVAL_MS = '0';
  process.env.AGENT_OFFICE_WATCHDOG_TIMEOUT_MS = '2500';
  w = new WatchdogService(store, gateway);
  assert.equal(w.checkIntervalMs, 15000);
  assert.equal(w.stallTimeoutMs, 2500);
  assert.equal(parseWatchdogMs('Infinity', 7000), 7000);
});

class NodeScriptAdapter extends BaseCliAdapter {
  provider = 'codex';
  async checkAvailable() {
    return { available: true };
  }
  runTask(request, onEvent, onOutput, script = '', stdinPayload) {
    const lines = [];
    return this.runStreamingTask({
      request,
      bin: { command: process.execPath, useShell: false },
      args: ['-e', script],
      cwd: process.cwd(),
      env: process.env,
      stdinPayload,
      emitter: this.createEmitter(request, onEvent),
      onOutput,
      onLine: (l) => lines.push(l),
      getSessionId: () => undefined,
      launchErrorBubble: 'launch failed',
    }).then((r) => ({ ...r, lines }));
  }
}
const req = {
  taskId: 't1',
  room: { id: 'room' },
  agent: { id: 'worker' },
  prompt: '',
};
test('streamed UTF-8 split across chunks is decoded intact; stdin EPIPE does not crash', async () => {
  const adapter = new NodeScriptAdapter();
  const chunks = [];
  const script =
    "const b=Buffer.from(JSON.stringify({text:'中文😀'})+'\\n');process.stdout.write(b.subarray(0,11));setTimeout(()=>process.stdout.write(b.subarray(11)),50);";
  const res = await adapter.runTask(
    req,
    () => {},
    (c) => chunks.push(c),
    script,
  );
  assert.equal(res.success, true);
  assert.equal(JSON.parse(res.lines[0]).text, '中文😀');
  assert.ok(chunks.join('').includes('中文😀'));
  assert.ok(!chunks.join('').includes('\ufffd'));
  const early = await adapter.runTask(
    { ...req, taskId: 't2' },
    () => {},
    undefined,
    'process.exit(0)',
    'x'.repeat(8 * 1024 * 1024),
  );
  assert.equal(early.success, true);
  assert.equal(adapter.activeProcessCount, 0);
  const buf = new NdjsonLineBuffer(10);
  assert.deepEqual(buf.push('a'.repeat(20)), []);
  assert.deepEqual(buf.push('tail\nok\n'), ['ok']);
});
test('stopAll kills tracked CLI processes', async () => {
  const adapter = new NodeScriptAdapter();
  const running = adapter.runTask(
    { ...req, taskId: 't3' },
    () => {},
    undefined,
    'setInterval(()=>{},1000)',
  );
  await delay(200);
  assert.equal(adapter.activeProcessCount, 1);
  await adapter.stopAll();
  const res = await running;
  assert.equal(res.success, false);
  assert.equal(adapter.activeProcessCount, 0);
});

test('stopRoomTasks cancels running and queued work, approvals and watchdog entries', async (t) => {
  const f = fixture(t);
  const { adapter, calls } = hangingAdapter();
  f.runtime.setAdapter('codex', adapter);
  const first = await f.runtime.dispatchTask(f.room, f.agent, {
    prompt: 'one',
    isolateWorktree: false,
    async: true,
  });
  const second = await f.runtime.dispatchTask(f.room, f.agent, {
    prompt: 'two',
    isolateWorktree: false,
    async: true,
  });
  for (let i = 0; i < 100 && calls.run === 0; i++) await delay(10);
  assert.equal(second.task.status, 'queued');
  const approval = await f.runtime.requestApproval(f.room, f.agent, {
    question: 'room-level?',
    wait: false,
  });
  await f.runtime.stopRoomTasks('room');
  assert.equal(f.store.getTask(first.task.id).status, 'cancelled');
  assert.equal(f.store.getTask(second.task.id).status, 'cancelled');
  assert.equal(f.store.getApproval(approval.id).status, 'rejected');
  assert.equal(f.watchdog.watched.size, 0);
  assert.deepEqual(calls.stop[0], ['room', 'worker']);
  await delay(50);
  assert.equal(calls.run, 1, 'queued task never starts after room stop');
});

function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'safe.directory=' + cwd.replaceAll('\\', '/'), ...args],
    { cwd, encoding: 'utf8' },
  );
}
test('explicit worktree removal deletes its branch; janitor removes only old merged worktrees', async (t) => {
  const f = fixture(t);
  git(f.root, 'init', '-q');
  writeFileSync(join(f.root, 'README.md'), 'x\n');
  git(f.root, 'add', 'README.md');
  git(
    f.root,
    '-c',
    'user.email=t@example.com',
    '-c',
    'user.name=T',
    'commit',
    '-q',
    '-m',
    'init',
  );
  const a = await f.worktree.prepareWorkerWorkspace(
    f.room,
    f.agent,
    'aaaaaaaa-1',
  );
  assert.ok(git(f.root, 'branch', '--list', a.worktreeBranch).trim());
  const removed = await f.worktree.removeWorktree(f.root, a.worktreePath);
  assert.deepEqual(removed, { removed: true, branchDeleted: true });
  assert.equal(git(f.root, 'branch', '--list', a.worktreeBranch).trim(), '');
  const old = await f.worktree.prepareWorkerWorkspace(
    f.room,
    f.agent,
    'bbbbbbbb-2',
  );
  const fresh = await f.worktree.prepareWorkerWorkspace(
    f.room,
    f.agent,
    'cccccccc-3',
  );
  const longAgo = new Date(Date.now() - 8 * 24 * 3600_000).toISOString();
  makeTask(f.store, 'old', {
    status: 'completed',
    worktreePath: old.worktreePath,
    worktreeBranch: old.worktreeBranch,
    completedAt: longAgo,
    createdAt: longAgo,
  });
  f.store.updateTask('old', { mergedAt: longAgo });
  makeTask(f.store, 'fresh', {
    status: 'completed',
    worktreePath: fresh.worktreePath,
    worktreeBranch: fresh.worktreeBranch,
  });
  f.store.updateTask('fresh', { mergedAt: new Date().toISOString() });
  f.store.upsertRegisteredRoom('room', f.root);
  assert.equal(await f.runtime.sweepMergedWorktrees(), 1);
  assert.equal(existsSync(old.worktreePath), false);
  assert.equal(existsSync(fresh.worktreePath), true);
  await f.worktree.removeWorktree(f.root, fresh.worktreePath);
});
