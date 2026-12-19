/** Exercise setup and validation with temporary, dependency-free checkouts only. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runProjectEnvironment } from '../apps/server/dist/runtime/project-environment.js';

async function project(t, scripts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'office project '));
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 4 }));
  const pkg = { name: 'office-check', version: '1.0.0', scripts };
  await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
  await writeFile(
    join(dir, 'package-lock.json'),
    JSON.stringify({ lockfileVersion: 3, packages: { '': pkg } }),
  );
  return dir;
}

test('trusted environment uses a locked install and reports individual script results without raw stdout', async (t) => {
  const dir = await project(t, {
    lint: 'node -e "process.exit(0)"',
    typecheck:
      'node -e "console.log(\'secret-fixture TS1234\'); process.exit(1)"',
    build: 'node -e "console.log(\'build complete\')"',
  });
  const logs = [];
  const setup = await runProjectEnvironment(dir, 'setup');
  assert.equal(setup[0].status, 'passed', JSON.stringify(setup));
  assert.match(setup[0].name, /^npm ci/);
  const result = await runProjectEnvironment(dir, 'verify', undefined, (line) =>
    logs.push(line),
  );
  assert.deepEqual(
    result.map((check) => check.status),
    ['passed', 'failed', 'skipped', 'passed'],
  );
  assert.match(result[1].evidence, /TS1234/);
  assert.doesNotMatch(JSON.stringify([logs, result]), /secret-fixture/);
});

test('no scripts, pre-cancellation and ambiguous package managers block certification', async (t) => {
  const dir = await project(t);
  const missing = await runProjectEnvironment(dir, 'verify');
  assert.equal(missing.filter((check) => check.status === 'skipped').length, 4);
  assert.equal(missing.at(-1).inconclusive, true);
  assert.equal(
    (await runProjectEnvironment(dir, 'setup', AbortSignal.abort()))[0].status,
    'failed',
  );
  await writeFile(join(dir, 'pnpm-lock.yaml'), '');
  const conflict = await runProjectEnvironment(dir, 'setup');
  assert.equal(conflict[0].inconclusive, true);
  assert.match(conflict[0].evidence, /锁|pnpm-lock/);
});

test(
  'aborting a running command stops its process group and skips subsequent commands',
  { timeout: 12_000 },
  async (t) => {
    const dir = await project(t, {
      test: 'node -e "setTimeout(()=>{},30000)"',
      build: 'node --version',
    });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1200);
    t.after(() => clearTimeout(timer));
    const checks = await runProjectEnvironment(dir, 'verify', ctl.signal);
    assert.equal(checks.at(-1).name, 'npm run test');
    assert.equal(checks.at(-1).inconclusive, true);
    assert.match(checks.at(-1).evidence, /取消/);
  },
);

test('pnpm resolves through native binary or Node shim and runs locally', async (t) => {
  const dir = await project(t, { lint: 'node --version' });
  await rm(join(dir, 'package-lock.json'));
  await writeFile(
    join(dir, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
  );
  const result = await runProjectEnvironment(dir, 'verify');
  assert.equal(result[0].name, 'pnpm run lint');
  assert.equal(result[0].status, 'passed', JSON.stringify(result));
});
