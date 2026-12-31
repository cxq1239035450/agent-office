import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const {
  WorktreeService,
} = require('../apps/server/dist/runtime/worktree.service.js');
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe' });
const original = 'first\nsecond\nthird\nfourth\nlast\n';
const edited = original.replace('first', 'worker');

async function fixture(t) {
  const room = mkdtempSync(join(tmpdir(), 'agent-office-review-'));
  t.after(() => rmSync(room, { recursive: true, force: true, maxRetries: 3 }));
  git(room, 'init');
  git(room, 'config', 'core.autocrlf', 'false');
  git(room, 'config', 'user.email', 'test@example.invalid');
  git(room, 'config', 'user.name', 'Review Test');
  writeFileSync(join(room, '.gitignore'), '/.agent-office/\n');
  writeFileSync(join(room, 'page.txt'), original);
  writeFileSync(join(room, 'gone.txt'), 'old');
  mkdirSync(join(room, '.factory'));
  writeFileSync(join(room, '.factory/mcp.json'), '{}');
  git(room, 'add', '.');
  git(room, 'commit', '-m', 'base');
  const svc = new WorktreeService({ syncRoomToDir: async () => {} });
  const { worktreePath: wt } = await svc.prepareWorkerWorkspace(
    { folderPath: room },
    { id: 'worker' },
    'task',
  );
  assert.ok(wt);
  return {
    room,
    wt,
    svc,
    fingerprint: () => svc.reviewFingerprint(room, wt),
    merge: (expected) =>
      svc.applyWorktreeChangesToMain(room, wt, 'task', expected),
  };
}

test('review includes committed, deleted and untracked binary content but ignores managed files', async (t) => {
  const { room, wt, svc, fingerprint, merge } = await fixture(t);
  writeFileSync(join(wt, '.factory/mcp.json'), '{"sync":1}');
  assert.deepEqual(await svc.verifiedChanges(room, wt), []);
  await assert.rejects(fingerprint);
  writeFileSync(join(wt, '翻译 fr.txt'), 'bonjour');
  git(wt, 'add', '翻译 fr.txt');
  git(wt, 'commit', '-m', 'translation');
  rmSync(join(wt, 'gone.txt'));
  const bytes = Buffer.alloc(65_000, 0xff);
  bytes[0] = 0;
  writeFileSync(join(wt, 'logo.bin'), bytes);
  assert.deepEqual(await svc.verifiedChanges(room, wt), [
    { path: 'gone.txt', status: 'D' },
    { path: 'logo.bin', status: 'A' },
    { path: '翻译 fr.txt', status: 'A' },
  ]);
  const approved = await fingerprint();
  assert.match(approved, /^[a-f0-9]{64}$/);
  writeFileSync(join(wt, '.factory/mcp.json'), '{"sync":2}');
  writeFileSync(join(room, 'unrelated.txt'), 'editor');
  assert.equal(await fingerprint(), approved);
  writeFileSync(join(wt, 'logo.bin'), Buffer.concat([bytes, Buffer.from([1])]));
  assert.equal((await merge(approved)).merged, false);
  assert.equal(readFileSync(join(room, 'gone.txt'), 'utf8'), 'old');
  writeFileSync(join(wt, 'logo.bin'), bytes);
  const result = await merge(approved);
  assert.equal(result.merged, true, result.message);
  assert.deepEqual(readFileSync(join(room, 'logo.bin')), bytes);
  assert.equal(readFileSync(join(room, '翻译 fr.txt'), 'utf8'), 'bonjour');
  assert.equal(readFileSync(join(room, '.factory/mcp.json'), 'utf8'), '{}');
  assert.equal(existsSync(join(room, 'gone.txt')), false);
  await svc.rollbackWorktreeMerge(room, 'task');
  assert.equal(readFileSync(join(room, 'gone.txt'), 'utf8'), 'old');
  assert.equal(existsSync(join(room, 'logo.bin')), false);
});

test('a main edit invalidates approval; even a clean three-way merge cannot introduce unreviewed bytes', async (t) => {
  const { room, wt, fingerprint, merge } = await fixture(t);
  writeFileSync(join(wt, 'page.txt'), edited);
  const approved = await fingerprint();
  const concurrent = original.replace('last', 'main');
  writeFileSync(join(room, 'page.txt'), concurrent);
  assert.equal((await merge(approved)).merged, false);
  const fresh = await fingerprint();
  assert.notEqual(fresh, approved);
  const blocked = await merge(fresh);
  assert.equal(blocked.merged, false);
  assert.deepEqual(blocked.conflicts, ['page.txt']);
  assert.equal(readFileSync(join(room, 'page.txt'), 'utf8'), concurrent);
  // Workspaces without mandatory review retain the original three-way behavior.
  assert.equal((await merge()).merged, true);
  assert.equal(
    readFileSync(join(room, 'page.txt'), 'utf8'),
    edited.replace('last', 'main'),
  );
});

test('changes while planning the merge stop it before the first write', async (t) => {
  const { room, wt, svc, fingerprint, merge } = await fixture(t);
  writeFileSync(join(wt, 'page.txt'), edited);
  const approved = await fingerprint();
  const readBlob = svc.readGitBlobAtCommit.bind(svc);
  svc.readGitBlobAtCommit = async (...args) => {
    const blob = await readBlob(...args);
    writeFileSync(join(wt, 'page.txt'), 'changed during merge');
    return blob;
  };
  assert.equal((await merge(approved)).merged, false);
  assert.equal(readFileSync(join(room, 'page.txt'), 'utf8'), original);
});

test('a clean Windows CRLF checkout matches its LF baseline without changing the reviewed bytes', async (t) => {
  const { room, wt, fingerprint, merge } = await fixture(t);
  git(room, 'config', 'core.autocrlf', 'true');
  writeFileSync(join(room, 'page.txt'), original.replaceAll('\n', '\r\n'));
  const candidate = edited.replaceAll('\n', '\r\n');
  writeFileSync(join(wt, 'page.txt'), candidate);
  const result = await merge(await fingerprint());
  assert.equal(result.merged, true, result.message);
  assert.equal(readFileSync(join(room, 'page.txt'), 'utf8'), candidate);
});

test('an unresolved Git index blocks verification even when diff reports an ordinary edit', async (t) => {
  const { room, wt, svc, fingerprint } = await fixture(t);
  writeFileSync(join(room, 'page.txt'), 'main');
  git(room, 'commit', '-am', 'main edit');
  writeFileSync(join(wt, 'page.txt'), 'worker');
  git(wt, 'commit', '-am', 'worker edit');
  const mainCommit = git(room, 'rev-parse', 'HEAD').toString().trim();
  assert.throws(() => git(wt, 'merge', mainCommit));
  await assert.rejects(svc.verifiedChanges(room, wt), /Git 冲突/);
  await assert.rejects(fingerprint, /Git 冲突/);
});

test('unreadable Git baseline or missing metadata is never treated as an empty worktree', async (t) => {
  const { room, wt, svc, fingerprint, merge } = await fixture(t);
  writeFileSync(join(wt, 'page.txt'), edited);
  const approved = await fingerprint();
  const meta = join(wt, '.agent-office-wt.json');
  writeFileSync(meta, JSON.stringify({ baseCommit: '0'.repeat(40) }));
  await assert.rejects(svc.verifiedChanges(room, wt));
  await assert.rejects(fingerprint);
  rmSync(meta);
  await assert.rejects(svc.verifiedChanges(room, wt));
  assert.equal((await merge(approved)).merged, false);
  assert.equal(readFileSync(join(room, 'page.txt'), 'utf8'), original);
});

test('synthesizing passed upstream worktrees commits them into downstream baseCommit so diff and merge stay scoped', async (t) => {
  const { room, svc } = await fixture(t);

  const bePrep = await svc.prepareWorkerWorkspace(
    { folderPath: room },
    { id: 'be' },
    'task-be',
  );
  const fePrep = await svc.prepareWorkerWorkspace(
    { folderPath: room },
    { id: 'fe' },
    'task-fe',
  );
  assert.ok(bePrep.worktreePath && fePrep.worktreePath);

  writeFileSync(join(bePrep.worktreePath, 'store.js'), 'export const PRIORITIES = ["high", "low"];\n');
  writeFileSync(join(bePrep.worktreePath, 'page.txt'), original.replace('first', 'backend-edit'));
  writeFileSync(join(fePrep.worktreePath, 'app.js'), 'export const renderStats = () => "ok";\n');

  const qaPrep = await svc.prepareWorkerWorkspace(
    { folderPath: room },
    { id: 'qa' },
    'task-qa',
    undefined,
    [
      { taskId: 'task-be', agentName: '周后端', worktreePath: bePrep.worktreePath },
      { taskId: 'task-fe', agentName: '林前端', worktreePath: fePrep.worktreePath },
    ],
  );
  assert.ok(qaPrep.worktreePath);
  assert.deepEqual(qaPrep.integratedFrom, ['task-be', 'task-fe']);
  assert.equal(qaPrep.upstreamIntegrationWarning, undefined);

  // Downstream QA sees all upstream edits natively in-place, while its own diff starts empty.
  assert.equal(
    readFileSync(join(qaPrep.worktreePath, 'store.js'), 'utf8'),
    'export const PRIORITIES = ["high", "low"];\n',
  );
  assert.equal(
    readFileSync(join(qaPrep.worktreePath, 'app.js'), 'utf8'),
    'export const renderStats = () => "ok";\n',
  );
  assert.match(
    readFileSync(join(qaPrep.worktreePath, 'page.txt'), 'utf8'),
    /backend-edit/,
  );
  assert.deepEqual(await svc.verifiedChanges(room, qaPrep.worktreePath), []);

  // QA writes only its own integration test file.
  writeFileSync(join(qaPrep.worktreePath, 'app.test.mjs'), 'export const tests = 18;\n');
  assert.deepEqual(await svc.verifiedChanges(room, qaPrep.worktreePath), [
    { path: 'app.test.mjs', status: 'A' },
  ]);
  const qaDiff = await svc.getWorktreeDiff('task-qa', qaPrep.worktreePath, qaPrep.worktreeBranch);
  assert.deepEqual(qaDiff.files, [{ path: 'app.test.mjs', status: 'A' }]);
  assert.doesNotMatch(qaDiff.diffText, /store\.js|app\.js/);

  // BE, FE, and QA all merge cleanly onto main without duplicating or conflicting.
  const beFp = await svc.reviewFingerprint(room, bePrep.worktreePath);
  const feFp = await svc.reviewFingerprint(room, fePrep.worktreePath);
  const qaFp = await svc.reviewFingerprint(room, qaPrep.worktreePath);
  assert.equal(
    (await svc.applyWorktreeChangesToMain(room, bePrep.worktreePath, 'task-be', beFp)).merged,
    true,
  );
  assert.equal(
    (await svc.applyWorktreeChangesToMain(room, fePrep.worktreePath, 'task-fe', feFp)).merged,
    true,
  );
  const qaMerged = await svc.applyWorktreeChangesToMain(
    room,
    qaPrep.worktreePath,
    'task-qa',
    qaFp,
  );
  assert.equal(qaMerged.merged, true, qaMerged.message);
  assert.deepEqual(qaMerged.appliedFiles, ['A app.test.mjs']);
  assert.equal(readFileSync(join(room, 'app.test.mjs'), 'utf8'), 'export const tests = 18;\n');
  assert.equal(
    readFileSync(join(room, 'store.js'), 'utf8'),
    'export const PRIORITIES = ["high", "low"];\n',
  );
  assert.equal(
    readFileSync(join(room, 'app.js'), 'utf8'),
    'export const renderStats = () => "ok";\n',
  );
});

test('conflicting upstream worktrees fall back cleanly to HEAD with an explicit warning', async (t) => {
  const { room, svc } = await fixture(t);
  const upA = await svc.prepareWorkerWorkspace({ folderPath: room }, { id: 'a' }, 'up-a');
  const upB = await svc.prepareWorkerWorkspace({ folderPath: room }, { id: 'b' }, 'up-b');
  writeFileSync(join(upA.worktreePath, 'page.txt'), original.replace('first', 'from-A'));
  writeFileSync(join(upB.worktreePath, 'page.txt'), original.replace('first', 'from-B'));

  const qaPrep = await svc.prepareWorkerWorkspace(
    { folderPath: room },
    { id: 'qa' },
    'task-qa-conflict',
    undefined,
    [
      { taskId: 'up-a', agentName: '专员A', worktreePath: upA.worktreePath },
      { taskId: 'up-b', agentName: '专员B', worktreePath: upB.worktreePath },
    ],
  );
  assert.equal(qaPrep.integratedFrom, undefined);
  assert.match(qaPrep.upstreamIntegrationWarning ?? '', /存在冲突改动.*已回退到主目录基线/);
  assert.equal(readFileSync(join(qaPrep.worktreePath, 'page.txt'), 'utf8'), original);
  assert.deepEqual(await svc.verifiedChanges(room, qaPrep.worktreePath), []);
});

test('.worktreeinclude brings only Git-ignored local files into a fresh worktree', async (t) => {
  const { room, svc } = await fixture(t);
  writeFileSync(
    join(room, '.gitignore'),
    '/.agent-office/\n.env.local\n/secrets/\n',
  );
  writeFileSync(
    join(room, '.worktreeinclude'),
    '.env.local\nsecrets/\nnotes.txt\n.agent-office/\n',
  );
  git(room, 'add', '.gitignore', '.worktreeinclude');
  git(room, 'commit', '-m', 'include list');
  writeFileSync(join(room, '.env.local'), 'TOKEN=local');
  mkdirSync(join(room, 'secrets'));
  writeFileSync(join(room, 'secrets/dev.json'), '{"dev":1}');
  // Matches the list but is not ignored by Git, so it would show up as a reviewable change.
  writeFileSync(join(room, 'notes.txt'), 'untracked note');

  const prepared = await svc.prepareWorkerWorkspace(
    { folderPath: room },
    { id: 'env' },
    'task-env',
  );
  const wt = prepared.worktreePath;
  assert.ok(wt);
  assert.match(prepared.includeNote ?? '', /带入 2 个本地文件/);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'TOKEN=local');
  assert.equal(readFileSync(join(wt, 'secrets/dev.json'), 'utf8'), '{"dev":1}');
  assert.equal(existsSync(join(wt, 'notes.txt')), false);
  assert.equal(existsSync(join(wt, '.agent-office')), false);
  assert.deepEqual(await svc.verifiedChanges(room, wt), []);
  await assert.rejects(svc.reviewFingerprint(room, wt));
});

test('a project without .worktreeinclude gets a clean worktree and no note', async (t) => {
  const { room, svc } = await fixture(t);
  writeFileSync(join(room, '.gitignore'), '/.agent-office/\n.env.local\n');
  git(room, 'commit', '-am', 'ignore env');
  writeFileSync(join(room, '.env.local'), 'TOKEN=local');
  const prepared = await svc.prepareWorkerWorkspace(
    { folderPath: room },
    { id: 'plain' },
    'task-plain',
  );
  assert.equal(prepared.includeNote, undefined);
  assert.equal(existsSync(join(prepared.worktreePath, '.env.local')), false);
});
