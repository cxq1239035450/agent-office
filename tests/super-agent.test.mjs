import './fixtures/local-only.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('Super-Agent end-to-end: async dispatch, Git worktrees, Inline/Spill recall, Pass-Through, Approvals, and Watchdog', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agent-office-sa-'));
  const dataDir = join(tempRoot, 'data');
  const repoDir = join(tempRoot, 'workspace-repo');

  process.env.AGENT_OFFICE_DATA_DIR = dataDir;
  process.env.AGENT_OFFICE_WATCHDOG_TIMEOUT_MS = '5000';

  const {
    StateStoreService,
  } = require('../apps/server/dist/store/state-store.service.js');
  const {
    ConfigSyncService,
  } = require('../apps/server/dist/sync/config-sync.service.js');
  const {
    RoomsService,
  } = require('../apps/server/dist/rooms/rooms.service.js');
  const {
    WorktreeService,
  } = require('../apps/server/dist/runtime/worktree.service.js');
  const {
    WatchdogService,
  } = require('../apps/server/dist/runtime/watchdog.service.js');
  const {
    RuntimeService,
  } = require('../apps/server/dist/runtime/runtime.service.js');

  try {
    // Initialize a real local Git repository with an initial commit so git worktree works
    execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'README.md'), '# Demo Workspace\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const broadcastedEvents = [];
    const mockGateway = {
      broadcast(ev) {
        broadcastedEvents.push(ev);
      },
    };

    const stateStore = new StateStoreService(dataDir);
    await stateStore.onModuleInit();
    const configSync = new ConfigSyncService();
    const roomsService = new RoomsService(configSync, stateStore);
    await roomsService.onModuleInit();
    const worktreeService = new WorktreeService(configSync);
    const watchdog = new WatchdogService(stateStore, mockGateway);
    const runtime = new RuntimeService(
      mockGateway,
      stateStore,
      worktreeService,
      watchdog,
    );

    // 1. Create Room & verify built-in Orchestrator MCP auto-injection
    const room = await roomsService.createRoom({
      name: '增长研发部',
      folderPath: repoDir,
      leadProvider: 'antigravity',
    });
    const mcpJson = JSON.parse(
      readFileSync(join(repoDir, '.agents', 'mcp_config.json'), 'utf-8'),
    );
    assert.ok(
      mcpJson.mcpServers['agent-office-orchestrator'],
      'Built-in orchestrator MCP should be injected into .agents/mcp_config.json',
    );
    const codexToml = readFileSync(
      join(repoDir, '.codex', 'config.toml'),
      'utf-8',
    );
    assert.match(codexToml, /\[mcp_servers\.agent-office-orchestrator\]/);

    // Add two Codex workers
    const workerA = await roomsService.addAgent(room.id, {
      name: '前端专员A',
      title: 'Frontend Worker',
      provider: 'codex',
      instructions: '负责组件开发',
    });
    const workerB = await roomsService.addAgent(room.id, {
      name: '后端专员B',
      title: 'Backend Worker',
      provider: 'codex',
      instructions: '负责接口开发',
    });

    // Install deterministic mock adapter for codex
    const receivedRequests = [];
    const hungKills = [];
    runtime.setAdapter('codex', {
      provider: 'codex',
      async checkAvailable() {
        return { available: true, version: 'mock-1.0' };
      },
      async runTask(req, onEvent, onOutput) {
        receivedRequests.push(req);
        if (req.prompt.includes('HANG_FOREVER')) {
          return new Promise((resolve) => {
            hungKills.push(() =>
              resolve({ success: false, output: '', error: 'killed' }),
            );
          });
        }

        await new Promise((r) => setTimeout(r, 40));
        // Write an isolated file in the worker's assigned workingDir
        const markerFile = join(req.workingDir, `touch-${req.agent.id}.txt`);
        writeFileSync(markerFile, req.prompt, 'utf-8');

        const ndjson = [
          JSON.stringify({ type: 'thread', thread_id: `sess-${req.agent.id}` }),
          JSON.stringify({
            type: 'message',
            text: `已完成 ${req.agent.name}: ${req.prompt}`,
          }),
          'DETAILED_BUILD_LOG_LINE_42: bundle size 128kb',
        ].join('\n');
        onOutput?.(ndjson + '\n', 'stdout');
        onEvent({
          id: 'ev-1',
          timestamp: new Date().toISOString(),
          roomId: req.room.id,
          agentId: req.agent.id,
          provider: 'codex',
          status: 'idle',
          bubbleText: '任务完成',
        });
        return {
          success: true,
          output: ndjson,
          sessionId: `sess-${req.agent.id}`,
        };
      },
      async stopTask(_roomId, _agentId, _taskId) {
        while (hungKills.length) {
          const fn = hungKills.pop();
          fn?.();
        }
      },
    });

    // 2. Non-Blocking Parallel Delegation + Isolated Git Worktrees
    const [dispatchA, dispatchB] = await Promise.all([
      runtime.dispatchTask(room, workerA, {
        prompt: '实现登录表单',
        routeMode: 'delegated',
        mandate: '仅允许修改登录相关文件',
        async: true,
      }),
      runtime.dispatchTask(room, workerB, {
        prompt: '实现鉴权中间件',
        routeMode: 'delegated',
        async: true,
      }),
    ]);

    assert.equal(dispatchA.task.status, 'running');
    assert.equal(dispatchB.task.status, 'running');
    assert.ok(
      dispatchA.task.worktreePath,
      'Worker A should get an isolated worktree',
    );
    assert.ok(
      dispatchB.task.worktreePath,
      'Worker B should get an isolated worktree',
    );
    assert.notEqual(
      dispatchA.task.worktreePath,
      dispatchB.task.worktreePath,
      'Concurrent workers must have distinct physical Git worktrees',
    );
    assert.ok(
      !existsSync(join(repoDir, `touch-${workerA.id}.txt`)),
      'Root repo folder must remain untouched by isolated worker edits',
    );

    // Wait deterministically for background tasks to finish
    const bgDeadline = Date.now() + 8000;
    while (Date.now() < bgDeadline) {
      const sA = runtime.getTaskOrThrow(room.id, dispatchA.task.id).status;
      const sB = runtime.getTaskOrThrow(room.id, dispatchB.task.id).status;
      if (sA === 'completed' && sB === 'completed') break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const completedA = runtime.getTaskOrThrow(room.id, dispatchA.task.id);
    const completedB = runtime.getTaskOrThrow(room.id, dispatchB.task.id);
    assert.equal(completedA.status, 'completed');
    assert.equal(completedB.status, 'completed');
    assert.match(completedA.summary ?? '', /已完成 前端专员A/);
    assert.match(completedA.summary ?? '', /变更文件/);

    // 3. Chain of Recall: grep inside spilled log file
    const recall = await runtime.recallTaskLog(room.id, completedA.id, {
      grep: 'bundle size',
    });
    assert.equal(recall.matchedLines, 1);
    assert.match(recall.lines[0], /128kb/);

    // 4. Subscription Pass-Through Fast-Path: reuses Worker A sessionId & worktreePath
    const passThroughRes = await runtime.dispatchTask(room, workerA, {
      prompt: '补充表单校验提示',
      routeMode: 'pass_through',
      async: false,
    });
    assert.equal(passThroughRes.task.status, 'completed');
    const lastReq = receivedRequests.at(-1);
    assert.equal(
      lastReq.sessionId,
      `sess-${workerA.id}`,
      'Pass-Through must automatically attach stored worker sessionId',
    );
    assert.equal(
      lastReq.workingDir,
      completedA.worktreePath,
      'Pass-Through must reuse worker active Git worktree',
    );

    // 5. Human Approval (ask_user / Mandate) pauses Watchdog & resolves on user decision
    const hungDispatch = await runtime.dispatchTask(room, workerB, {
      prompt: 'HANG_FOREVER',
      routeMode: 'delegated',
      async: true,
    });

    const approvalPromise = runtime.requestApproval(room, workerB, {
      question: '是否允许修改生产配置？',
      taskId: hungDispatch.task.id,
      wait: true,
      timeoutMs: 5000,
    });

    await new Promise((r) => setTimeout(r, 30));
    const pendingList = runtime.listRoomApprovals(room.id, true);
    assert.equal(pendingList.length, 1);

    // While paused for approval, Watchdog must NOT mark the task as stalled
    const stalledDuringApproval = await watchdog.scanOnce(Date.now() + 60_000);
    assert.equal(stalledDuringApproval.length, 0);

    runtime.resolveApproval(
      room,
      pendingList[0].id,
      'approved',
      '仅限测试环境',
    );
    const resolvedApproval = await approvalPromise;
    assert.equal(resolvedApproval.status, 'approved');
    assert.equal(resolvedApproval.responseText, '仅限测试环境');

    // 6. Watchdog intercepts hung task once no longer paused for approval
    const stalledIds = await watchdog.scanOnce(Date.now() + 60_000);
    assert.deepEqual(stalledIds, [hungDispatch.task.id]);
    const stalledTask = runtime.getTaskOrThrow(room.id, hungDispatch.task.id);
    assert.equal(stalledTask.status, 'stalled');
    assert.ok(
      broadcastedEvents.some((e) => e.bubbleText?.includes('Watchdog')),
      'Watchdog must broadcast alert event to 2D office',
    );

    // Cleanup worktrees before removing temp directory
    await worktreeService.removeWorktree(repoDir, completedA.worktreePath);
    await worktreeService.removeWorktree(repoDir, completedB.worktreePath);
    if (hungDispatch.task.worktreePath) {
      await worktreeService.removeWorktree(
        repoDir,
        hungDispatch.task.worktreePath,
      );
    }
    runtime.onModuleDestroy();
    stateStore.onModuleDestroy();
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows node:sqlite WAL handle release race on temp dir cleanup
    }
  }
});

test('Fork-Join Barrier: in-session waitForTasks (Watchdog paused, N/M progress, failure-safe) & premature-exit CountDownLatch wakeup', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agent-office-barrier-'));
  const dataDir = join(tempRoot, 'data');
  const workspaceDir = join(tempRoot, 'studio');
  mkdirSyncCompat(workspaceDir);

  function mkdirSyncCompat(p) {
    writeFileSync(join(tempRoot, '.keep'), '');
    execFileSync(process.execPath, [
      '-e',
      `require('fs').mkdirSync(${JSON.stringify(p)}, { recursive: true })`,
    ]);
  }

  const {
    StateStoreService,
  } = require('../apps/server/dist/store/state-store.service.js');
  const {
    ConfigSyncService,
  } = require('../apps/server/dist/sync/config-sync.service.js');
  const {
    RoomsService,
  } = require('../apps/server/dist/rooms/rooms.service.js');
  const {
    WorktreeService,
  } = require('../apps/server/dist/runtime/worktree.service.js');
  const {
    WatchdogService,
  } = require('../apps/server/dist/runtime/watchdog.service.js');
  const {
    RuntimeService,
  } = require('../apps/server/dist/runtime/runtime.service.js');

  try {
    const broadcastedEvents = [];
    const mockGateway = {
      broadcast(ev) {
        broadcastedEvents.push(ev);
      },
    };

    const stateStore = new StateStoreService(dataDir);
    await stateStore.onModuleInit();
    const configSync = new ConfigSyncService();
    const roomsService = new RoomsService(configSync, stateStore);
    await roomsService.onModuleInit();
    const worktreeService = new WorktreeService(configSync);
    const watchdog = new WatchdogService(stateStore, mockGateway);
    const runtime = new RuntimeService(
      mockGateway,
      stateStore,
      worktreeService,
      watchdog,
    );

    const roomInitial = await roomsService.createRoom({
      name: '汇聚屏障测试部',
      folderPath: workspaceDir,
      leadProvider: 'codex',
    });
    const w1 = await roomsService.addAgent(roomInitial.id, {
      name: '前端工程师',
      title: 'Frontend',
      provider: 'codex',
      instructions: '前端审查',
    });
    const w2 = await roomsService.addAgent(roomInitial.id, {
      name: '后端工程师',
      title: 'Backend',
      provider: 'codex',
      instructions: '后端审查',
    });
    const w3 = await roomsService.addAgent(roomInitial.id, {
      name: '测试工程师',
      title: 'QA',
      provider: 'codex',
      instructions: '测试验证',
    });
    const room = roomsService.getRoom(roomInitial.id);
    const lead = room.agents.find((a) => a.id === room.leadAgentId);

    const leadInvocations = [];
    let barrierCheckDuringWait = null;
    // Workers held by gates finish in an order the test controls, so the N/M progress and
    // "no wakeup at 2/3" checks never depend on how timers interleave on a loaded machine.
    const workerGates = new Map(
      ['W2_FAIL_60', 'W1_SLOW_120', 'W1_B_130'].map((prompt) => {
        let release;
        const promise = new Promise((resolve) => {
          release = resolve;
        });
        return [prompt, { promise, release }];
      }),
    );
    let modeBWorkerTaskIds = [];
    const isSettled = (taskId) =>
      ['completed', 'failed', 'stalled', 'cancelled'].includes(
        stateStore.getTask(taskId)?.status,
      );
    const waitFor = async (predicate, message, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        assert.ok(Date.now() < deadline, message);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    runtime.setAdapter('codex', {
      provider: 'codex',
      async checkAvailable() {
        return { available: true, version: 'mock-1.0' };
      },
      async runTask(req, _onEvent, onOutput) {
        if (req.agent.id === lead.id) {
          leadInvocations.push(req);

          // Mode A test: Lead dispatches 3 workers, then calls waitForTasks and only finishes AFTER 3/3 return
          if (req.prompt === 'MODE_A_FORK_JOIN') {
            const [d1, d2, d3] = await Promise.all([
              runtime.dispatchTask(room, w1, {
                prompt: 'W1_SLOW_120',
                routeMode: 'delegated',
                parentTaskId: req.taskId,
                isolateWorktree: false,
                async: true,
              }),
              runtime.dispatchTask(room, w2, {
                prompt: 'W2_FAIL_60',
                routeMode: 'delegated',
                parentTaskId: req.taskId,
                isolateWorktree: false,
                async: true,
              }),
              runtime.dispatchTask(room, w3, {
                prompt: 'W3_FAST_30',
                routeMode: 'delegated',
                parentTaskId: req.taskId,
                isolateWorktree: false,
                async: true,
              }),
            ]);

            const waitPromise = runtime.waitForTasks(room, {
              taskIds: [d1.task.id, d2.task.id, d3.task.id],
              waiterTaskId: req.taskId,
              timeoutMs: 5000,
            });

            // Verify Watchdog does NOT stall the suspended Lead even 10 minutes later while workers are alive
            await new Promise((r) => setTimeout(r, 10));
            const futureMs = Date.now() + 600_000;
            watchdog.heartbeat(d1.task.id, futureMs);
            watchdog.heartbeat(d2.task.id, futureMs);
            watchdog.heartbeat(d3.task.id, futureMs);
            const stalled = await watchdog.scanOnce(futureMs);
            barrierCheckDuringWait = !stalled.includes(req.taskId);

            const leadBubbleSeen = (progress) => () =>
              broadcastedEvents.some(
                (e) =>
                  e.agentId === lead.id && e.bubbleText?.includes(progress),
              );
            await waitFor(leadBubbleSeen('(1/3)'), 'Lead should report 1/3');
            workerGates.get('W2_FAIL_60').release();
            await waitFor(leadBubbleSeen('(2/3)'), 'Lead should report 2/3');
            workerGates.get('W1_SLOW_120').release();

            const barrierRes = await waitPromise;
            const msg = JSON.stringify({
              type: 'message',
              text:
                `汇总完成(${barrierRes.completedCount}/${barrierRes.total}): ` +
                barrierRes.tasks
                  .map((t) => `${t.agentName}=${t.status}`)
                  .join(', '),
            });
            onOutput?.(msg + '\n', 'stdout');
            return {
              success: true,
              output: msg,
              sessionId: 'sess-lead-mode-a',
            };
          }

          // Mode B test: Lead dispatches 3 workers and exits IMMEDIATELY without calling waitForTasks
          if (req.prompt === 'MODE_B_EARLY_EXIT') {
            const dispatched = await Promise.all([
              runtime.dispatchTask(room, w1, {
                prompt: 'W1_B_130',
                routeMode: 'delegated',
                parentTaskId: req.taskId,
                isolateWorktree: false,
                async: true,
              }),
              runtime.dispatchTask(room, w2, {
                prompt: 'W2_B_70',
                routeMode: 'delegated',
                parentTaskId: req.taskId,
                isolateWorktree: false,
                async: true,
              }),
              runtime.dispatchTask(room, w3, {
                prompt: 'W3_B_30',
                routeMode: 'delegated',
                parentTaskId: req.taskId,
                isolateWorktree: false,
                async: true,
              }),
            ]);
            modeBWorkerTaskIds = dispatched.map((d) => d.task.id);
            const msg = JSON.stringify({
              type: 'message',
              text: '已派单，提前退出等待唤醒',
            });
            return {
              success: true,
              output: msg,
              sessionId: 'sess-lead-mode-b',
            };
          }

          // Auto-woken Lead synthesis turn in Mode B
          const msg = JSON.stringify({
            type: 'message',
            text: '收到3人汇聚回执，完成最终报告',
          });
          return {
            success: true,
            output: msg,
            sessionId: req.sessionId ?? 'sess-lead-mode-b',
          };
        }

        // Worker execution simulation with staggered durations
        const delayMatch = req.prompt.match(/_(\d+)$/);
        const delayMs = delayMatch ? Number(delayMatch[1]) : 30;
        const step = Math.max(10, Math.floor(delayMs / 2));
        await new Promise((r) => setTimeout(r, step));
        onOutput?.('working...\n', 'stdout');
        await new Promise((r) => setTimeout(r, delayMs - step));
        await workerGates.get(req.prompt)?.promise;

        if (req.prompt.includes('FAIL')) {
          return {
            success: false,
            output: '',
            error: '模拟后端检查异常',
          };
        }
        const out = JSON.stringify({
          type: 'message',
          text: `${req.agent.name}结论: OK (${req.prompt})`,
        });
        onOutput?.(out + '\n', 'stdout');
        return {
          success: true,
          output: out,
          sessionId: `sess-${req.agent.id}`,
        };
      },
      async stopTask() {},
    });

    // --- Verify Mode A (In-session wait_for_tasks barrier) ---
    const modeARes = await runtime.dispatchTask(room, lead, {
      prompt: 'MODE_A_FORK_JOIN',
      routeMode: 'router',
      async: false,
    });
    assert.equal(modeARes.task.status, 'completed');
    assert.equal(
      barrierCheckDuringWait,
      true,
      'Watchdog must not kill Lead while suspended in waitForTasks',
    );
    assert.match(modeARes.task.summary ?? '', /汇总完成\(3\/3\)/);
    assert.match(modeARes.task.summary ?? '', /后端工程师=failed/);
    assert.ok(
      broadcastedEvents.some(
        (e) => e.agentId === lead.id && e.bubbleText?.includes('(1/3)'),
      ),
      'Should broadcast (1/3) progress notification on Lead',
    );
    assert.ok(
      broadcastedEvents.some(
        (e) => e.agentId === lead.id && e.bubbleText?.includes('(2/3)'),
      ),
      'Should broadcast (2/3) progress notification on Lead',
    );
    assert.ok(
      broadcastedEvents.some(
        (e) => e.agentId === lead.id && e.bubbleText?.includes('(3/3)'),
      ),
      'Should broadcast (3/3) wakeup notification on Lead',
    );
    // Ensure Mode B did NOT double-wake Lead since Mode A already consumed 3/3!
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      leadInvocations.length,
      1,
      'Mode A must complete in a single Lead invocation without duplicate wakeup',
    );

    // --- Verify Mode B (Premature-exit CountDownLatch wakeup) ---
    const modeBRes = await runtime.dispatchTask(room, lead, {
      prompt: 'MODE_B_EARLY_EXIT',
      routeMode: 'router',
      async: false,
    });
    assert.equal(modeBRes.task.status, 'completed');
    assert.equal(
      leadInvocations.length,
      2,
      'Lead just exited early; workers still running',
    );

    // W2 and W3 settle (2/3) while W1 is held at the gate -> Lead MUST NOT be woken yet!
    assert.equal(modeBWorkerTaskIds.length, 3);
    const [w1TaskId, w2TaskId, w3TaskId] = modeBWorkerTaskIds;
    await waitFor(
      () => isSettled(w2TaskId) && isSettled(w3TaskId),
      'W2 and W3 should settle while W1 is held',
    );
    // Give a premature 2/3 wakeup time to surface before asserting it did not happen.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(isSettled(w1TaskId), false);
    assert.equal(
      leadInvocations.length,
      2,
      'Lead must NOT wake at 2/3 before slowest worker finishes',
    );

    // Release W1 so it triggers the 3/3 consolidated wakeup
    workerGates.get('W1_B_130').release();
    await waitFor(
      () => leadInvocations.length >= 3,
      'Lead must wake after 3/3 workers finish',
    );
    assert.equal(
      leadInvocations.length,
      3,
      'Lead must wake ONCE after 3/3 workers finish',
    );
    const wakeCall = leadInvocations[2];
    assert.equal(
      wakeCall.sessionId,
      'sess-lead-mode-b',
      'Auto-wakeup must resume Lead sessionId',
    );
    assert.match(wakeCall.prompt, /团队任务全部回执汇总 \(3\/3\)/);
    assert.match(wakeCall.prompt, /前端工程师结论: OK/);
    assert.match(wakeCall.prompt, /后端工程师结论: OK/);
    assert.match(wakeCall.prompt, /测试工程师结论: OK/);

    // Wait for async wakeup task to settle cleanly before closing DB
    await waitFor(
      () => isSettled(wakeCall.taskId),
      'Lead wakeup task should settle',
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(leadInvocations.length, 3, 'Lead must wake exactly once');
    runtime.onModuleDestroy();
    stateStore.onModuleDestroy();
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows node:sqlite WAL handle release race on temp dir cleanup
    }
  }
});
