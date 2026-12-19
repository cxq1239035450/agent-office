import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runQualityChecks } from '../apps/server/dist/runtime/quality-checks.js';
import { selectPair } from '../integrations/mastra-runtime/src/mastra/development-testing.mjs';

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-office-checks-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  const write = async (path, data) => {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(
      join(cwd, path),
      typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n',
    );
  };
  const commit = () => {
    git('add', '--all');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    return git('rev-parse', 'HEAD');
  };
  return { cwd, git, write, commit };
}

test('checks the complete candidate against its original worktree revision, without re-reporting unchanged legacy findings', async (t) => {
  const { cwd, git, write, commit } = await fixture(t);
  const file = 'src/dqsv/i18n/ru.json';
  const legacy = { 'Unrelated PN40': 'PN16', 'Another PN40': 'PN16' };
  git('init', '-q');
  await write(file, legacy);
  const baseCommit = commit();
  const updated = {
    ...legacy,
    'Another PN40': 'Клапан PN16',
    'Valve DN200 PN16 WCB, -30°C to 0.5 MPa for {{name}}':
      'Для {{ name }}: DN 200 PN 16 WCB, −30 °С, 0,5 МПа',
    'Measuring range 0–20 mmH₂O': 'Диапазон измерений 0–20 мм вод. ст. (mmH₂O)',
    'See https://example.com/a.': 'См. https://example.com/a.',
  };
  await write(file, updated);
  let checks = await runQualityChecks(cwd, [file]);
  assert.deepEqual(
    checks.map((c) => c.status),
    ['passed', 'passed'],
  );
  await write(file, {
    ...updated,
    'Another PN40': 'Клапан PN64',
    'Hello {name}': 'Привет {other}',
    'See https://example.com/a.': 'См. https://example.com/b.',
    'Missing title': ' ',
  });
  commit();
  await write('.agent-office-wt.json', { baseCommit });
  checks = await runQualityChecks(cwd, [file]);
  assert.equal(checks[1].status, 'failed');
  assert.match(checks[1].evidence, /4 处异常/);
  for (const term of ['占位符', '型号', '译文为空', '链接'])
    assert.ok(checks[1].evidence.includes(term));
});

test('the Git check isolates candidate paths and does not echo offending source lines', async (t) => {
  const { cwd, git, write, commit } = await fixture(t);
  git('init', '-q');
  await write('site.txt', 'before\n');
  await write('unrelated.txt', 'before\n');
  commit();
  await write('site.txt', 'after\n');
  await write('unrelated.txt', 'sensitive value   \n');
  assert.equal((await runQualityChecks(cwd, ['site.txt']))[0].status, 'passed');
  const [bad] = await runQualityChecks(cwd, ['unrelated.txt']);
  assert.equal(bad.status, 'failed');
  assert.ok(!bad.inconclusive);
  assert.match(bad.evidence, /unrelated\.txt:1/);
  assert.doesNotMatch(bad.evidence, /sensitive value/);
  await write('new.ts', 'first line\r\nsensitive value   \r\n');
  const [fresh] = await runQualityChecks(cwd, ['new.ts']);
  assert.equal(fresh.status, 'failed');
  assert.match(fresh.evidence, /new\.ts:2/);
  assert.doesNotMatch(fresh.evidence, /sensitive value/);
  await write('.agent-office-wt.json', { baseCommit: '--help' });
  const [invalidBaseline] = await runQualityChecks(cwd, ['site.txt']);
  assert.equal(invalidBaseline.status, 'failed');
  assert.equal(invalidBaseline.inconclusive, true);
});

test('untracked dictionaries still receive content checks; invalid paths and malformed input cannot pass', async (t) => {
  const { cwd, git, write, commit } = await fixture(t);
  const file = 'locales/de/common.json';
  assert.equal(
    (await runQualityChecks(cwd, ['../locales/ru.json']))[0].status,
    'failed',
  );
  assert.equal(
    (await runQualityChecks(cwd, ['locales/../config.json']))[0].status,
    'failed',
  );
  git('init', '-q');
  await write('readme.md', 'base\n');
  commit();
  await write(file, { section: { 'Valve DN100': 'Ventil DN200' } });
  const [patch, check] = await runQualityChecks(cwd, [file]);
  assert.equal(patch.status, 'passed');
  assert.equal(check.status, 'failed');
  assert.match(check.evidence, /型号/);
  await write(file, '{bad json');
  assert.equal((await runQualityChecks(cwd, [file]))[1].status, 'failed');
});

test('Mastra assigns an independent review to the dedicated reviewer, never silently substituting the translator', () => {
  const room = {
    agents: [
      {
        id: 'dev',
        name: '站点维护',
        roleType: 'worker',
        provider: 'codex',
        model: 'model-a',
      },
      {
        id: 'trans',
        name: '翻译',
        roleType: 'worker',
        provider: 'antigravity',
        model: 'model-b',
      },
      {
        id: 'qa',
        name: '独立复查',
        roleType: 'worker',
        provider: 'codex',
        model: 'model-c',
      },
    ],
  };
  const providers = {
    codex: { available: true },
    antigravity: { available: true },
  };
  assert.equal(selectPair(room, 'dev', undefined, providers).tester.id, 'qa');
  assert.equal(selectPair(room, 'trans', undefined, providers).tester.id, 'qa');
  room.agents[2].model = 'model-a';
  assert.throws(() => selectPair(room, 'dev', undefined, providers));
});
