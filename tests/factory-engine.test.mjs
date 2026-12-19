import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const {
  FactoryAdapter,
  discoverFactoryModels,
} = require('../apps/server/dist/runtime/factory.adapter.js');
const request = {
  taskId: 'task-1',
  room: { id: 'room', folderPath: 'D:/project & space' },
  agent: {
    id: 'dev',
    provider: 'factory',
    roleType: 'worker',
    model: 'claude-opus-5-5',
    title: 'Developer',
    instructions: 'Follow scope.',
  },
  prompt: 'Fix "quoted" text & keep `literal`\n中文',
  mandate: 'Local changes only',
  workingDir: 'D:/project & space/worktree',
};
const cliHelp = `Usage: droid exec [options] [prompt]
  -o, --output-format <format>  text|json|stream-json
  -m, --model <id> Model ID (default: claude-opus-5-5)
Available Models:
  claude-opus-5-5              Opus 5.5 (default)
  gpt-6.2-sol                  GPT-6.2 Sol
  old-model                    Old [Deprecated]

Reasoning Effort:
  low                          Not a model
`;
function createChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 12345;
  return child;
}
function harness(run, extra = {}) {
  const calls = [];
  const children = [];
  const kills = [];
  const adapter = new FactoryAdapter({
    resolveBinary: () => ({ command: 'droid.exe', useShell: false }),
    spawnProcess: (command, args, options) => {
      const child = createChild();
      children.push(child);
      const call = { command, args, options, input: '' };
      calls.push(call);
      child.stdin.on('data', (chunk) => {
        call.input += chunk.toString();
      });
      queueMicrotask(() => run(child, call));
      return child;
    },
    stopProcess: (child) => {
      kills.push(child);
      child.emit('close', null);
    },
    ...extra,
  });
  return { adapter, calls, children, kills };
}
const emit = (child, value) => child.stdout.write(JSON.stringify(value) + '\n');

test('Factory model discovery uses installed help/custom settings without disclosing credentials', () => {
  const found = discoverFactoryModels(cliHelp, {
    model: 'custom:local-0',
    apiKey: 'secret',
    customModels: [
      {
        displayName: 'Local Model',
        model: 'provider-model',
        apiKey: 'secret',
        baseUrl: 'private',
      },
      { id: 'custom:explicit', displayName: 'Explicit', apiKey: 'secret' },
    ],
  });
  assert.equal(found.defaultModel, 'custom:local-0');
  assert.deepEqual(
    found.models.map((m) => m.id),
    [
      'claude-opus-5-5',
      'gpt-6.2-sol',
      'custom:Local-Model-0',
      'custom:explicit',
      'custom:local-0',
    ],
  );
  assert.ok(!JSON.stringify(found).includes('secret'));
  assert.ok(!found.models.some((m) => m.id === 'low'));
});

test('Factory availability probes version and help, with bounded timeout and no model calls', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'office-factory-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, 'settings.json'),
    JSON.stringify({ model: 'gpt-6.2-sol', apiKey: 'not-output' }),
  );
  const h = harness(
    (child, call) => {
      child.stdout.write(call.args[0] === '--version' ? '1.24.0' : cliHelp);
      child.emit('close', 0);
    },
    { settingsDirectory: directory },
  );
  const result = await h.adapter.checkAvailable();
  assert.equal(result.available, true);
  assert.equal(result.defaultModel, 'gpt-6.2-sol');
  assert.equal(result.version, '1.24.0');
  assert.deepEqual(
    h.calls.map((c) => c.args),
    [['--version'], ['exec', '--help']],
  );
  const timeout = harness(() => {}, { probeTimeoutMs: 10 });
  const timedOut = await timeout.adapter.checkAvailable();
  assert.equal(timedOut.available, false);
  assert.match(timedOut.reason, /超时/);
  assert.equal(timeout.kills.length, 1);
});

test('Factory sends prompts via stdin, preserves cwd and session, parses real completion contract', async () => {
  const events = [],
    logs = [];
  const h = harness((child) => {
    emit(child, { type: 'system', subtype: 'init', session_id: 'session-2' });
    emit(child, {
      type: 'tool_call',
      toolName: 'Execute',
      id: 'tool-1',
      parameters: { command: 'pnpm test' },
    });
    emit(child, { type: 'message', role: 'assistant', content: 'Working' });
    const bytes = Buffer.from(
      JSON.stringify({
        type: 'completion',
        finalText: '中文 result',
        numTurns: 1,
        durationMs: 10,
        session_id: 'session-2',
      }),
    );
    const split = bytes.indexOf(Buffer.from('中文')) + 1;
    child.stdout.write(bytes.subarray(0, split));
    child.stdout.write(bytes.subarray(split));
    child.emit('close', 0);
  });
  const result = await h.adapter.runTask(
    { ...request, sessionId: 'previous-session' },
    (e) => events.push(e),
    (chunk, stream) => logs.push({ chunk, stream }),
  );
  assert.equal(result.success, true);
  assert.equal(result.output, '中文 result');
  assert.equal(result.sessionId, 'session-2');
  const call = h.calls[0];
  assert.deepEqual(call.args, [
    'exec',
    '--output-format',
    'stream-json',
    '--auto',
    'medium',
    '--model',
    'claude-opus-5-5',
    '--session-id',
    'previous-session',
  ]);
  assert.equal(call.options.shell, false);
  assert.equal(call.options.cwd, request.workingDir);
  assert.ok(call.input.includes(request.prompt));
  assert.ok(!call.args.includes(request.prompt));
  assert.equal(call.options.env.AGENT_OFFICE_ROLE, 'worker');
  assert.equal(call.options.env.AGENT_OFFICE_TASK_ID, 'task-1');
  assert.equal(call.options.env.AGENT_OFFICE_AGENT_ID, 'dev');
  assert.ok(call.options.env.AGENT_OFFICE_SESSION_TOKEN);
  assert.ok(events.some((e) => e.status === 'running_cmd'));
  assert.equal(events.at(-1).status, 'idle');
  assert.equal(JSON.parse(logs.at(-1).chunk).type, 'factory.result');
});

test('Factory fails closed on missing completion, empty output, CLI error and nonzero exits', async () => {
  for (const [frames, code] of [
    [[], 0],
    [[{ type: 'message', content: 'partial' }], 0],
    [[{ type: 'completion', finalText: '' }], 0],
    [
      [
        { type: 'error', message: 'Authentication required' },
        { type: 'completion', finalText: 'partial' },
      ],
      0,
    ],
    [[{ type: 'completion', finalText: 'partial' }], 1],
    [[{ type: 'result', subtype: 'error', result: 'partial' }], 0],
  ]) {
    const h = harness((child) => {
      frames.forEach((frame) => emit(child, frame));
      child.emit('close', code);
    });
    const result = await h.adapter.runTask(request, () => {});
    assert.equal(result.success, false);
    assert.ok(result.error);
  }
  const h = harness((child) => child.emit('error', new Error('ENOENT')));
  assert.equal((await h.adapter.runTask(request, () => {})).success, false);
});

test('Factory rejects unsafe arguments and shell wrappers before spawning', async () => {
  for (const model of ['--bad', 'a & calc', 'a\n-b']) {
    const h = harness(() => {});
    assert.equal(
      (
        await h.adapter.runTask(
          { ...request, agent: { ...request.agent, model } },
          () => {},
        )
      ).success,
      false,
    );
    assert.equal(h.calls.length, 0);
  }
  const h = harness(() => {}, {
    resolveBinary: () => ({ command: 'droid.cmd', useShell: true }),
  });
  assert.equal((await h.adapter.checkAvailable()).available, false);
  assert.equal((await h.adapter.runTask(request, () => {})).success, false);
  assert.equal(h.calls.length, 0);
});

test('Factory cancellation matches room, member and task; unrelated runs remain active', async () => {
  const h = harness(() => {});
  const first = h.adapter.runTask(request, () => {});
  const second = h.adapter.runTask(
    { ...request, taskId: 'task-2', agent: { ...request.agent, id: 'other' } },
    () => {},
  );
  await h.adapter.stopTask('wrong-room', 'dev', 'task-1');
  await h.adapter.stopTask('room', 'wrong-agent', 'task-1');
  assert.equal(h.kills.length, 0);
  await h.adapter.stopTask('room', 'dev', 'task-1');
  assert.equal((await first).success, false);
  assert.equal(h.kills.length, 1);
  emit(h.children[1], { type: 'completion', finalText: 'done' });
  h.children[1].emit('close', 0);
  assert.equal((await second).success, true);
});

test('Factory bounds malformed streaming lines and handles stdin failure', async () => {
  const overflow = harness((child) =>
    child.stdout.write('x'.repeat(1_048_577)),
  );
  assert.equal(
    (await overflow.adapter.runTask(request, () => {})).success,
    false,
  );
  assert.equal(overflow.kills.length, 1);
  const broken = harness((child) =>
    child.stdin.emit('error', new Error('EPIPE')),
  );
  assert.equal(
    (await broken.adapter.runTask(request, () => {})).success,
    false,
  );
});

test('Factory lead can orchestrate headlessly without shell or unrelated tools', async () => {
  const h = harness((child) => {
    emit(child, { type: 'completion', finalText: 'done' });
    child.emit('close', 0);
  });
  await h.adapter.runTask(
    {
      ...request,
      workingDir: request.room.folderPath,
      agent: { ...request.agent, roleType: 'lead' },
    },
    () => {},
  );
  const args = h.calls[0].args;
  assert.equal(args[args.indexOf('--auto') + 1], 'high');
  const allowed = args[args.indexOf('--only-tools') + 1].split(',');
  assert.ok(allowed.includes('MCP:agent-office-orchestrator'));
  for (const name of [
    'Execute',
    'Create',
    'Edit',
    'Task',
    'SpawnAgent',
    'MCP:antigravity',
  ])
    assert.ok(!allowed.includes(name));
  assert.ok(!args.includes('--skip-permissions-unsafe'));
});

test('Factory cancellation embedded in a Script result cannot become completed', async () => {
  const h = harness((child) => {
    emit(child, {
      type: 'tool_result',
      isError: true,
      error: { message: 'delegate_task: Tool execution cancelled by user' },
    });
    emit(child, { type: 'completion', finalText: 'Could not dispatch' });
    child.emit('close', 0);
  });
  const result = await h.adapter.runTask(request, () => {});
  assert.equal(result.success, false);
  assert.match(result.error, /工具调用被取消/);
});

test('Factory reading an old cancellation log does not fail a successful task', async () => {
  const h = harness((child) => {
    emit(child, {
      type: 'tool_result',
      isError: false,
      value: 'Historical log: Tool execution cancelled by user',
    });
    emit(child, { type: 'completion', finalText: 'Actual work completed' });
    child.emit('close', 0);
  });
  assert.equal((await h.adapter.runTask(request, () => {})).success, true);
});
