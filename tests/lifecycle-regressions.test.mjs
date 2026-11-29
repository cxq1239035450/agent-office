import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
const require = createRequire(import.meta.url);
const { RuntimeService } = require('../apps/server/dist/runtime/runtime.service.js');
const { StateStoreService } = require('../apps/server/dist/store/state-store.service.js');
const { WatchdogService } = require('../apps/server/dist/runtime/watchdog.service.js');
const { WorktreeService } = require('../apps/server/dist/runtime/worktree.service.js');
const { SnapshotService } = require('../apps/server/dist/gateway/snapshot.service.js');
const delay = ms => new Promise(r => setTimeout(r, ms));
function fixture(t) {
 const root = mkdtempSync(join(tmpdir(), 'agent-office-regression-'));
 const store = new StateStoreService(join(root,'data'));
 const gateway = {broadcast(){},invalidate(){}};
 const watchdog = new WatchdogService(store,gateway);
 const memory = {buildPromptContext:async()=>({}),extractAndPersistPostTaskReflection:async()=>({cleanedOutput:'done',notesAdded:0}),recordApprovalFeedback:async()=>{}};
 const worktree = new WorktreeService({syncRoomToDir:async()=>{}});
 const runtime = new RuntimeService(gateway,store,worktree,watchdog,memory);
 const agent = {id:'worker',name:'worker',provider:'codex',roleType:'worker'};
 const room = {id:'room',folderPath:root,leadAgentId:'lead',agents:[agent],updatedAt:new Date().toISOString()};
 t.after(()=>{store.onModuleDestroy();rmSync(root,{recursive:true,force:true});});
 return {root,store,gateway,watchdog,runtime,worktree,room,agent};
}
test('simultaneous same-agent dispatches serialize and preserve session handoff',async t=>{
 const {runtime,room,agent}=fixture(t);let active=0,max=0;const sessions=[];
 runtime.setAdapter('codex',{runTask:async req=>{sessions.push(req.sessionId);active++;max=Math.max(max,active);await delay(25);active--;return {success:true,output:'done',sessionId:'session-one'};},stopTask:async()=>{}});
 await Promise.all(['first','second'].map(prompt=>runtime.dispatchTask(room,agent,{prompt,isolateWorktree:false,async:false})));
 assert.equal(max,1);assert.deepEqual(sessions,[undefined,'session-one']);
});
test('setup failure releases reservation for subsequent tasks',async t=>{
 const {runtime,room,agent,store}=fixture(t);const original=store.initTaskSpillLog.bind(store);let first=true;
 store.initTaskSpillLog=async(...args)=>{if(first){first=false;throw Error('disk failure');}return original(...args);};
 runtime.setAdapter('codex',{runTask:async()=>({success:true,output:'done'}),stopTask:async()=>{}});
 await assert.rejects(runtime.dispatchTask(room,agent,{prompt:'fail',isolateWorktree:false}),/disk failure/);
 const result=await runtime.dispatchTask(room,agent,{prompt:'retry',isolateWorktree:false});assert.equal(result.task.status,'completed');
});
function waitingFixture(t) {
 const f=fixture(t);f.store.createTask({id:'task',roomId:'room',agentId:'worker',agentName:'worker',provider:'codex',routeMode:'pass_through',prompt:'test',status:'running',createdAt:new Date().toISOString(),heartbeatAt:new Date().toISOString()});
 f.watchdog.register({taskId:'task',roomId:'room',agentId:'worker',provider:'codex',onStall:()=>{}});return f;
}
test('nonblocking approval resolves task and unpauses watchdog; resolution is idempotent',async t=>{
 const f=waitingFixture(t);const a=await f.runtime.requestApproval(f.room,f.agent,{question:'continue?',taskId:'task',wait:false});
 f.runtime.resolveApproval(f.room,a.id,'approved');assert.equal(f.store.getTask('task').status,'running');assert.equal(f.watchdog.watched.get('task').pausedForApproval,false);
 assert.equal(f.runtime.resolveApproval(f.room,a.id,'rejected').status,'approved');
});
test('blocking approval timeout closes pending approval and resumes watchdog',async t=>{
 const f=waitingFixture(t);const a=await f.runtime.requestApproval(f.room,f.agent,{question:'continue?',taskId:'task',timeoutMs:1000});
 assert.equal(a.status,'rejected');assert.equal(f.store.listRoomApprovals('room',true).length,0);assert.equal(f.watchdog.watched.get('task').pausedForApproval,false);
});
function mergeFixture(t) {
 const f=fixture(t);const wt=join(f.root,'.agent-office','worktrees','worker');mkdirSync(wt,{recursive:true});writeFileSync(join(wt,'.agent-office-wt.json'),JSON.stringify({baseCommit:'baseline'}));writeFileSync(join(wt,'file.txt'),'worker');
 f.worktree.listChangedFiles=async()=>[{status:'M',path:'file.txt'}];f.worktree.readGitBlobAtCommit=async()=>Buffer.from('base');return {...f,wt};
}
test('main deletion versus worker modification blocks merge without recreating file',async t=>{
 const f=mergeFixture(t);const result=await f.worktree.applyWorktreeChangesToMain(f.root,f.wt,'task');assert.equal(result.merged,false);assert.ok(result.conflicts.length);assert.equal(existsSync(join(f.root,'file.txt')),false);
});
test('rollback refuses subsequent user edits and preserves backup for recovery',async t=>{
 const f=mergeFixture(t);writeFileSync(join(f.root,'file.txt'),'base');assert.equal((await f.worktree.applyWorktreeChangesToMain(f.root,f.wt,'task')).merged,true);
 writeFileSync(join(f.root,'file.txt'),'later user edit');const result=await f.worktree.rollbackWorktreeMerge(f.root,'task');assert.equal(result.rolledBack,false);assert.equal(readFileSync(join(f.root,'file.txt'),'utf8'),'later user edit');assert.ok(existsSync(join(f.root,'.agent-office','backups','merges','task','manifest.json')));
});
test('snapshot projects terminal states and pending approvals; terminal tasks cannot be revived',async t=>{
 const f=waitingFixture(t);const snapshots=new SnapshotService({listRooms:()=>[f.room]},f.store,f.gateway);
 const a=await f.runtime.requestApproval(f.room,f.agent,{question:'continue?',taskId:'task',wait:false});let snap=snapshots.getSnapshot();assert.equal(snap.agentStates['room:worker'].status,'waiting_approval');assert.equal(snap.approvals.length,1);
 f.runtime.resolveApproval(f.room,a.id,'approved');f.store.updateTask('task',{status:'completed'});f.store.updateTask('task',{status:'running'});snap=snapshots.getSnapshot();assert.equal(snap.agentStates['room:worker'].status,'idle');assert.equal(snap.tasks[0].status,'completed');assert.equal(snap.approvals.length,0);
});
test('fresh and restarted ephemeral-port server refreshes persisted MCP URLs before readiness',async t=>{
 const root=mkdtempSync(join(tmpdir(),'agent-office-port-regression-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(let i=0;i<2;i++) {
  const env={...process.env,PORT:'0',AGENT_OFFICE_DATA_DIR:root};delete env.AGENT_OFFICE_SERVER_URL;
  const child=spawn(process.execPath,['apps/server/dist/main.js'],{env,windowsHide:true,stdio:['ignore','ignore','pipe','ipc']});
  const exited=once(child,'exit');let stderr='';child.stderr.on('data',b=>stderr+=b);
  const timer=setTimeout(()=>child.kill(),15000);
  try {
   const ready=await Promise.race([once(child,'message').then(([m])=>m),exited.then(()=>{throw Error('server exited: '+stderr);})]);
   const config=JSON.parse(readFileSync(join(root,'workspaces','core-hub','.agents','mcp_config.json'),'utf8'));
   assert.equal(config.mcpServers['agent-office-orchestrator'].env.AGENT_OFFICE_SERVER_URL,ready.url);assert.notEqual(ready.port,0);
  }finally{if(child.connected)child.send({type:'agent-office:shutdown'});else child.kill();await exited;clearTimeout(timer);}
 }
});
test('different agents execute concurrently while each retains its own queue',async t=>{
 const f=fixture(t);let active=0,max=0;
 f.runtime.setAdapter('codex',{runTask:async()=>{active++;max=Math.max(max,active);await delay(40);active--;return {success:true,output:'done'};},stopTask:async()=>{}});
 await Promise.all([f.agent,{...f.agent,id:'other'}].map(agent=>f.runtime.dispatchTask(f.room,agent,{prompt:'parallel',isolateWorktree:false})));
 assert.equal(max,2);
});
test('snapshot notifications observe committed state and retain old active tasks',t=>{
 const f=waitingFixture(t);const snapshots=new SnapshotService({listRooms:()=>[f.room]},f.store,f.gateway);let observed;
 f.gateway.invalidate=()=>{observed=snapshots.getSnapshot();};snapshots.onModuleInit();
 t.after(()=>snapshots.onModuleDestroy());
 const base=f.store.getTask('task');
 for(let i=0;i<55;i++) f.store.createTask({...base,id:'done-'+i,status:'completed',createdAt:new Date(Date.now()+i+1).toISOString()});
 f.store.updateTask('task',{status:'waiting_approval'});
 assert.ok(observed.tasks.some(t=>t.id==='task'));assert.equal(observed.agentStates['room:worker'].status,'waiting_approval');assert.equal(observed.revision,f.store.revision);
});
