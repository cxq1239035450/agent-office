import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowService } from '../apps/server/dist/workflows/workflow.service.js';
test('built-in workflow persists approval across restart and dispatches only once', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'native-workflow-'));
 const room = { id:'r', folderPath:dir, leadAgentId:'lead', agents:[{id:'lead',name:'Lead',roleType:'lead'}] };
 const rooms = {getRoom:()=>room}; const tasks = new Map(); let calls=0;
 const state = {dbPath:join(dir,'test.sqlite'),getTask:id=>tasks.get(id)};
 const runtime = {dispatchTask:async (r,a,d,id)=>{calls++;const task={id,roomId:r.id,status:'completed'};tasks.set(id,task);return {task}}};
 let service = new WorkflowService(rooms,runtime,state);
 try {
  assert.equal((await service.availability('r')).available,true);
  const run = await service.start('r',{prompt:'test',requireApproval:true});
  assert.equal(run.status,'suspended'); assert.equal(calls,0);
  await service.onModuleDestroy(); service=new WorkflowService(rooms,runtime,state);
  await service.resume('r',run.id,{approved:true});
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal((await service.get('r',run.id)).status,'completed');assert.equal(calls,1);
  await assert.rejects(()=>service.resume('r',run.id,{approved:true}));
  const rejected=await service.start('r',{prompt:'reject',requireApproval:true});
  assert.equal((await service.resume('r',rejected.id,{approved:false})).status,'rejected');assert.equal(calls,1);
 } finally {await service.onModuleDestroy();await rm(dir,{recursive:true,force:true});}
});
