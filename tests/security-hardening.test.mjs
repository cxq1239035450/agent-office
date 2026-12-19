import './fixtures/local-only.cjs';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('Tier 1 & Tier 2 Hardening: Managed Config Sync, Sibling Path Traversal, Serial Queue, File Locks, Committed -z Diff, 3-Way Merge & Rollback', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agent-office-sec-'));
  const dataDir = join(tempRoot, 'data');
  const demoDir = join(tempRoot, 'demo');
  const siblingSecretDir = join(tempRoot, 'demo-private');

  process.env.AGENT_OFFICE_DATA_DIR = dataDir;

  const {
    sanitizeCliIdentifier,
  } = require('../apps/server/dist/common/fs-safety.js');
  const {
    StateStoreService,
  } = require('../apps/server/dist/store/state-store.service.js');
  const {
    MemoryService,
  } = require('../apps/server/dist/memory/memory.service.js');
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

  let stateStore;
  try {
    mkdirSync(demoDir, { recursive: true });
    mkdirSync(siblingSecretDir, { recursive: true });
    writeFileSync(
      join(siblingSecretDir, 'secret.txt'),
      'TOP_SECRET_SIBLING',
      'utf-8',
    );

    // Pre-existing user configs in demoDir (simulating Next.js 16 + Payload + user MCP)
    const originalAgentsMd = [
      '# Project Agents',
      'Use Payload skill in `.agents/skills/payload/`.',
      '',
      '<!-- BEGIN:nextjs-agent-rules -->',
      '# Next.js 16 Rules',
      'Do not remove this block.',
      '<!-- END:nextjs-agent-rules -->',
      '',
    ].join('\n');
    writeFileSync(join(demoDir, 'AGENTS.md'), originalAgentsMd, 'utf-8');

    mkdirSync(join(demoDir, '.codex'), { recursive: true });
    writeFileSync(
      join(demoDir, '.codex', 'config.toml'),
      'model = "gpt-6.2-astra"\n\n[mcp_servers.user_custom]\nurl = "http://127.0.0.1:8787"\n',
      'utf-8',
    );

    mkdirSync(join(demoDir, '.agents'), { recursive: true });
    writeFileSync(
      join(demoDir, '.agents', 'mcp_config.json'),
      JSON.stringify(
        { mcpServers: { user_existing: { url: 'http://127.0.0.1:9999' } } },
        null,
        2,
      ),
      'utf-8',
    );

    execFileSync('git', ['init', demoDir], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'sec@example.com'], {
      cwd: demoDir,
    });
    execFileSync('git', ['config', 'user.name', 'Sec Tester'], {
      cwd: demoDir,
    });
    writeFileSync(
      join(demoDir, 'app.tsx'),
      [
        'line 1: header',
        'line 2: nav',
        'line 3: body',
        'line 4: footer',
        '',
      ].join('\n'),
      'utf-8',
    );
    execFileSync('git', ['add', 'app.tsx', 'AGENTS.md'], { cwd: demoDir });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: demoDir });

    // 1. Verify CLI flag / shell metacharacter injection guard
    assert.equal(
      sanitizeCliIdentifier('gpt-6.2-astra', 'model'),
      'gpt-6.2-astra',
    );
    assert.throws(() =>
      sanitizeCliIdentifier('--dangerously-skip-permissions', 'model'),
    );
    assert.throws(() => sanitizeCliIdentifier('gpt-6 & calc.exe', 'model'));

    const mockGateway = { broadcast() {} };
    stateStore = new StateStoreService(dataDir);
    await stateStore.onModuleInit();
    const memoryService = new MemoryService();
    const configSync = new ConfigSyncService();
    const roomsService = new RoomsService(
      configSync,
      stateStore,
      memoryService,
    );
    await roomsService.onModuleInit();
    const worktreeService = new WorktreeService(configSync);
    const watchdog = new WatchdogService(stateStore, mockGateway);
    const runtime = new RuntimeService(
      mockGateway,
      stateStore,
      worktreeService,
      watchdog,
      memoryService,
    );

    // 2. Verify Non-Destructive Managed Config Sync & First-Touch Backup
    const room = await roomsService.createStandaloneSiteStudio({
      name: '安全测试室',
      folderPath: demoDir,
      previewUrl: 'http://127.0.0.1:3002/zh',
    });

    const rootAgentsMd = readFileSync(join(demoDir, 'AGENTS.md'), 'utf-8');
    assert.equal(
      rootAgentsMd,
      originalAgentsMd,
      'Project root AGENTS.md must remain byte-for-byte untouched',
    );
    const internalAgentsMd = readFileSync(
      join(demoDir, '.agent-office', 'AGENTS.md'),
      'utf-8',
    );
    assert.match(internalAgentsMd, /<!-- BEGIN:agent-office -->/);

    const syncedToml = readFileSync(
      join(demoDir, '.codex', 'config.toml'),
      'utf-8',
    );
    assert.match(syncedToml, /model = "gpt-6\.2-astra"/);
    assert.match(syncedToml, /\[mcp_servers\.user_custom\]/);
    assert.match(syncedToml, /# BEGIN:agent-office-mcp/);

    const syncedMcpJson = JSON.parse(
      readFileSync(join(demoDir, '.agents', 'mcp_config.json'), 'utf-8'),
    );
    assert.ok(syncedMcpJson.mcpServers.user_existing);
    assert.ok(syncedMcpJson.mcpServers['agent-office-orchestrator']);

    // 3. Verify Sibling-Prefix Path Traversal Block (`demo` vs `demo-private`)
    await assert.rejects(
      () => roomsService.listRoomFiles(room.id, '../demo-private'),
      /outside workspace boundary/,
    );
    await assert.rejects(
      () =>
        roomsService.readRoomFilePreview(room.id, '../demo-private/secret.txt'),
      /outside workspace boundary/,
    );

    // 4. Verify Concurrent `shared.md` Atomic Write Lock (12 parallel writes, 0 lost)
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        memoryService.recordMemory(
          room,
          room.agents[idx % room.agents.length].id,
          {
            scope: 'shared',
            content: `并发架构事实条目 #${idx + 1}`,
          },
        ),
      ),
    );
    const sharedSnap = await memoryService.getAgentMemorySnapshot(room, 'lead');
    for (let idx = 1; idx <= 12; idx += 1) {
      assert.match(
        sharedSnap.sharedMemory,
        new RegExp(`并发架构事实条目 #${idx}\\b`),
        `Concurrent write #${idx} must not be lost`,
      );
    }

    // 5. Verify Exception Finalization & Per-Agent Serial Queue
    const executionOrder = [];
    const perfWorker = room.agents.find((a) => a.id === 'perf-eng');
    runtime.setAdapter('codex', {
      provider: 'codex',
      async checkAvailable() {
        return { available: true };
      },
      async runTask(req) {
        if (req.readOnlyReview)
          return {
            success: true,
            output:
              '<office-review>{"verdict":"passed","issues":[],"evidence":["app.tsx footer and Chinese page verified"]}</office-review>',
          };
        if (req.prompt === 'THROW_CRASH') {
          throw new Error('Simulated unexpected adapter crash');
        }
        executionOrder.push(
          `start:${req.prompt}:sess=${req.sessionId ?? 'none'}`,
        );
        await new Promise((r) => setTimeout(r, 60));
        if (
          req.prompt === 'COMMIT_CHINESE_CHANGES' &&
          req.workingDir !== demoDir
        ) {
          writeFileSync(
            join(req.workingDir, 'app.tsx'),
            [
              'line 1: header',
              'line 2: nav',
              'line 3: body',
              'line 4: worker-updated-footer',
              '',
            ].join('\n'),
            'utf-8',
          );
          mkdirSync(join(req.workingDir, 'src'), { recursive: true });
          writeFileSync(
            join(req.workingDir, 'src', '中文产品页.tsx'),
            'export const title = "中文着陆页";\n',
            'utf-8',
          );
          // Worker commits inside its own isolated worktree!
          execFileSync('git', ['add', 'app.tsx', 'src/中文产品页.tsx'], {
            cwd: req.workingDir,
          });
          execFileSync('git', ['commit', '-m', 'worker committed edits'], {
            cwd: req.workingDir,
          });
        }
        executionOrder.push(`end:${req.prompt}`);
        return {
          success: true,
          output: `Done ${req.prompt}`,
          sessionId: 'serial-sess-1',
        };
      },
      async stopTask() {},
    });

    // 5a. Crash finalization must never leave task in 'running'
    const crashRes = await runtime.dispatchTask(room, perfWorker, {
      prompt: 'THROW_CRASH',
      isolateWorktree: false,
      async: false,
    });
    assert.equal(crashRes.task.status, 'failed');
    assert.match(
      crashRes.task.error ?? '',
      /Simulated unexpected adapter crash/,
    );

    // 5b. Two concurrent dispatches to the SAME worker serialize cleanly
    const d1 = await runtime.dispatchTask(room, perfWorker, {
      prompt: 'COMMIT_CHINESE_CHANGES',
      routeMode: 'pass_through',
      isolateWorktree: true,
      async: true,
    });
    const d2 = await runtime.dispatchTask(room, perfWorker, {
      prompt: 'FOLLOW_UP_TURN',
      routeMode: 'pass_through',
      isolateWorktree: true,
      async: true,
    });
    assert.equal(d1.task.status, 'running');
    assert.equal(
      d2.task.status,
      'queued',
      'Second concurrent task on same agent must queue',
    );

    const waitDeadline = Date.now() + 8000;
    while (Date.now() < waitDeadline) {
      const s2 = runtime.getTaskOrThrow(room.id, d2.task.id).status;
      if (s2 === 'completed' || s2 === 'failed') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.deepEqual(executionOrder, [
      'start:COMMIT_CHINESE_CHANGES:sess=none',
      'end:COMMIT_CHINESE_CHANGES',
      'start:FOLLOW_UP_TURN:sess=serial-sess-1',
      'end:FOLLOW_UP_TURN',
    ]);

    // 6. Verify Committed Worktree Changes + Chinese Filename (`-z`) + Conflict Block + 3-Way Merge + Rollback
    const diffRes = await worktreeService.getWorktreeDiff(
      d1.task.id,
      d1.task.worktreePath,
      d1.task.worktreeBranch,
    );
    assert.ok(
      diffRes.files.some((f) => f.path.includes('中文产品页.tsx')),
      'Committed Chinese filename must be detected via baseCommit + -z',
    );
    assert.ok(diffRes.files.some((f) => f.path === 'app.tsx'));
    const verified = await runtime.waitForTasks(room, {
      taskIds: [d1.task.id],
      timeoutMs: 15000,
    });
    assert.equal(
      verified.tasks[0].review?.status,
      'passed',
      JSON.stringify(verified.tasks[0].review),
    );

    // 6a. Simulate overlapping conflict on line 4 in main repo -> merge MUST block without overwriting!
    writeFileSync(
      join(demoDir, 'app.tsx'),
      [
        'line 1: header',
        'line 2: nav',
        'line 3: body',
        'line 4: MAIN_CONFLICTING_FOOTER',
        '',
      ].join('\n'),
      'utf-8',
    );
    const refused = await runtime.mergeTaskWorktree(room, d1.task.id);
    assert.equal(refused.merged, false);
    assert.equal(stateStore.getTask(d1.task.id).review.status, 'stale');
    // Exercise the lower-level Git conflict and 3-way primitives separately from the reviewed API.
    const conflictMerge = await worktreeService.applyWorktreeChangesToMain(
      demoDir,
      d1.task.worktreePath,
      d1.task.id,
    );
    assert.equal(conflictMerge.merged, false);
    assert.ok(conflictMerge.conflicts?.includes('app.tsx'));
    assert.match(
      readFileSync(join(demoDir, 'app.tsx'), 'utf-8'),
      /MAIN_CONFLICTING_FOOTER/,
    );

    // 6b. Simulate non-overlapping edit on line 1 in main repo -> 3-way git merge-file succeeds!
    writeFileSync(
      join(demoDir, 'app.tsx'),
      [
        'line 1: MAIN_UPDATED_HEADER',
        'line 2: nav',
        'line 3: body',
        'line 4: footer',
        '',
      ].join('\n'),
      'utf-8',
    );
    assert.equal(
      (await runtime.mergeTaskWorktree(room, d1.task.id)).merged,
      false,
    );
    const clean3WayMerge = await worktreeService.applyWorktreeChangesToMain(
      demoDir,
      d1.task.worktreePath,
      d1.task.id,
    );
    assert.equal(clean3WayMerge.merged, true);
    const mergedApp = readFileSync(join(demoDir, 'app.tsx'), 'utf-8');
    assert.match(
      mergedApp,
      /MAIN_UPDATED_HEADER/,
      'Main edit on line 1 preserved',
    );
    assert.match(
      mergedApp,
      /worker-updated-footer/,
      'Worker edit on line 4 merged',
    );
    assert.ok(existsSync(join(demoDir, 'src', '中文产品页.tsx')));

    // 6c. 1-Click Rollback restores main repo to exact pre-merge state!
    const rollbackRes = await runtime.rollbackTaskWorktree(room, d1.task.id);
    assert.equal(rollbackRes.rolledBack, true);
    const restoredApp = readFileSync(join(demoDir, 'app.tsx'), 'utf-8');
    assert.match(restoredApp, /MAIN_UPDATED_HEADER/);
    assert.doesNotMatch(restoredApp, /worker-updated-footer/);
    assert.equal(existsSync(join(demoDir, 'src', '中文产品页.tsx')), false);
  } finally {
    stateStore?.onModuleDestroy();
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp lock cleanup race
    }
  }
});
