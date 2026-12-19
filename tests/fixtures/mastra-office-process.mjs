import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { WorkflowService } from '../../apps/server/dist/workflows/workflow.service.js';

const phase = process.argv[2];
const folder = process.cwd();
const room = {
  id: 'office',
  folderPath: folder,
  leadAgentId: 'lead',
  agents: [{ id: 'worker', roleType: 'worker', name: 'Reviewer' }],
};
const service = new WorkflowService(
  {
    getRoom: (id) => {
      assert.equal(id, room.id);
      return room;
    },
  },
  {
    dispatchTask: async (target, agent, request, id) => {
      assert.equal(target.id, room.id);
      assert.equal(agent.id, 'worker');
      assert.equal(request.prompt, 'Review the draft');
      writeFileSync('dispatched', id, { flag: 'wx' });
      return { task: { id, status: 'completed', summary: 'Reviewed' } };
    },
  },
  { dataDir: folder, dbPath: join(folder, 'office.sqlite') },
);
try {
  assert.deepEqual(await service.availability(room.id), { available: true });
  if (phase === 'start') {
    const run = await service.start(room.id, {
      workerId: 'worker',
      prompt: 'Review the draft',
      requireApproval: true,
    });
    assert.equal(run.status, 'suspended');
    writeFileSync('run-id', run.id);
  } else {
    const id = readFileSync('run-id', 'utf8');
    const pending = await service.get(room.id, id);
    assert.equal(pending.status, 'suspended');
    assert.equal(pending.targetName, 'Reviewer');
    await service.resume(room.id, id, { approved: true });
    let final;
    for (let attempt = 0; attempt < 200; attempt++) {
      final = await service.get(room.id, id);
      if (final.status !== 'running') break;
      await setTimeout(50);
    }
    assert.equal(final.status, 'completed', JSON.stringify(final));
    assert.equal(final.taskId, id);
    assert.equal(readFileSync('dispatched', 'utf8'), id);
  }
} finally {
  await service.onModuleDestroy();
}
