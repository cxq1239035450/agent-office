import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
  CodexAdapter,
  buildOrchestratorMcpOverrides,
} = require('../apps/server/dist/runtime/codex.adapter.js');
const {
  AntigravityAdapter,
} = require('../apps/server/dist/runtime/antigravity.adapter.js');
const request = {
  taskId: 'fixture',
  prompt: 'Connection test',
  room: { id: 'room', folderPath: process.cwd() },
  agent: {
    id: 'worker',
    title: 'Worker',
    instructions: 'Test only',
    roleType: 'worker',
  },
};

function child() {
  const c = new EventEmitter();
  c.stdin = new PassThrough();
  c.stdout = new PassThrough();
  c.stderr = new PassThrough();
  return c;
}

test('agy accepts a slow model list and falls back after 15 seconds without a response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const safety = require('../apps/server/dist/common/fs-safety.js');
  t.mock.method(safety, 'resolveSafeCliBinary', () => ({
    command: 'fake-agy',
    useShell: false,
  }));
  let catalog;
  t.mock.method(require('node:child_process'), 'spawn', (_bin, args) => {
    const c = child();
    if (args[0] === '--version') queueMicrotask(() => c.emit('close', 0));
    else catalog = c;
    return c;
  });
  const agy = new AntigravityAdapter();
  const slow = agy.checkAvailable();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(7500);
  catalog.stdout.write('live-model\tLive Model');
  catalog.emit('close', 0);
  assert.deepEqual((await slow).models, [
    { id: 'live-model', label: 'Live Model' },
  ]);

  const stalled = agy.checkAvailable();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(15_000);
  const fallback = await stalled;
  assert.match(fallback.reason, /超时/);
  assert.ok(fallback.models.length > 0);
});

test('agy can lose and recover login after a successful catalog check without restarting', async (t) => {
  const {
    safeProbe,
  } = require('../apps/server/dist/runtime/provider-diagnostics.js');
  const safety = require('../apps/server/dist/common/fs-safety.js');
  t.mock.method(safety, 'resolveSafeCliBinary', () => ({
    command: 'fake-agy',
    useShell: false,
  }));
  const catalogs = [
    'a\tFirst',
    'Authentication required https://private?token=secret',
    '',
    'b\tSecond',
  ];
  t.mock.method(require('node:child_process'), 'spawn', (_bin, args) => {
    const c = child();
    queueMicrotask(() => {
      c.stdout.write(args[0] === '--version' ? 'agy 1.2.3' : catalogs.shift());
      c.emit('close', 0);
    });
    return c;
  });
  const agy = new AntigravityAdapter();
  assert.equal((await safeProbe(agy)).models[0].id, 'a');
  const expired = await safeProbe(agy);
  assert.equal(expired.available, false);
  assert.equal(expired.diagnostic, 'login_required');
  assert.doesNotMatch(JSON.stringify(expired), /private|secret/);
  assert.equal((await safeProbe(agy)).diagnostic, 'models_unverified');
  const restored = await safeProbe(agy);
  assert.equal(restored.available, true);
  assert.equal(restored.models[0].id, 'b');
});

test('Codex failures remain failures even when process exits zero; reconnects are bounded', async (t) => {
  const c = child();
  let args;
  t.mock.method(require('node:child_process'), 'spawn', (_bin, argv) => {
    args = argv;
    return c;
  });
  const result = new CodexAdapter().runTask(request, () => {});
  c.stdout.write(
    JSON.stringify({
      type: 'turn.failed',
      error: { message: 'network retries exhausted' },
    }) + '\n',
  );
  c.emit('close', 0);
  assert.equal((await result).success, false);
  assert.match((await result).error, /network retries exhausted/);
  assert.ok(args.includes('features.unbounded_connection_retries=false'));
  assert.ok(
    args.includes(
      'mcp_servers.agent-office-orchestrator.tool_timeout_sec=1860',
    ),
  );
});

test('agy parses current protocol, including split lines and a failed result with exit zero', async (t) => {
  const c = child();
  const events = [];
  t.mock.method(require('node:child_process'), 'spawn', () => c);
  const pending = new AntigravityAdapter().runTask(request, (e) =>
    events.push(e),
  );
  const line = JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 2,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: 'read_file',
    },
  });
  c.stdout.write(line.slice(0, 30));
  c.stdout.write(line.slice(30) + '\n');
  c.stdout.write(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'test-session',
        status: 'FAILED',
        error: 'tool denied',
      },
    }) + '\n',
  );
  c.emit('close', 0);
  const result = await pending;
  assert.equal(result.success, false);
  assert.equal(result.sessionId, 'test-session');
  assert.match(result.error, /tool denied/);
  assert.ok(events.some((e) => e.status === 'calling_mcp'));
});

test('agy login failures return an actionable diagnostic without an OAuth URL', async (t) => {
  const c = child();
  t.mock.method(require('node:child_process'), 'spawn', () => c);
  const pending = new AntigravityAdapter().runTask(request, () => {});
  c.stderr.write('Authentication requ');
  c.stderr.write(
    'ired. Please visit the URL to log in: https://example.test/oauth?challenge=secret',
  );
  c.emit('close', 1);
  const result = await pending;
  assert.equal(result.success, false);
  assert.match(result.error, /运行 agy 完成登录/);
  assert.doesNotMatch(result.error, /challenge|https:/);
});

test('agy returns the complete review verdict for the supervisor and task detail', async (t) => {
  const c = child();
  const output = [];
  t.mock.method(require('node:child_process'), 'spawn', () => c);
  const pending = new AntigravityAdapter().runTask(
    request,
    () => {},
    (chunk) => output.push(chunk),
  );
  c.stdout.write(
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'REVIEW_PASS',
        conversation_id: 'review-session',
      },
    }) + '\n',
  );
  c.emit('close', 0);
  const result = await pending;
  assert.equal(result.success, true);
  assert.equal(result.output, 'REVIEW_PASS');
  assert.ok(
    output.some(
      (line) =>
        line.includes('"type":"agy.result"') && line.includes('REVIEW_PASS'),
    ),
  );
});

test('orchestrator long polls receive a timeout longer than the server maximum', () => {
  const flags = buildOrchestratorMcpOverrides(request, process.cwd());
  assert.ok(
    flags.includes(
      'mcp_servers.agent-office-orchestrator.tool_timeout_sec=1860',
    ),
  );
});
