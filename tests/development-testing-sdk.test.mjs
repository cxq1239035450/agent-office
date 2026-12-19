import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import test from 'node:test';
import { defineDevelopmentTestingWorkflow } from '../integrations/mastra-runtime/src/mastra/development-testing.mjs';

const directory = process.env.MASTRA_TEST_PACKAGE_DIR;
test(
  'real installed Mastra SDK registers the graph and enforces independent-test acceptance',
  {
    skip: directory
      ? false
      : 'Set MASTRA_TEST_PACKAGE_DIR to an installed Mastra project',
  },
  async () => {
    const require = createRequire(resolve(directory, 'package.json'));
    const [{ Mastra }, sdk, { z }] = await Promise.all([
      import(pathToFileURL(require.resolve('@mastra/core/mastra')).href),
      import(pathToFileURL(require.resolve('@mastra/core/workflows')).href),
      import(pathToFileURL(require.resolve('zod')).href),
    ]);
    for (const verdict of ['passed', 'failed', 'blocked']) {
      const calls = [];
      const developer = {
        id: 'dev',
        name: 'Dev',
        roleType: 'worker',
        provider: 'codex',
        model: 'model-a',
      };
      const tester = {
        id: 'qa',
        name: 'QA',
        roleType: 'worker',
        provider: 'codex',
        model: 'model-b',
      };
      const workflow = defineDevelopmentTestingWorkflow(
        { ...sdk, z },
        {
          room: async () => ({
            agents: [developer, tester],
            folderPath: 'D:/test',
          }),
          health: async () => ({ providers: { codex: { available: true } } }),
          run: async (_room, agent) => {
            calls.push(agent.id);
            return {
              taskId: agent.id,
              output:
                agent.id === 'dev'
                  ? 'developed'
                  : `<test-report>${JSON.stringify({ verdict, checks: [{ command: 'test', exitCode: verdict === 'passed' ? 0 : 1, evidence: 'fixture evidence' }], issues: verdict === 'passed' ? [] : ['fixture issue'] })}</test-report>`,
            };
          },
        },
      );
      const mastra = new Mastra({
        workflows: { 'development-independent-test': workflow },
      });
      try {
        const run = await mastra
          .getWorkflow('development-independent-test')
          .createRun();
        const result = await run.start({
          inputData: {
            roomId: 'room',
            developerId: 'dev',
            goal: 'fixture requirement',
            testOnly: false,
          },
        });
        assert.deepEqual(calls, ['dev', 'qa']);
        assert.equal(
          result.status,
          verdict === 'passed' ? 'success' : 'failed',
        );
        if (verdict === 'passed')
          assert.equal(result.result.report.verdict, 'passed');
      } finally {
        await mastra.shutdown();
      }
    }
  },
);
