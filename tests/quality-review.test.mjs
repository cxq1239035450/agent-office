import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const { StateStoreService } = require('../apps/server/dist/store/state-store.service.js');
const { WorktreeService } = require('../apps/server/dist/runtime/worktree.service.js');
const { WatchdogService } = require('../apps/server/dist/runtime/watchdog.service.js');
const { RuntimeService } = require('../apps/server/dist/runtime/runtime.service.js');

const pass = '<office-review>{"verdict":"passed","issues":[],"evidence":["checked page.tsx against the requirement"]}</office-review>';
const fail = '<office-review>{"verdict":"changes_requested","issues":["page.tsx: missing product name"],"evidence":["heading missing"]}</office-review>';

function setup(t, outcomes, model = 'gpt-6.2-sol') {
  const root = mkdtempSync(join(tmpdir(), 'agent-office-acceptance-'));
  const dir = join(root, 'repo');
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'page.tsx'), 'first\n');
  execFileSync('git', ['add', 'page.tsx'], { cwd: dir });
  execFileSync('git', ['-c','user.email=a@test.example','-c','user.name=Test','commit','-qm','first'], { cwd: dir });
  const store = new StateStoreService(join(root, 'data'));
  const gateway = { broadcast() {} };
  const git = new WorktreeService({ syncRoomToDir: async () => {} });
  const memory = { buildPromptContext: async () => ({}),
    extractAndPersistPostTaskReflection: async () => ({ cleanedOutput: 'done', notesAdded: 0 }) };
  const runtime = new RuntimeService(gateway, store, git, new WatchdogService(store, gateway), memory);
  const writer = { id:'site', name:'维护', title:'网站维护', provider:'codex', roleType:'worker', model:'gpt-6.2-astra' };
  const reviewer = { ...writer, id:'inspect', name:'独立复查', title:'质量复查员', model };
  const room = { id:'dqsv-test', leadAgentId:'lead', folderPath:dir, agents:[writer, reviewer] };
  const calls = [];
  runtime.setAdapter('codex', { async runTask(req) {
    calls.push(req);
    if (req.readOnlyReview) return { success:true, output:outcomes.shift() ?? 'unexpected' };
    writeFileSync(join(req.workingDir,'page.tsx'), 'candidate ' + calls.length + '\n');
    return { success:true, output:'done' };
  } });
  const run = async () => (await runtime.dispatchTask(room,writer,{
    prompt:'Add product to page.tsx', routeMode:'delegated', async:false, isolateWorktree:false,
  })).task;
  const wait = async task => {
    const result = await runtime.waitForTasks(room,{ taskIds:[task.id], timeoutMs:30000 });
    assert.equal(result.timedOut, false);
    return result.tasks[0];
  };
  t.after(() => {
    runtime.onModuleDestroy();
    store.onModuleDestroy();
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  return { run, wait, runtime, room, store, calls, git };
}

test('independent review waits for rework; only the corrected reviewed version can merge', async t => {
  const f = setup(t,[fail,pass]);
  const first = await f.run();
  assert.equal(first.status,'completed');
  assert.equal(first.review.status,'reviewing');
  assert.throws(() => f.runtime.reviewTask(f.room,first.id), /不可复查/);
  assert.equal((await f.runtime.mergeTaskWorktree(f.room, first.id)).merged,false);
  const final = await f.wait(first);
  assert.equal(final.review.status,'passed',JSON.stringify(final.review));
  assert.equal(final.review.round,2);
  assert.equal(f.store.getTask(first.id).review.status,'superseded');
  assert.deepEqual(f.calls.map(q => q.agent.id),['site','inspect','site','inspect']);
  assert.ok(f.calls.every(q => q.workingDir === first.worktreePath && q.workingDir !== f.room.folderPath));
  assert.match(f.calls[2].prompt,/missing product name/);
  assert.equal((await f.runtime.mergeTaskWorktree(f.room,first.id)).merged,false);
  const merged = await f.runtime.mergeTaskWorktree(f.room,final.effectiveTaskId);
  assert.ok(merged.merged,merged.message);
  assert.match(readFileSync(join(f.room.folderPath,'page.tsx'),'utf8'),/candidate 3/);
});

test('second rejection stops; user can request a new review and changed bytes revoke acceptance', async t => {
  const f = setup(t,[fail,fail,pass]);
  const final = await f.wait(await f.run());
  assert.equal(final.review.status,'changes_requested',JSON.stringify(final.review));
  assert.equal(f.calls.length,4);
  const current = f.runtime.reviewTask(f.room,final.effectiveTaskId);
  assert.equal((await f.wait(current)).review.status,'passed');
  writeFileSync(join(current.worktreePath,'page.tsx'),'unreviewed');
  assert.equal((await f.runtime.mergeTaskWorktree(f.room,current.id)).merged,false);
  assert.equal(f.store.getTask(current.id).review.status,'stale');
  assert.match(readFileSync(join(f.room.folderPath,'page.tsx'),'utf8'),/first/);
});

test('same-model aliases, invalid reports and interruption never grant acceptance or trigger writes', async t => {
  const f = setup(t,['已完成，需返工'], 'openai/gpt-6.2-astra-high');
  const first = await f.run();
  assert.equal(first.review.status,'blocked');
  assert.equal(f.calls.length,1);
  f.room.agents[1].model = 'gpt-6.2-sol';
  const retry = f.runtime.reviewTask(f.room,first.id);
  assert.equal((await f.wait(retry)).review.status,'blocked');
  assert.equal(f.calls.length,2);
  f.store.updateTask(first.id, {review:{ ...retry.review, status:'reworking' }});
  f.store.recoverInterruptedTasks();
  assert.equal(f.store.getTask(first.id).review.status,'blocked');
  assert.equal((await f.runtime.mergeTaskWorktree(f.room,first.id)).merged,false);
});

test('Git inspection failure never reclaims a candidate as an empty branch', async t => {
  const f = setup(t,[]);
  f.git.verifiedChanges = async () => { throw new Error('cannot inspect'); };
  const task = await f.run();
  assert.equal(task.review.status,'blocked');
  assert.match(readFileSync(join(task.worktreePath,'page.tsx'),'utf8'), /candidate/);
  assert.equal(f.calls.length,1);
});

test('review-enabled rooms refuse to write in the main folder if isolation failed', async t => {
  const f = setup(t,[]);
  f.git.prepareWorkerWorkspace = async () => ({ workingDir:f.room.folderPath, isolated:false });
  await assert.rejects(f.run(), /Git 工作树/);
  assert.equal(f.calls.length,0);
  assert.match(readFileSync(join(f.room.folderPath,'page.tsx'),'utf8'),/first/);
});

test('a reviewer cannot approve its own edits, even with a valid report', async t => {
  const f = setup(t,[]);
  f.runtime.setAdapter('codex', { async runTask(req) {
    writeFileSync(join(req.workingDir,'page.tsx'),req.readOnlyReview ? 'tampered' : 'candidate');
    return {success:true, output:req.readOnlyReview ? pass : 'done'};
  } });
  const final = await f.wait(await f.run());
  assert.equal(final.review.status,'stale');
  assert.equal((await f.runtime.mergeTaskWorktree(f.room,final.id)).merged,false);
});
