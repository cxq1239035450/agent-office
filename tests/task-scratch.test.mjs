import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const require = createRequire(import.meta.url);
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');
const {
  WatchdogService,
} = require('../apps/server/dist/runtime/watchdog.service.js');
const {
  RuntimeService,
} = require('../apps/server/dist/runtime/runtime.service.js');
const {
  MemoryService,
} = require('../apps/server/dist/memory/memory.service.js');
const {
  removeTaskScratch,
  scratchEnv,
} = require('../apps/server/dist/runtime/task-scratch.js');
const safety = require('../apps/server/dist/common/fs-safety.js');
const {
  CodexAdapter,
} = require('../apps/server/dist/runtime/codex.adapter.js');
const {
  AntigravityAdapter,
} = require('../apps/server/dist/runtime/antigravity.adapter.js');
const {
  FactoryAdapter,
} = require('../apps/server/dist/runtime/factory.adapter.js');

const pass =
  '<office-review>{"verdict":"passed","issues":[],"evidence":["checked page.tsx"]}</office-review>';
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.email=a@test.example', '-c', 'user.name=Test', ...args],
    { cwd },
  );

function setup(t, work) {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-scratch-'));
  const dir = join(root, 'repo');
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'page.tsx'), 'first\n');
  git(dir, 'add', 'page.tsx');
  git(dir, 'commit', '-qm', 'first');
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {} };
  const memory = {
    buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async () => ({
      cleanedOutput: 'done',
      notesAdded: 0,
    }),
  };
  const runtime = new RuntimeService(
    gateway,
    store,
    new WorktreeService({ syncRoomToDir: async () => {} }),
    new WatchdogService(store, gateway),
    memory,
  );
  const writer = {
    id: 'site',
    name: '维护',
    title: '网站维护',
    provider: 'codex',
    roleType: 'worker',
    model: 'gpt-6.2-astra',
  };
  const reviewer = {
    ...writer,
    id: 'inspect',
    name: '独立复查',
    title: '质量复查员',
    model: 'gpt-6.2-sol',
  };
  const room = {
    id: 'scratch-test',
    leadAgentId: 'lead',
    folderPath: dir,
    agents: [writer, reviewer],
  };
  const calls = [];
  runtime.setAdapter('codex', {
    async runTask(req) {
      calls.push({
        ...req,
        scratchExisted: !!req.scratchDir && existsSync(req.scratchDir),
      });
      if (req.readOnlyReview) return { success: true, output: pass };
      work(req);
      return { success: true, output: 'done' };
    },
  });
  t.after(() => {
    runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const run = async () =>
    (
      await runtime.dispatchTask(room, writer, {
        prompt: 'Add product to page.tsx',
        routeMode: 'delegated',
        async: false,
      })
    ).task;
  const wait = async (task) =>
    (await runtime.waitForTasks(room, { taskIds: [task.id], timeoutMs: 30000 }))
      .tasks[0];
  return { run, wait, calls, room };
}

test('isolated workers get a server-owned scratch dir that review ignores and the server deletes', async (t) => {
  const f = setup(t, (req) => {
    writeFileSync(join(req.workingDir, 'page.tsx'), 'candidate\n');
    const clone = join(req.scratchDir, 'rehearsal');
    mkdirSync(clone, { recursive: true });
    execFileSync('git', ['init', '-q', clone]);
    writeFileSync(join(clone, 'notes.ts'), 'export const x = 1\n');
    git(clone, 'add', 'notes.ts');
    git(clone, 'commit', '-qm', 'rehearsal');
  });
  const task = await f.run();
  const worker = f.calls[0];
  assert.ok(worker.scratchExisted);
  const rel = relative(worker.workingDir, worker.scratchDir).replace(
    /\\/g,
    '/',
  );
  assert.match(rel, /^\.agent-office\/tmp\/[A-Za-z0-9_-]{1,8}$/);
  assert.equal(existsSync(worker.scratchDir), false);
  assert.match(task.summary, /变更文件 \(1\): M page\.tsx/);
  const final = await f.wait(task);
  assert.equal(final.review.status, 'passed', JSON.stringify(final.review));
  const review = f.calls.find((c) => c.readOnlyReview);
  assert.equal(review.scratchDir, undefined);
});

test('scratch-only output is not a reviewable change', async (t) => {
  const f = setup(t, (req) =>
    writeFileSync(join(req.scratchDir, 'patch.diff'), 'tmp\n'),
  );
  const task = await f.run();
  assert.equal(task.status, 'completed', task.error);
  assert.equal(task.review, undefined);
  assert.equal(f.calls.length, 1);
});

test('scratch helpers only clean their own folder and expose TEMP, TMP and TMPDIR', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-scratch-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, 'keep');
  mkdirSync(outside);
  await removeTaskScratch(join(root, 'wt'), outside);
  await removeTaskScratch(
    join(root, 'wt'),
    join(root, 'wt', '.agent-office', 'tmp'),
  );
  assert.ok(existsSync(outside));
  assert.deepEqual(scratchEnv('X'), { TEMP: 'X', TMP: 'X', TMPDIR: 'X' });
  assert.deepEqual(scratchEnv(undefined), {});
});

for (const Adapter of [CodexAdapter, AntigravityAdapter, FactoryAdapter]) {
  test(`${Adapter.name} points TEMP at the scratch dir and tells the worker the server cleans it`, async (t) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {},
    });
    let args, options;
    t.mock.method(safety, 'resolveSafeCliBinary', () => ({
      command: 'fake-cli',
      useShell: false,
    }));
    t.mock.method(safety, 'buildEnvWithGit', (env) => env);
    t.mock.method(
      require('node:child_process'),
      'spawn',
      (_bin, argv, opts) => {
        args = argv;
        options = opts;
        return child;
      },
    );
    const scratchDir = join('wt', '.agent-office', 'tmp', 'abc12345');
    const pending = new Adapter().runTask(
      {
        agent: {
          id: 'w',
          roleType: 'worker',
          model: 'm',
          title: 'Worker',
          instructions: 'Edit.',
        },
        room: { id: 'room', folderPath: 'main' },
        workingDir: 'wt',
        taskId: 'abc12345-task',
        prompt: 'Do the job.',
        scratchDir,
      },
      () => {},
    );
    child.emit('close', 0);
    await pending;
    assert.equal(options.env.TEMP, scratchDir);
    assert.equal(options.env.TMP, scratchDir);
    assert.equal(options.env.TMPDIR, scratchDir);
    const input = [args.join(' '), child.stdin.read()?.toString()].join(' ');
    assert.ok(input.includes(scratchDir));
    assert.match(input, /不需要也不要自己递归删除/);
  });
}
test('recorded memory keeps a single date tag when the agent already wrote one', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-memdate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const room = {
    id: 'mem',
    name: 'mem',
    folderPath: root,
    leadAgentId: 'lead',
    agents: [
      {
        id: 'lead',
        name: '主管',
        title: '主管',
        provider: 'codex',
        roleType: 'lead',
      },
    ],
  };
  const { savedTo } = await new MemoryService().recordMemory(room, 'lead', {
    scope: 'self',
    content: '[2026-12-15] [2026-12-15] codex 沙箱说明',
    kind: 'pitfall',
  });
  const text = readFileSync(savedTo, 'utf8');
  assert.match(text, /- \[\d{4}-\d{2}-\d{2}\] codex 沙箱说明/);
  assert.doesNotMatch(text, /\] \[2026-12-15\]/);
});
