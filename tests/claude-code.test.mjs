import './fixtures/local-only.cjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const {
  ClaudeAdapter,
} = require('../apps/server/dist/runtime/claude.adapter.js');
const {
  StateStoreService,
} = require('../apps/server/dist/store/state-store.service.js');
const {
  resolveTerminalLaunch,
} = require('../apps/server/dist/terminal/terminal-launch.js');
const {
  getServerSessionToken,
} = require('../apps/server/dist/common/local-auth.js');
const safety = require('../apps/server/dist/common/fs-safety.js');
const { normalizeReviewModelKey } = require('../packages/shared/dist/index.js');
const orchestrator = 'agent-office-orchestrator';
const lead = {
  roleType: 'lead',
  id: 'lead',
  provider: 'claude',
  title: 'Lead',
  model: 'sonnet',
  reasoningEffort: 'high',
  instructions: 'Coordinate',
  mcpServers: ['docs', 'events', 'disabled'],
};
const room = {
  id: 'room',
  folderPath: 'workspace',
  leadAgentId: lead.id,
  mcpServers: [
    {
      name: 'docs',
      transport: 'stdio',
      enabled: true,
      command: 'tool',
      env: { AUTH_TOKEN: 'private-header' },
      args: ['private-parameter'],
    },
    {
      name: 'events',
      transport: 'http',
      enabled: true,
      url: 'https://example.invalid/private-link',
    },
    {
      name: 'disabled',
      transport: 'stdio',
      command: 'disabled',
      enabled: false,
    },
    {
      name: 'unassigned',
      transport: 'stdio',
      command: 'unassigned',
      enabled: true,
    },
  ],
};
const request = {
  room,
  agent: lead,
  prompt: 'write a plan & quit',
  taskId: 'task',
  routeMode: 'router',
  sessionId: 'older-session',
  priorSummary: 'unused-summary',
};
const init = {
  type: 'system',
  subtype: 'init',
  model: 'claude-sonnet-4-6',
  session_id: 'new-session',
  mcp_servers: [{ name: orchestrator, status: 'connected' }],
};
const tool = {
  type: 'assistant',
  message: {
    content: [
      {
        type: 'tool_use',
        id: 'abc',
        name: 'mcp__' + orchestrator + '__list_room_agents',
      },
    ],
  },
};
const end = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'response',
  usage: { input_tokens: 38, cache_read_input_tokens: 15, output_tokens: 9 },
};
const frames = [
  init,
  tool,
  {
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 'abc', content: 'not a response' },
      ],
    },
  },
  { ...end, result: 'nested', parent_tool_use_id: 'abc' },
  end,
];

function binary(t) {
  t.mock.method(safety, 'resolveSafeCliBinary', (name) => {
    assert.equal(name, 'claude');
    return { command: process.execPath, useShell: false };
  });
}

async function simulate(t, events, overrides = {}, code = 0) {
  binary(t);
  const adapter = new ClaudeAdapter();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const updates = [],
    sessionIds = [];
  let args, options;
  t.mock.method(safety, 'buildEnvWithGit', (extra) => ({
    ...extra,
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    AGENT_OFFICE_SESSION_TOKEN: 'host',
    AGENT_OFFICE_TERMINAL_TOKEN: 'host',
  }));
  t.mock.method(adapter, 'spawnCli', (_bin, argv, opts) => {
    args = argv;
    options = opts;
    return child;
  });
  const pending = adapter.runTask(
    { ...request, ...overrides, onSessionId: (id) => sessionIds.push(id) },
    (event) => updates.push(event),
  );
  const data = events
    .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
    .join('\n');
  child.stdout.write(data.slice(0, 17));
  child.stdout.write(data.slice(17));
  child.emit('close', code);
  return {
    result: await pending,
    updates,
    sessionIds,
    options,
    args,
    flag: (key) => args[args.indexOf(key) + 1],
  };
}

test('Claude streams one top-level final result, checkpoints its session and forwards only assigned MCP servers', async (t) => {
  const { args, options, updates, sessionIds, flag, result } = await simulate(
    t,
    [
      ...frames.slice(0, -1),
      { type: 'system', subtype: 'api_retry', error_status: 429 },
      end,
    ],
  );
  assert.deepEqual(result, {
    success: true,
    sessionId: 'new-session',
    model: 'claude-sonnet-4-6',
    output: 'response',
  });
  assert.deepEqual(sessionIds, ['new-session']);
  assert.ok(updates.some((e) => e.status === 'calling_mcp'));
  assert.ok(updates.some((e) => e.bubbleText?.includes('429')));
  assert.equal(options.cwd, room.folderPath);
  assert.equal(flag('--model'), 'sonnet');
  assert.equal(flag('--effort'), 'high');
  assert.equal(flag('--resume'), 'older-session');
  assert.equal(flag('--output-format'), 'stream-json');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(flag('--permission-mode'), 'dontAsk');
  assert.match(flag('--allowedTools'), /list_room_agents/);
  assert.doesNotMatch(flag('--tools'), /Bash|Edit|Agent|Write/);
  assert.match(options.stdinPayload, /write a plan & quit/);
  assert.doesNotMatch(options.stdinPayload, /unused-summary/);
  const config = JSON.parse(flag('--mcp-config')).mcpServers;
  assert.deepEqual(Object.keys(config), [orchestrator, 'docs', 'events']);
  assert.equal(config[orchestrator].env.AGENT_OFFICE_ROLE, 'lead');
  assert.equal(config[orchestrator].env.AGENT_OFFICE_TASK_ID, 'task');
  assert.equal(options.env.AGENT_OFFICE_SESSION_TOKEN, getServerSessionToken());
  assert.equal(options.env.CLAUDECODE, undefined);
  assert.equal(options.env.AGENT_OFFICE_TERMINAL_TOKEN, undefined);
  assert.ok(!args.join(' ').includes(getServerSessionToken()));
  assert.doesNotMatch(args.join(' '), /private-|write a plan/);
  const expand = (placeholder) => options.env[placeholder.slice(2, -1)];
  assert.equal(expand(config.docs.env.AUTH_TOKEN), 'private-header');
  assert.equal(
    expand(config.events.url),
    'https://example.invalid/private-link',
  );
  assert.equal(expand(config.docs.args[0]), 'private-parameter');
});

test('worker does not automatically grant shell access under workspace policy', async (t) => {
  const { flag, options } = await simulate(t, [end], {
    agent: { ...lead, id: 'worker', roleType: 'worker' },
    sessionId: undefined,
    workingDir: 'isolated',
  });
  assert.equal(options.cwd, 'isolated');
  assert.equal(
    JSON.parse(flag('--mcp-config')).mcpServers[orchestrator].env
      .AGENT_OFFICE_ROLE,
    'worker',
  );
  assert.equal(flag('--permission-mode'), 'acceptEdits');
  assert.match(flag('--tools'), /Write/);
  assert.doesNotMatch(flag('--allowedTools'), /Bash/);
  assert.match(options.stdinPayload, /unused-summary/);
});

test('restricted review has no thread, MCP credentials, memory, write tools or persisted state', async (t) => {
  const { args, flag, result, options, sessionIds } = await simulate(
    t,
    [init, end],
    {
      readOnlyReview: true,
      workingDir: 'review',
      memoryContext: 'memory-fixture',
      skillContext: 'skill-fixture',
    },
  );
  assert.ok(result.success);
  assert.equal(result.sessionId, undefined);
  assert.deepEqual(sessionIds, []);
  assert.ok(
    args.includes('--restricted') && args.includes('--no-session-persistence'),
  );
  assert.equal(flag('--tools'), 'Read,Glob,Grep');
  assert.equal(flag('--allowedTools'), 'Read,Glob,Grep');
  assert.equal(flag('--permission-mode'), 'dontAsk');
  assert.equal(options.env.AGENT_OFFICE_SESSION_TOKEN, undefined);
  assert.doesNotMatch(args.join(' '), /--resume|--mcp-config/);
  assert.doesNotMatch(
    options.stdinPayload,
    /memory-fixture|skill-fixture|unused-summary/,
  );
});

for (const [label, events, options = {}, exit = 0] of [
  ['partial stream', [init, tool, 'garbled']],
  ['nested result', [{ ...end, parent_tool_use_id: 'abc' }]],
  ['upstream error', [{ ...end, is_error: true, result: 'limited' }]],
  ['CLI exit failure', [end], {}, 1],
  [
    'disconnected workspace',
    [{ ...init, mcp_servers: [{ name: orchestrator, status: 'failed' }] }, end],
  ],
  ['denied review action', [tool, end], { readOnlyReview: true }],
  ['blank answer', [{ ...end, result: ' ' }]],
])
  test('Claude cannot report success after ' + label, async (t) => {
    const { result } = await simulate(t, events, options, exit);
    assert.equal(result.success, false);
    assert.ok(result.error);
  });

test('quota failures surface an actionable message without raw stream frames or request IDs', async (t) => {
  const { result } = await simulate(
    t,
    [
      init,
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'API Error (429) 余额不足或无可用资源包 [request-id-secret]',
      },
    ],
    {},
    1,
  );
  assert.equal(result.success, false);
  assert.equal(result.output, result.error);
  assert.match(result.output, /余额不足/);
  assert.doesNotMatch(
    result.output,
    /session_id|request-id-secret|mcp_servers/,
  );
});

test('diagnostics check the CLI and sign-in without starting a model turn', async (t) => {
  binary(t);
  const adapter = new ClaudeAdapter();
  let loggedIn = false,
    help = '--strict-mcp-config --restricted stream-json --tools --resume';
  t.mock.method(adapter, 'captureCliOutput', async (_, args) => {
    assert.ok(['--version', '--help', 'auth'].includes(args[0]));
    return {
      code: 0,
      stdout:
        args[0] === 'auth'
          ? JSON.stringify({ loggedIn })
          : args[0] === '--help'
            ? help
            : '2.1.353 (Claude Code)',
    };
  });
  assert.match((await adapter.checkAvailable()).reason, /尚未登录/);
  loggedIn = true;
  const detected = await adapter.checkAvailable();
  assert.equal(detected.available, true);
  assert.deepEqual(
    detected.models.map((m) => m.id),
    ['sonnet', 'opus', 'haiku'],
  );
  help = 'stream-json';
  assert.equal((await adapter.checkAvailable()).available, false);
});

test('stored Claude detail contains tool status, token counts and the final response only', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'office-claude-'));
  const store = new StateStoreService(dir);
  t.after(() => {
    store.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const logPath = join(dir, 'test.log');
  writeFileSync(
    logPath,
    '--- STREAM ---\n' + frames.map((p) => JSON.stringify(p)).join('\n') + '\n',
  );
  const detail = await store.extractTaskDetail({
    provider: 'claude',
    id: 'abc',
    roomId: 'room',
    logPath,
  });
  assert.equal(detail.fullResponse, 'response');
  assert.deepEqual(detail.messages, ['response']);
  assert.equal(detail.steps[0].status, 'done');
  assert.equal(detail.steps[0].title, tool.message.content[0].name);
  assert.deepEqual(detail.usage, {
    inputTokens: 38,
    cachedInputTokens: 15,
    outputTokens: 9,
  });
});

test('interactive Claude uses the configured model and effort and has no desktop token', (t) => {
  binary(t);
  const terminal = resolveTerminalLaunch(
    { ...room, folderPath: tmpdir() },
    lead,
    'agent',
  );
  assert.equal(terminal.file, process.execPath);
  assert.deepEqual(terminal.args, ['--model', 'sonnet', '--effort', 'high']);
  assert.equal(terminal.env.AGENT_OFFICE_SESSION_TOKEN, undefined);
});

test('a Claude alias and its concrete model cannot independently approve each other', () => {
  assert.equal(
    normalizeReviewModelKey('sonnet'),
    normalizeReviewModelKey('anthropic/claude-sonnet-4-6-high'),
  );
  assert.equal(
    normalizeReviewModelKey('haiku'),
    normalizeReviewModelKey('claude-3-5-haiku-20241022'),
  );
  assert.notEqual(
    normalizeReviewModelKey('opus'),
    normalizeReviewModelKey('sonnet'),
  );
});

test('reject launcher flags supplied as a model or session identifier before spawn', async (t) => {
  binary(t);
  const adapter = new ClaudeAdapter();
  await assert.rejects(
    adapter.runTask({ ...request, sessionId: '--flag' }, () => {}),
    /sessionId/,
  );
  await assert.rejects(
    adapter.runTask(
      { ...request, agent: { ...lead, model: '--flag' } },
      () => {},
    ),
    /model/,
  );
});
