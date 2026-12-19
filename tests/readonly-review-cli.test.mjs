import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';

const require = createRequire(import.meta.url);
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
const request = {
  agent: {
    id: 'reviewer',
    roleType: 'worker',
    model: 'review-model',
    title: 'Reviewer',
    instructions: 'Inspect only.',
  },
  room: { id: 'room', folderPath: 'original' },
  workingDir: 'tree under review',
  prompt: 'Check the translation & placeholders.',
  readOnlyReview: true,
  sessionId: 'old-session',
  priorSummary: 'old-summary',
  memoryContext: 'old-memory',
};

// Windows .cmd wrappers are launched as `cmd.exe /d /s /c "<escaped line>"`; recover the CLI argv.
function cmdLineArgs(argv) {
  const line = argv.at(-1).slice(1, -1).replace(/\^(.)/g, '$1');
  return [...line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)]
    .slice(1)
    .map((m) => (m[1] === undefined ? m[2] : m[1].replace(/\\(.)/g, '$1')));
}

async function review(t, Adapter, events, useShell = false) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  let args, options;
  t.mock.method(safety, 'resolveSafeCliBinary', () => ({
    command: 'fake-cli',
    useShell,
  }));
  t.mock.method(safety, 'buildEnvWithGit', (env) => env);
  t.mock.method(require('node:child_process'), 'spawn', (_bin, argv, opts) => {
    args = opts.windowsVerbatimArguments ? cmdLineArgs(argv) : argv;
    options = opts;
    return child;
  });
  const pending = new Adapter().runTask(request, () => {});
  child.stdout.write(events.map((event) => JSON.stringify(event)).join('\n'));
  child.emit('close', 0);
  const result = await pending;
  assert.equal(options.cwd, request.workingDir);
  assert.equal(options.env.AGENT_OFFICE_SESSION_TOKEN, undefined);
  assert.equal(result.sessionId, undefined);
  assert.ok(args.includes(request.agent.model));
  const input = [args.join(' '), child.stdin.read()?.toString()].join(' ');
  assert.ok(input.includes(request.prompt));
  assert.doesNotMatch(
    input,
    /old-session|old-summary|old-memory|--conversation|--session-id|\bresume\b/,
  );
  return { args, result };
}

test('Codex review uses a fresh sandbox and only returns the final assistant message', async (t) => {
  const { args, result } = await review(t, CodexAdapter, [
    { type: 'thread.started', thread_id: 'new-session' },
    {
      type: 'item.completed',
      item: { type: 'agent_message', text: 'Checking…' },
    },
    {
      type: 'item.completed',
      item: { type: 'command_execution', aggregated_output: 'REVIEW_PASS' },
    },
    {
      type: 'item.completed',
      item: { type: 'agent_message', text: 'REVIEW_FAIL' },
    },
    { type: 'turn.completed' },
  ]);
  assert.equal(result.success, true);
  assert.equal(result.output, 'REVIEW_FAIL');
  assert.equal(args[args.indexOf('-s') + 1], 'read-only');
  assert.equal(args[args.indexOf('-a') + 1], 'never');
  assert.ok(args.includes('--ephemeral'));
  assert.doesNotMatch(
    args.join(' '),
    /--trust|workspace-write|agent-office-orchestrator/,
  );
});

test('Codex refuses a verdict when the turn was interrupted', async (t) => {
  const { result } = await review(t, CodexAdapter, [
    {
      type: 'item.completed',
      item: { type: 'agent_message', text: 'REVIEW_PASS' },
    },
  ]);
  assert.equal(result.success, false);
});

for (const shell of [false, true]) {
  test(`Antigravity review uses plan mode and terminal sandbox (shell=${shell})`, async (t) => {
    const { args, result } = await review(
      t,
      AntigravityAdapter,
      [
        {
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: 'REVIEW_PASS',
            conversation_id: 'new-session',
          },
        },
      ],
      shell,
    );
    assert.equal(result.success, true);
    assert.equal(result.output, 'REVIEW_PASS');
    assert.equal(args[args.indexOf('--mode') + 1], 'plan');
    assert.ok(args.includes('--sandbox'));
    assert.ok(args.includes('--disable-slash-commands'));
    assert.ok(!args.includes('--add-dir'));
    if (shell) assert.ok(!args.join(' ').includes(request.prompt));
  });
}

test('Antigravity review cannot pass from a tool event without a final response', async (t) => {
  const { result } = await review(t, AntigravityAdapter, [
    { event: 'step_update', step_update: { text: 'REVIEW_PASS' } },
  ]);
  assert.equal(result.success, false);
});

test('Factory review limits tools to file inspection without auto permissions', async (t) => {
  const { args, result } = await review(t, FactoryAdapter, [
    { type: 'completion', finalText: 'REVIEW_PASS', session_id: 'new-session' },
  ]);
  assert.equal(result.success, true);
  assert.equal(result.output, 'REVIEW_PASS');
  assert.ok(!args.includes('--auto'));
  assert.equal(args[args.indexOf('--only-tools') + 1], 'Read,Grep,Glob,LS');
});
