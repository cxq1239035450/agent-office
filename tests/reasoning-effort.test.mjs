import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';

const require = createRequire(import.meta.url);
const safety = require('../apps/server/dist/common/fs-safety.js');
const {
  safeProbe,
} = require('../apps/server/dist/runtime/provider-diagnostics.js');
const {
  CodexAdapter,
} = require('../apps/server/dist/runtime/codex.adapter.js');
const {
  AntigravityAdapter,
} = require('../apps/server/dist/runtime/antigravity.adapter.js');
const {
  FactoryAdapter,
  discoverFactoryModels,
} = require('../apps/server/dist/runtime/factory.adapter.js');

for (const [Adapter, flag, expected] of [
  [CodexAdapter, '-c', 'model_reasoning_effort="high"'],
  [AntigravityAdapter, '--effort', 'high'],
  [FactoryAdapter, '--reasoning-effort', 'high'],
]) {
  test(`${Adapter.name} passes per-member effort for new, resumed and review calls only when set`, async (t) => {
    t.mock.method(safety, 'resolveSafeCliBinary', () => ({
      command: 'fake-cli',
      useShell: false,
    }));
    t.mock.method(safety, 'buildEnvWithGit', (env) => env);
    const calls = [];
    t.mock.method(require('node:child_process'), 'spawn', (_bin, argv) => {
      calls.push(argv);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      queueMicrotask(() => child.emit('close', 1));
      return child;
    });
    const adapter = new Adapter();
    const run = (reasoningEffort, options = {}) =>
      adapter.runTask(
        {
          agent: {
            id: 'dev',
            provider: adapter.provider,
            title: 'Dev',
            roleType: 'worker',
            instructions: 'Inspect',
            model: 'my-model',
            reasoningEffort,
          },
          room: { id: 'room', folderPath: process.cwd() },
          prompt: 'Test',
          ...options,
        },
        () => {},
      );
    for (const options of [
      {},
      { sessionId: 'prior' },
      { readOnlyReview: true, sessionId: 'prior' },
    ]) {
      await run('high', options);
      const args = calls.at(-1);
      assert.ok(args.includes('my-model'));
      assert.equal(
        args.includes('prior'),
        !!options.sessionId && !options.readOnlyReview,
      );
      assert.ok(
        args.some((arg, i) => arg === flag && args[i + 1] === expected),
      );
      if (options.readOnlyReview) assert.ok(!args.includes('--auto'));
    }
    await run(undefined);
    assert.ok(
      !calls
        .at(-1)
        .some((arg) =>
          /model_reasoning_effort|^--(reasoning-)?effort$/.test(arg),
        ),
    );
    const invalid = await run('high --auto').catch(() => ({ success: false }));
    assert.equal(invalid.success, false);
    assert.equal(calls.length, 4);
  });
}

test('model capabilities use only advertised effort levels and exclude arbitrary metadata', async () => {
  const probe = (provider, models) =>
    safeProbe({
      provider,
      checkAvailable: async () => ({ available: true, models }),
    });
  const agy = await probe(
    'antigravity',
    ['neon-low', 'neon-xhigh', 'carbon-high'].map((id) => ({ id, label: id })),
  );
  assert.deepEqual(agy.models[0].reasoningEfforts, ['low', 'xhigh']);
  assert.deepEqual(agy.models[2].reasoningEfforts, ['high']);
  const codex = await probe('codex', [
    {
      id: 'gpt',
      label: 'GPT',
      reasoningEfforts: ['high', 'secret', 'high', 'ultra'],
    },
  ]);
  assert.deepEqual(codex.models[0].reasoningEfforts, ['high', 'ultra']);
  const droid = discoverFactoryModels(`Available Models:
  auto         Auto Model
  model-a      Model A (default)
Model details:
  - Auto Model: supports reasoning: No; supported: [none]; default: none
  - Model A: supports reasoning: Yes; supported: [off, high, max]; default: high`);
  assert.deepEqual(
    droid.models.map((m) => m.reasoningEfforts),
    [[], ['off', 'high', 'max']],
  );
});
